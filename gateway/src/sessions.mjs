// Sessions (memory only) and remembered devices (persisted hashes; browsers rotate their credential, apps do not).
import crypto from "node:crypto";
import path from "node:path";
import { readJsonFile, writeJsonFileAtomic } from "./state-file.mjs";
import { TOKEN_RE, randomToken, sha256 } from "./tokens.mjs";

export const PROFILE_ID = "shared";
export const VIEWER_ROLE = "viewer";
export const VIEWER_PERMISSIONS = Object.freeze(["browse", "play", "editFavorites", "editWatchlist"]);
export const DEVICES_FILE = "devices.json";

const DEVICE_ID_RE = /^[a-f0-9]{32}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_RETIRED = 32; // rotated-out secrets remembered per device for reuse detection
const MAX_NAME_CHARS = 64;

/** Display name reported by a desktop app: untrusted, so drop control and invisible formatting characters. */
export function cleanDeviceName(value) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, 1024).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").replace(/\s+/g, " ").trim();
  return [...text].slice(0, MAX_NAME_CHARS).join("").trim();
}

/** Decode the percent-encoded name header. Anything malformed means no name. */
export function decodeDeviceName(header) {
  if (typeof header !== "string" || header.length > 4096) return "";
  try {
    return cleanDeviceName(decodeURIComponent(header));
  } catch {
    return "";
  }
}

const finiteMs = (v) => (Number.isFinite(v) ? v : 0);
const isExpired = (d, t) => d.expiresAtMs !== null && d.expiresAtMs <= t;

/**
 * Live sessions. A restart discards them all. Only sha256(cookie token) is kept; sessionId is a separate
 * random value the host sees. onEnd(session, reason) fires exactly once per session.
 */
export class SessionStore {
  constructor({ now, idleMs, absoluteMs, maxSessions, onEnd = () => {} }) {
    Object.assign(this, { now, idleMs, absoluteMs, maxSessions, onEnd });
    this.byHash = new Map();
    this.byId = new Map();
  }

  expiresAt(s) {
    return Math.min(s.lastActiveAtMs + this.idleMs, s.absoluteExpiresAtMs);
  }

  isLive(s) {
    return !s.ended && this.now() < this.expiresAt(s);
  }

  /** Returns { session, token } or null when the store is full. */
  create({ deviceId = null } = {}) {
    this.sweep();
    if (this.byId.size >= this.maxSessions) return null;
    const t = this.now();
    const token = randomToken();
    const session = {
      sessionId: crypto.randomBytes(16).toString("hex"),
      tokenHash: sha256(token),
      csrfToken: randomToken(),
      profileId: PROFILE_ID,
      role: VIEWER_ROLE,
      deviceId,
      createdAtMs: t,
      lastActiveAtMs: t,
      lastSeenAtMs: t, // any request, including ones that do not extend the idle lifetime
      absoluteExpiresAtMs: t + this.absoluteMs,
      ended: false,
    };
    this.byHash.set(session.tokenHash, session);
    this.byId.set(session.sessionId, session);
    return { session, token };
  }

  /** Resolve a cookie token. Expired sessions end here; nothing else touches activity. */
  lookup(token) {
    if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
    const s = this.byHash.get(sha256(token));
    if (!s) return null;
    if (!this.isLive(s)) {
      this.end(s, "expired");
      return null;
    }
    s.lastSeenAtMs = this.now();
    return s;
  }

  /** Count user activity (navigation, API, media bytes). Never extends the absolute lifetime. */
  touch(s) {
    if (this.isLive(s)) s.lastActiveAtMs = this.now();
  }

  get(sessionId) {
    return this.byId.get(sessionId) || null;
  }

  liveForDevice(deviceId) {
    return [...this.byId.values()].filter((s) => s.deviceId === deviceId && this.isLive(s));
  }

  /** Most recent live session of a remembered device, if any. */
  latestForDevice(deviceId) {
    let best = null;
    for (const s of this.liveForDevice(deviceId)) if (!best || s.createdAtMs > best.createdAtMs) best = s;
    return best;
  }

  end(s, reason) {
    if (!s || s.ended) return false;
    s.ended = true;
    this.byHash.delete(s.tokenHash);
    this.byId.delete(s.sessionId);
    this.onEnd(s, reason);
    return true;
  }

  revoke(sessionId, reason = "revoked") {
    return this.end(this.byId.get(sessionId), reason);
  }

  revokeDevice(deviceId, reason = "revoked") {
    for (const s of [...this.byId.values()]) if (s.deviceId === deviceId) this.end(s, reason);
  }

  revokeAll(reason = "revoked") {
    for (const s of [...this.byId.values()]) this.end(s, reason);
  }

  /** End every session past its idle or absolute deadline. */
  sweep() {
    for (const s of [...this.byId.values()]) if (!this.isLive(s)) this.end(s, "expired");
  }

  list() {
    this.sweep();
    return [...this.byId.values()].map((s) => ({
      sessionId: s.sessionId,
      deviceId: s.deviceId,
      createdAtMs: s.createdAtMs,
      lastActiveAtMs: s.lastActiveAtMs,
      expiresAtMs: this.expiresAt(s),
      absoluteExpiresAtMs: s.absoluteExpiresAtMs,
    }));
  }
}

/**
 * "Remember this device": a cookie `${deviceId}.${secret}` that can start a fresh session.
 *
 * kind "app" (a Lumex desktop app): the secret never rotates and there is no expiry (expiresAtMs null), so a lost
 * response or parallel requests cannot strand it. It ends on revocation, logout, a password reset, or eviction.
 *
 * kind "browser": each use rotates the secret; the family keeps its original expiry (at most rememberMs).
 * Presenting a rotated-out secret (other than the previous one inside the grace window) means the cookie was
 * copied, so the whole device is revoked.
 *
 * Records carry the password epoch, so a password reset (or restoring an older devices file) invalidates them.
 */
export class RememberedDevices {
  constructor({ stateDir, now, rememberMs, graceMs, maxDevices, getEpoch }) {
    this.file = path.join(stateDir, DEVICES_FILE);
    Object.assign(this, { now, rememberMs, graceMs, maxDevices, getEpoch });
    this.devices = new Map();
  }

  load() {
    this.devices.clear();
    const data = readJsonFile(this.file);
    const epoch = this.getEpoch();
    if (!data || data.version !== 1 || !epoch || data.epoch !== epoch || !Array.isArray(data.devices)) {
      if (data) this.persist();
      return;
    }
    const t = this.now();
    for (const d of data.devices) {
      if (!d || typeof d.deviceId !== "string" || !DEVICE_ID_RE.test(d.deviceId)) continue;
      if (typeof d.secretHash !== "string" || !HASH_RE.test(d.secretHash)) continue;
      const app = d.kind === "app"; // files written before app devices existed have no kind
      if (app ? d.expiresAtMs !== null : !(Number.isFinite(d.expiresAtMs) && d.expiresAtMs > t)) continue;
      this.devices.set(d.deviceId, {
        deviceId: d.deviceId,
        kind: app ? "app" : "browser",
        name: app ? cleanDeviceName(d.name) : "",
        secretHash: d.secretHash,
        prevSecretHash: !app && typeof d.prevSecretHash === "string" ? d.prevSecretHash : null,
        retired: !app && Array.isArray(d.retired) ? d.retired.filter((x) => HASH_RE.test(x)).slice(-MAX_RETIRED) : [],
        rotatedAtMs: finiteMs(d.rotatedAtMs),
        createdAtMs: finiteMs(d.createdAtMs),
        lastUsedAtMs: finiteMs(d.lastUsedAtMs),
        expiresAtMs: d.expiresAtMs,
      });
    }
  }

  persist() {
    writeJsonFileAtomic(this.file, { version: 1, epoch: this.getEpoch(), devices: [...this.devices.values()] });
  }

  prune() {
    const t = this.now();
    let changed = false;
    for (const [id, d] of this.devices) {
      if (isExpired(d, t)) {
        this.devices.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Returns { deviceId, cookie, expiresAtMs }. At the limit, the least recently used device without a live
   * session makes room (browsers before apps); null when every device is in use.
   */
  create({ kind = "browser", name = "", inUse = () => false } = {}) {
    this.prune();
    if (!this.getEpoch()) return null;
    if (this.devices.size >= this.maxDevices) {
      let oldest = null;
      // Browsers go first: an app is meant to stay until it is revoked.
      const before = (a, b) => (a.kind === b.kind ? a.lastUsedAtMs < b.lastUsedAtMs : a.kind === "browser");
      for (const d of this.devices.values()) {
        if ((!oldest || before(d, oldest)) && !inUse(d.deviceId)) oldest = d;
      }
      if (!oldest) return null;
      this.devices.delete(oldest.deviceId);
    }
    const t = this.now();
    const app = kind === "app";
    const expiresAtMs = app ? null : t + this.rememberMs;
    const deviceId = crypto.randomBytes(16).toString("hex");
    const secret = randomToken();
    this.devices.set(deviceId, {
      deviceId,
      kind: app ? "app" : "browser",
      name: app ? cleanDeviceName(name) : "",
      secretHash: sha256(secret),
      prevSecretHash: null,
      retired: [],
      rotatedAtMs: t,
      createdAtMs: t,
      lastUsedAtMs: t,
      expiresAtMs,
    });
    this.persist();
    return { deviceId, cookie: `${deviceId}.${secret}`, expiresAtMs };
  }

  static parse(cookie) {
    const m = typeof cookie === "string" ? /^([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(cookie) : null;
    return m ? { deviceId: m[1], secret: m[2] } : null;
  }

  /**
   * Validate, and rotate a browser's secret. An app always gets its own cookie back with expiresAtMs null. Returns
   *   { ok: true, deviceId, cookie, expiresAtMs }   current secret (cookie is the rotated value), or
   *   { ok: true, deviceId, cookie: null }          previous secret inside the grace window (parallel requests), or
   *   { ok: false, reusedDeviceId? }                invalid; reusedDeviceId when a stale secret revoked the device.
   */
  redeem(cookie) {
    const parsed = RememberedDevices.parse(cookie);
    if (!parsed) return { ok: false };
    const d = this.devices.get(parsed.deviceId);
    if (!d) return { ok: false };
    const t = this.now();
    if (isExpired(d, t)) {
      this.devices.delete(d.deviceId);
      this.persist();
      return { ok: false };
    }
    const h = sha256(parsed.secret);
    if (d.kind === "app") {
      if (h !== d.secretHash) return { ok: false };
      d.lastUsedAtMs = t;
      // Only the last-used time changed, so a failed write must not refuse a valid device.
      try { this.persist(); } catch { /* saved with the next change */ }
      return { ok: true, deviceId: d.deviceId, cookie, expiresAtMs: null };
    }
    if (h === d.secretHash) {
      const secret = randomToken();
      d.prevSecretHash = d.secretHash;
      d.retired = [...d.retired, d.secretHash].slice(-MAX_RETIRED);
      d.secretHash = sha256(secret);
      d.rotatedAtMs = t;
      d.lastUsedAtMs = t;
      this.persist();
      return { ok: true, deviceId: d.deviceId, cookie: `${d.deviceId}.${secret}`, expiresAtMs: d.expiresAtMs };
    }
    if (d.prevSecretHash && h === d.prevSecretHash && t - d.rotatedAtMs <= this.graceMs) {
      return { ok: true, deviceId: d.deviceId, cookie: null, expiresAtMs: d.expiresAtMs };
    }
    if (d.retired.includes(h)) {
      this.revoke(d.deviceId);
      return { ok: false, reusedDeviceId: d.deviceId };
    }
    return { ok: false };
  }

  /** Identify (without rotating) the device a cookie names, accepting current or previous secret. */
  identify(cookie) {
    const parsed = RememberedDevices.parse(cookie);
    const d = parsed && this.devices.get(parsed.deviceId);
    if (!d) return null;
    const h = sha256(parsed.secret);
    return h === d.secretHash || h === d.prevSecretHash ? d.deviceId : null;
  }

  /** Note that an app device is in use. Memory only: written with the next change. */
  touch(deviceId) {
    const d = this.devices.get(deviceId);
    if (d && d.kind === "app") d.lastUsedAtMs = this.now();
  }

  revoke(deviceId) {
    const removed = this.devices.delete(deviceId);
    if (removed) this.persist();
    return removed;
  }

  revokeAll() {
    this.devices.clear();
    this.persist();
  }

  list() {
    if (this.prune()) this.persist();
    return [...this.devices.values()].map(({ deviceId, kind, name, createdAtMs, lastUsedAtMs, expiresAtMs }) => ({
      deviceId, kind, name, createdAtMs, lastUsedAtMs, expiresAtMs,
    }));
  }
}
