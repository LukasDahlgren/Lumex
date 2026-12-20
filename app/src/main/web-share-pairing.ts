/**
 * Web Sharing trust logic (pairing codes, per-device credentials, revocation).
 * Pure and side-effect free apart from the injected persistence and clock, so it can be unit tested.
 * See src/shared/web-share-protocol.ts.
 */
import crypto from "node:crypto";
import {
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_TTL_MS,
  PAIRING_MAX_FAILED_ATTEMPTS,
  type WebShareRole,
  type WebShareTrustedDevice,
} from "../shared/web-share-protocol";

const HASH_DOMAIN = "lumex-web-share/v1";
const CSRF_DOMAIN = "lumex-web-share-csrf/v1";
const CREDENTIAL_PREFIX = "v1";
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes base64url
const INVITE_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes base64url
const INVITE_DOMAIN = "lumex-web-share-invite/v1";
const HOST_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TOKEN_HASH_RE = /^[0-9a-f]{64}$/;
const MAX_DEVICE_NAME = 40;
const MAX_TRACKED_IPS = 1024;
const MAX_DEVICES = 64;
const MAX_IP_LENGTH = 64;
/** Persist lastSeenAt at most this often per device. */
const LAST_SEEN_PERSIST_MS = 10 * 60_000;
/**
 * After a trusted device's secret rotates, its old cookie keeps working this long so requests the
 * browser already had in flight (several tabs, parallel fetches) do not fail before the new cookie lands.
 */
export const DEFAULT_ROTATION_GRACE_MS = 2 * 60_000;

export const DEFAULT_IP_WINDOW_MS = 60_000;
export const DEFAULT_IP_MAX_ATTEMPTS = 10;

/** Stored form of a trusted device. Only the SHA-256 hash of the secret is kept. */
export interface WebShareTrustRecord {
  deviceId: string;
  name: string;
  role: WebShareRole;
  tokenHash: string;
  pairedAt: string;
  lastSeenAt?: string;
  /** LAN address the device last connected from; used to spot a browser pairing again. */
  lastIp?: string;
  /** Explicitly granted by the host owner to allow URL uploads and live transfer status. */
  canUpload?: boolean;
}

export interface WebShareTrustData {
  version: 1;
  /** Random identity of this host install. Credentials are bound to it. */
  hostId: string;
  devices: WebShareTrustRecord[];
}

/** Injected persistence (the integrator wires this to the app store). Guests are never saved. */
export interface WebShareTrustStore {
  load(): WebShareTrustData | null | undefined;
  save(data: WebShareTrustData): void;
}

export interface WebSharePairingOptions {
  store?: WebShareTrustStore;
  /** Force a host identity. When it differs from the stored one, stored devices are discarded. */
  hostId?: string;
  now?: () => number;
  codeTtlMs?: number;
  maxFailedAttempts?: number;
  /** Per-IP sliding window for pairing attempts. */
  ipWindowMs?: number;
  ipMaxAttempts?: number;
  /** Called when the code, device list or trust changes (for state pushes). */
  onChange?: () => void;
  /** How long a rotated-out secret stays valid. */
  rotationGraceMs?: number;
}

export interface PairingCodeInfo {
  code: string;
  expiresAt: number;
}

export interface AuthenticatedDevice {
  deviceId: string;
  name: string;
  role: WebShareRole;
  guest: boolean;
  canUpload: boolean;
}

export type PairAttemptResult =
  | { ok: true; device: AuthenticatedDevice; credential: string }
  | { ok: false; error: "invalid_code" | "expired" | "rate_limited" | "bad_request" };

/** A one-use "Connect a phone" invitation shown as a QR code on a player screen. */
export interface ScreenInviteInfo {
  token: string;
  screenId: string;
  expiresAt: number;
}

export type InviteAttemptResult =
  | { ok: true; screenId: string; device: AuthenticatedDevice; credential?: string }
  | { ok: false; error: "invalid_code" | "expired" | "rate_limited" | "bad_request" };

interface DeviceEntry {
  deviceId: string;
  name: string;
  role: WebShareRole;
  guest: boolean;
  canUpload: boolean;
  tokenHash: string;
  pairedAt: number;
  lastSeenAt?: number;
  lastPersistedSeenAt?: number;
  lastIp?: string;
  /** Sharing session in which this device's secret was last issued (in memory only). */
  sessionEpoch: number;
  /** The rotated-out secret's hash, accepted until `previousValidUntil` (in memory only). */
  previousTokenHash?: string;
  previousValidUntil?: number;
  /** The newest credential, re-sent to requests that still carry the old one during the grace period. */
  rotatedCredential?: string;
}

interface ActiveInvite {
  tokenHash: string;
  expiresAt: number;
}

interface ActiveCode {
  code: string;
  expiresAt: number;
  failedAttempts: number;
}

function randomId(bytes: number): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function generatePairingCode(): string {
  const max = 10 ** PAIRING_CODE_LENGTH;
  return String(crypto.randomInt(0, max)).padStart(PAIRING_CODE_LENGTH, "0");
}

/** SHA-256 over the secret, bound to the host identity and device id. */
export function hashDeviceSecret(hostId: string, deviceId: string, secret: string): string {
  return crypto
    .createHash("sha256")
    .update(`${HASH_DOMAIN}\0${hostId}\0${deviceId}\0${secret}`, "utf8")
    .digest("hex");
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ab.length !== bb.length) {
    // Still spend comparable time so length is the only signal.
    crypto.timingSafeEqual(ab, ab);
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

export function parseCredential(value: string | undefined | null): { deviceId: string; secret: string } | null {
  if (typeof value !== "string" || value.length > 200) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== CREDENTIAL_PREFIX) return null;
  const [, deviceId, secret] = parts;
  if (!DEVICE_ID_RE.test(deviceId) || !SECRET_RE.test(secret)) return null;
  return { deviceId, secret };
}

export function sanitizeDeviceName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // Strip control and bidi-override characters, collapse whitespace.
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return Array.from(cleaned).slice(0, MAX_DEVICE_NAME).join("").trim();
}

function isRole(value: unknown): value is WebShareRole {
  return value === "player" || value === "remote";
}

function cleanIp(value: unknown): string | undefined {
  return typeof value === "string" && value && value.length <= MAX_IP_LENGTH ? value : undefined;
}

function parseIso(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : undefined;
}

export class WebSharePairing {
  readonly hostId: string;
  private readonly store?: WebShareTrustStore;
  private readonly now: () => number;
  private readonly codeTtlMs: number;
  private readonly maxFailedAttempts: number;
  private readonly ipWindowMs: number;
  private readonly ipMaxAttempts: number;
  private readonly changeListeners = new Set<() => void>();
  private readonly devices = new Map<string, DeviceEntry>();
  private readonly ipAttempts = new Map<string, number[]>();
  private readonly revokeListeners = new Set<(deviceId: string) => void>();
  private code: ActiveCode | null = null;
  private readonly rotationGraceMs: number;
  /** Increments with every sharing session; trusted secrets issued in an older one rotate on first use. */
  private sessionEpoch = 0;
  /** Screen invites by player device id; at most one live invite per screen. */
  private readonly invites = new Map<string, ActiveInvite>();

  constructor(opts: WebSharePairingOptions = {}) {
    this.store = opts.store;
    this.now = opts.now ?? Date.now;
    this.codeTtlMs = opts.codeTtlMs ?? PAIRING_CODE_TTL_MS;
    this.maxFailedAttempts = opts.maxFailedAttempts ?? PAIRING_MAX_FAILED_ATTEMPTS;
    this.ipWindowMs = opts.ipWindowMs ?? DEFAULT_IP_WINDOW_MS;
    this.ipMaxAttempts = opts.ipMaxAttempts ?? DEFAULT_IP_MAX_ATTEMPTS;
    this.rotationGraceMs = opts.rotationGraceMs ?? DEFAULT_ROTATION_GRACE_MS;
    if (opts.onChange) this.changeListeners.add(opts.onChange);

    let loaded: WebShareTrustData | null | undefined = null;
    try {
      loaded = this.store?.load();
    } catch {
      loaded = null;
    }
    const storedHostId = loaded && typeof loaded.hostId === "string" && HOST_ID_RE.test(loaded.hostId)
      ? loaded.hostId
      : null;
    if (opts.hostId !== undefined && !HOST_ID_RE.test(opts.hostId)) {
      throw new Error("Invalid web share host id");
    }
    this.hostId = opts.hostId ?? storedHostId ?? randomId(24);
    // A pairing stored under another host identity is never inherited.
    if (storedHostId && storedHostId === this.hostId && Array.isArray(loaded?.devices)) {
      for (const rec of loaded!.devices) {
        if (!rec || typeof rec !== "object") continue;
        if (!DEVICE_ID_RE.test(String(rec.deviceId)) || !TOKEN_HASH_RE.test(String(rec.tokenHash))) continue;
        if (!isRole(rec.role)) continue;
        const name = sanitizeDeviceName(rec.name) ?? "Browser";
        if (this.devices.size >= MAX_DEVICES) break;
        const lastSeen = parseIso(rec.lastSeenAt);
        this.devices.set(rec.deviceId, {
          deviceId: rec.deviceId,
          name,
          role: rec.role,
          guest: false,
          canUpload: rec.canUpload === true,
          tokenHash: rec.tokenHash,
          pairedAt: parseIso(rec.pairedAt) ?? this.now(),
          lastSeenAt: lastSeen,
          lastPersistedSeenAt: lastSeen,
          lastIp: cleanIp(rec.lastIp),
          // Loaded secrets belong to an earlier run, so they rotate the first time they are used.
          sessionEpoch: -1,
        });
      }
    }
    if (storedHostId !== this.hostId || !loaded) this.persist();
  }

  // ---------- Pairing codes ----------

  /** Issue a fresh code, replacing any previous one. */
  issueCode(): PairingCodeInfo {
    this.code = { code: generatePairingCode(), expiresAt: this.now() + this.codeTtlMs, failedAttempts: 0 };
    this.changed();
    return { code: this.code.code, expiresAt: this.code.expiresAt };
  }

  getActiveCode(): PairingCodeInfo | null {
    if (!this.code) return null;
    if (this.now() >= this.code.expiresAt) {
      this.code = null;
      return null;
    }
    return { code: this.code.code, expiresAt: this.code.expiresAt };
  }

  /** Milliseconds until the active code expires (in this manager's clock), or null. */
  codeRemainingMs(): number | null {
    const c = this.getActiveCode();
    return c ? Math.max(0, c.expiresAt - this.now()) : null;
  }

  clearCode(): void {
    if (!this.code) return;
    this.code = null;
    this.changed();
  }

  /** True when the IP has exhausted its pairing attempt budget in the current window. */
  isRateLimited(ip: string): boolean {
    return this.recentAttempts(ip).length >= this.ipMaxAttempts;
  }

  private recentAttempts(ip: string): number[] {
    const cutoff = this.now() - this.ipWindowMs;
    const list = (this.ipAttempts.get(ip) ?? []).filter((t) => t > cutoff);
    if (list.length) this.ipAttempts.set(ip, list);
    else this.ipAttempts.delete(ip);
    return list;
  }

  private recordAttempt(ip: string): void {
    const list = this.recentAttempts(ip);
    list.push(this.now());
    this.ipAttempts.set(ip, list);
    if (this.ipAttempts.size > MAX_TRACKED_IPS) {
      // Drop the oldest-inserted entries; Map preserves insertion order.
      for (const key of this.ipAttempts.keys()) {
        if (this.ipAttempts.size <= MAX_TRACKED_IPS) break;
        if (key !== ip) this.ipAttempts.delete(key);
      }
    }
  }

  /**
   * Attempt to pair. Synchronous by design: validation and consumption of the code happen
   * without yielding, so two concurrent correct submissions cannot both succeed.
   *
   * Pairing again from the same browser replaces its old entry instead of adding another: the
   * device named by `previousCredential` (the browser's existing cookie), and any device of the same
   * kind (trusted or guest) with the same name that last connected from the same IP.
   */
  pair(
    req: { code?: unknown; role?: unknown; deviceName?: unknown; guest?: unknown },
    clientIp: string,
    previousCredential?: string | null,
  ): PairAttemptResult {
    if (this.isRateLimited(clientIp)) return { ok: false, error: "rate_limited" };
    this.recordAttempt(clientIp);

    const role = req.role;
    const name = sanitizeDeviceName(req.deviceName);
    const code = typeof req.code === "string" ? req.code.trim() : "";
    const codeRe = new RegExp(`^\\d{${PAIRING_CODE_LENGTH}}$`);
    if (!isRole(role) || !name || !codeRe.test(code) || (req.guest !== undefined && typeof req.guest !== "boolean")) {
      return { ok: false, error: "bad_request" };
    }

    const active = this.code;
    if (!active) return { ok: false, error: "expired" };
    if (this.now() >= active.expiresAt) {
      this.code = null;
      this.changed();
      return { ok: false, error: "expired" };
    }
    if (!timingSafeEqualString(code, active.code)) {
      active.failedAttempts += 1;
      if (active.failedAttempts >= this.maxFailedAttempts) {
        this.code = null;
        this.changed();
      }
      return { ok: false, error: "invalid_code" };
    }
    // Consume on success.
    this.code = null;

    const guest = req.guest === true;
    const replaced = this.findReplacedDevices(name, guest, clientIp, previousCredential);
    const replacedTrusted = replaced.filter((e) => !e.guest).length;
    if (!guest && this.trustedCount() - replacedTrusted >= MAX_DEVICES) {
      this.changed();
      return { ok: false, error: "bad_request" };
    }
    return { ok: true, ...this.createDevice(name, role, guest, clientIp, replaced) };
  }

  private createDevice(
    name: string,
    role: WebShareRole,
    guest: boolean,
    clientIp: string,
    replaced: DeviceEntry[],
  ): { device: AuthenticatedDevice; credential: string } {
    const replacedTrusted = replaced.filter((e) => !e.guest).length;
    for (const old of replaced) {
      this.devices.delete(old.deviceId);
      this.invites.delete(old.deviceId);
    }
    const deviceId = randomId(18);
    const secret = randomId(32);
    const entry: DeviceEntry = {
      deviceId,
      name,
      role,
      guest,
      canUpload: false,
      tokenHash: hashDeviceSecret(this.hostId, deviceId, secret),
      pairedAt: this.now(),
      lastSeenAt: this.now(),
      lastIp: cleanIp(clientIp),
      sessionEpoch: this.sessionEpoch,
    };
    this.devices.set(deviceId, entry);
    if (!guest || replacedTrusted) this.persist();
    this.notifyRevoked(replaced.map((e) => e.deviceId));
    this.changed();
    return {
      device: { deviceId, name, role, guest, canUpload: false },
      credential: `${CREDENTIAL_PREFIX}.${deviceId}.${secret}`,
    };
  }

  // ---------- Screen invites ("Connect a phone" QR on a player) ----------

  /**
   * Issue a one-use invite for a paired player screen, replacing that screen's previous invite.
   * Scanning it pairs a phone as a Remote (a guest when the screen itself is a guest) and opens
   * the remote for that screen. Returns null when the device is not a paired player.
   */
  issueScreenInvite(screenId: string): ScreenInviteInfo | null {
    const screen = this.devices.get(screenId);
    if (!screen || screen.role !== "player") return null;
    const token = randomId(32);
    const expiresAt = this.now() + this.codeTtlMs;
    this.invites.set(screenId, { tokenHash: this.inviteHash(token), expiresAt });
    this.pruneInvites();
    return { token, screenId, expiresAt };
  }

  /**
   * Redeem a screen invite. Synchronous like pair(): the invite is consumed before anything yields.
   * A browser that is already a paired Remote keeps its credential (nothing new is created); any
   * other browser is paired as a new Remote, replacing its own earlier entry like pair() does.
   */
  redeemScreenInvite(
    req: { invite?: unknown; deviceName?: unknown },
    clientIp: string,
    current: AuthenticatedDevice | null,
    previousCredential?: string | null,
  ): InviteAttemptResult {
    if (this.isRateLimited(clientIp)) return { ok: false, error: "rate_limited" };
    this.recordAttempt(clientIp);
    const token = typeof req.invite === "string" ? req.invite : "";
    const name = current?.role === "remote" ? current.name : sanitizeDeviceName(req.deviceName);
    if (!INVITE_RE.test(token) || !name) return { ok: false, error: "bad_request" };
    if (current && current.role !== "remote") return { ok: false, error: "bad_request" };

    const hash = this.inviteHash(token);
    let screenId: string | null = null;
    let found: ActiveInvite | null = null;
    for (const [id, invite] of this.invites) {
      if (timingSafeEqualString(hash, invite.tokenHash)) {
        screenId = id;
        found = invite;
        break;
      }
    }
    if (!screenId || !found) return { ok: false, error: "invalid_code" };
    this.invites.delete(screenId);
    if (this.now() >= found.expiresAt) return { ok: false, error: "expired" };
    const screen = this.devices.get(screenId);
    if (!screen || screen.role !== "player") return { ok: false, error: "expired" };

    if (current) return { ok: true, screenId, device: current };
    // A phone invited by a guest screen is a guest too; a trusted screen's invite makes a trusted remote.
    const guest = screen.guest;
    const replaced = this.findReplacedDevices(name, guest, clientIp, previousCredential);
    const replacedTrusted = replaced.filter((e) => !e.guest).length;
    if (!guest && this.trustedCount() - replacedTrusted >= MAX_DEVICES) return { ok: false, error: "bad_request" };
    return { ok: true, screenId, ...this.createDevice(name, "remote", guest, clientIp, replaced) };
  }

  /** Drop a screen's live invite (the QR dialog closed). */
  cancelScreenInvite(screenId: string): void {
    this.invites.delete(screenId);
  }

  private inviteHash(token: string): string {
    return crypto.createHash("sha256").update(`${INVITE_DOMAIN}\0${this.hostId}\0${token}`, "utf8").digest("hex");
  }

  private pruneInvites(): void {
    const now = this.now();
    for (const [id, invite] of this.invites) {
      if (now >= invite.expiresAt || !this.devices.has(id)) this.invites.delete(id);
    }
  }

  private findReplacedDevices(
    name: string,
    guest: boolean,
    clientIp: string,
    previousCredential?: string | null,
  ): DeviceEntry[] {
    const out = new Map<string, DeviceEntry>();
    const parsed = parseCredential(previousCredential);
    const prev = parsed ? this.devices.get(parsed.deviceId) : undefined;
    if (prev && parsed && timingSafeEqualString(hashDeviceSecret(this.hostId, parsed.deviceId, parsed.secret), prev.tokenHash)) {
      out.set(prev.deviceId, prev);
    }
    const ip = cleanIp(clientIp);
    const key = name.toLocaleLowerCase();
    if (ip) {
      for (const e of this.devices.values()) {
        if (e.guest === guest && e.lastIp === ip && e.name.toLocaleLowerCase() === key) out.set(e.deviceId, e);
      }
    }
    return [...out.values()];
  }

  // ---------- Credentials ----------

  /**
   * Start a new sharing session. Every trusted device's secret is replaced the first time it is used
   * in the new session, so a cookie copied in an earlier session stops working once the real device
   * has connected again.
   */
  beginSession(): void {
    this.sessionEpoch += 1;
  }

  /**
   * Resolve a cookie credential to its device, or null. Updates lastSeenAt (and lastIp when given).
   *
   * A trusted device whose secret was issued in an earlier sharing session gets a new secret here;
   * `onCredential` receives the credential the browser should store from now on (the integrator
   * sends it as Set-Cookie). The old secret keeps working for a short grace period only.
   */
  authenticate(
    credential: string | undefined | null,
    clientIp?: string,
    onCredential?: (credential: string) => void,
  ): AuthenticatedDevice | null {
    const parsed = parseCredential(credential);
    if (!parsed) return null;
    const entry = this.devices.get(parsed.deviceId);
    const expected = entry?.tokenHash ?? "0".repeat(64);
    const actual = hashDeviceSecret(this.hostId, parsed.deviceId, parsed.secret);
    const now = this.now();
    let usedPrevious = false;
    if (!timingSafeEqualString(actual, expected) || !entry) {
      if (
        !entry ||
        !entry.previousTokenHash ||
        entry.previousValidUntil === undefined ||
        now >= entry.previousValidUntil ||
        !timingSafeEqualString(actual, entry.previousTokenHash)
      ) {
        return null;
      }
      usedPrevious = true;
    }
    if (entry.previousValidUntil !== undefined && now >= entry.previousValidUntil) {
      entry.previousTokenHash = undefined;
      entry.previousValidUntil = undefined;
      entry.rotatedCredential = undefined;
    }
    entry.lastSeenAt = now;
    const ip = cleanIp(clientIp);
    const ipChanged = ip !== undefined && ip !== entry.lastIp;
    if (ipChanged) entry.lastIp = ip;
    let rotated = false;
    if (usedPrevious) {
      if (entry.rotatedCredential) onCredential?.(entry.rotatedCredential);
    } else if (!entry.guest && entry.sessionEpoch !== this.sessionEpoch) {
      const secret = randomId(32);
      const next = `${CREDENTIAL_PREFIX}.${entry.deviceId}.${secret}`;
      entry.previousTokenHash = entry.tokenHash;
      entry.previousValidUntil = now + this.rotationGraceMs;
      entry.rotatedCredential = next;
      entry.tokenHash = hashDeviceSecret(this.hostId, entry.deviceId, secret);
      entry.sessionEpoch = this.sessionEpoch;
      rotated = true;
      onCredential?.(next);
    }
    if (!entry.guest && (rotated || ipChanged || now - (entry.lastPersistedSeenAt ?? 0) >= LAST_SEEN_PERSIST_MS)) {
      entry.lastPersistedSeenAt = now;
      this.persist();
    }
    return {
      deviceId: entry.deviceId,
      name: entry.name,
      role: entry.role,
      guest: entry.guest,
      canUpload: entry.canUpload === true && !entry.guest,
    };
  }

  /**
   * CSRF token for the device named by the credential. Keyed by the host identity (which never
   * leaves the host) and the device id, so it is stateless, survives restarts and stays the same when
   * the device's secret rotates; open pages keep working. Only call it for an authenticated credential.
   */
  csrfTokenFor(credential: string | undefined | null): string | null {
    const parsed = parseCredential(credential);
    if (!parsed) return null;
    return crypto
      .createHmac("sha256", this.hostId)
      .update(`${CSRF_DOMAIN}\0${this.hostId}\0${parsed.deviceId}`, "utf8")
      .digest("base64url");
  }

  verifyCsrf(credential: string | undefined | null, header: string | undefined | null): boolean {
    const expected = this.csrfTokenFor(credential);
    if (!expected || typeof header !== "string" || !header) return false;
    return timingSafeEqualString(header, expected);
  }

  // ---------- Devices ----------

  getDevice(deviceId: string): AuthenticatedDevice | null {
    const e = this.devices.get(deviceId);
    return e
      ? { deviceId: e.deviceId, name: e.name, role: e.role, guest: e.guest, canUpload: e.canUpload === true && !e.guest }
      : null;
  }

  /** Toggle upload permission for a trusted device. Guests can never upload. */
  setDeviceCanUpload(deviceId: string, canUpload: boolean): boolean {
    const entry = this.devices.get(deviceId);
    if (!entry || entry.guest) return false;
    const next = canUpload === true;
    if (entry.canUpload === next) return true;
    entry.canUpload = next;
    this.persist();
    this.changed();
    return true;
  }

  listDevices(): WebShareTrustedDevice[] {
    return Array.from(this.devices.values())
      .sort((a, b) => a.pairedAt - b.pairedAt)
      .map((e) => ({
        deviceId: e.deviceId,
        name: e.name,
        role: e.role,
        guest: e.guest,
        canUpload: e.canUpload === true && !e.guest,
        pairedAt: new Date(e.pairedAt).toISOString(),
        ...(e.lastSeenAt !== undefined ? { lastSeenAt: new Date(e.lastSeenAt).toISOString() } : {}),
      }));
  }

  /** Stored records exactly as persisted (for tests and diagnostics). */
  exportTrustData(): WebShareTrustData {
    return {
      version: 1,
      hostId: this.hostId,
      devices: Array.from(this.devices.values())
        .filter((e) => !e.guest)
        .map((e) => ({
          deviceId: e.deviceId,
          name: e.name,
          role: e.role,
          tokenHash: e.tokenHash,
          pairedAt: new Date(e.pairedAt).toISOString(),
          ...(e.lastSeenAt !== undefined ? { lastSeenAt: new Date(e.lastSeenAt).toISOString() } : {}),
          ...(e.lastIp ? { lastIp: e.lastIp } : {}),
          ...(e.canUpload === true ? { canUpload: true } : {}),
        })),
    };
  }

  onChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onRevoke(listener: (deviceId: string) => void): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  revoke(deviceId: string): boolean {
    const entry = this.devices.get(deviceId);
    if (!entry) return false;
    this.devices.delete(deviceId);
    this.invites.delete(deviceId);
    if (!entry.guest) this.persist();
    this.notifyRevoked([deviceId]);
    this.changed();
    return true;
  }

  /** Guests expire when sharing stops. Returns the dropped ids. */
  dropGuests(): string[] {
    const dropped: string[] = [];
    for (const [id, e] of this.devices) {
      if (e.guest) {
        this.devices.delete(id);
        this.invites.delete(id);
        dropped.push(id);
      }
    }
    if (dropped.length) {
      this.notifyRevoked(dropped);
      this.changed();
    }
    return dropped;
  }

  revokeAll(): string[] {
    const ids = Array.from(this.devices.keys());
    this.devices.clear();
    this.invites.clear();
    this.code = null;
    this.persist();
    if (ids.length) this.notifyRevoked(ids);
    this.changed();
    return ids;
  }

  private trustedCount(): number {
    let n = 0;
    for (const e of this.devices.values()) if (!e.guest) n += 1;
    return n;
  }

  private notifyRevoked(ids: string[]): void {
    for (const id of ids) {
      for (const l of this.revokeListeners) {
        try { l(id); } catch { /* listener errors must not break revocation */ }
      }
    }
  }

  private persist(): void {
    if (!this.store) return;
    try {
      this.store.save(this.exportTrustData());
    } catch {
      // Persistence failure leaves in-memory trust intact; the integrator logs store errors.
    }
  }

  private changed(): void {
    for (const l of this.changeListeners) {
      try { l(); } catch { /* ignore */ }
    }
  }
}
