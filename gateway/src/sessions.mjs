// Browser sessions (memory only) and remembered devices (persisted hashes, rotating credential).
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
    return s;
  }

  /** Count user activity (navigation, API, media bytes). Never extends the absolute lifetime. */
  touch(s) {
    if (this.isLive(s)) s.lastActiveAtMs = this.now();
  }

  get(sessionId) {
    return this.byId.get(sessionId) || null;
  }

  /** Most recent live session of a remembered device, if any. */
  latestForDevice(deviceId) {
    let best = null;
    for (const s of this.byId.values()) {
      if (s.deviceId === deviceId && this.isLive(s) && (!best || s.createdAtMs > best.createdAtMs)) best = s;
    }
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
 * "Remember this device": a cookie `${deviceId}.${secret}` that can start a fresh session. Each use rotates the
 * secret; the family keeps its original expiry (at most rememberMs). Presenting a rotated-out secret (other than
 * the previous one inside the grace window) means the cookie was copied, so the whole device is revoked. Records carry the password epoch,
 * so a password reset (or restoring an older devices file) invalidates them.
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
      if (!d || !DEVICE_ID_RE.test(d.deviceId) || typeof d.secretHash !== "string") continue;
      if (!(Number(d.expiresAtMs) > t)) continue;
      this.devices.set(d.deviceId, {
        deviceId: d.deviceId,
        secretHash: d.secretHash,
        prevSecretHash: typeof d.prevSecretHash === "string" ? d.prevSecretHash : null,
        retired: Array.isArray(d.retired) ? d.retired.filter((x) => HASH_RE.test(x)).slice(-MAX_RETIRED) : [],
        rotatedAtMs: Number(d.rotatedAtMs) || 0,
        createdAtMs: Number(d.createdAtMs) || 0,
        lastUsedAtMs: Number(d.lastUsedAtMs) || 0,
        expiresAtMs: Number(d.expiresAtMs),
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
      if (d.expiresAtMs <= t) {
        this.devices.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  /** Returns { deviceId, cookie } or null when the limit is reached. */
  create() {
    this.prune();
    if (this.devices.size >= this.maxDevices || !this.getEpoch()) return null;
    const t = this.now();
    const deviceId = crypto.randomBytes(16).toString("hex");
    const secret = randomToken();
    this.devices.set(deviceId, {
      deviceId,
      secretHash: sha256(secret),
      prevSecretHash: null,
      retired: [],
      rotatedAtMs: t,
      createdAtMs: t,
      lastUsedAtMs: t,
      expiresAtMs: t + this.rememberMs,
    });
    this.persist();
    return { deviceId, cookie: `${deviceId}.${secret}`, expiresAtMs: t + this.rememberMs };
  }

  static parse(cookie) {
    const m = typeof cookie === "string" ? /^([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(cookie) : null;
    return m ? { deviceId: m[1], secret: m[2] } : null;
  }

  /**
   * Validate and rotate. Returns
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
    if (d.expiresAtMs <= t) {
      this.devices.delete(d.deviceId);
      this.persist();
      return { ok: false };
    }
    const h = sha256(parsed.secret);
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
    return [...this.devices.values()].map(({ deviceId, createdAtMs, lastUsedAtMs, expiresAtMs }) => ({
      deviceId, createdAtMs, lastUsedAtMs, expiresAtMs,
    }));
  }
}
