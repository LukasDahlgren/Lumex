// Argon2id password hashing (node:crypto) and the single viewer password file.
import crypto from "node:crypto";
import path from "node:path";
import { DEFAULT_ARGON2 } from "./config.mjs";
import { readJsonFile, writeJsonFileAtomic } from "./state-file.mjs";

export const PASSWORD_FILE = "password.json";
export const MIN_PASSWORD_CHARS = 12;
export const MAX_PASSWORD_CHARS = 1024;

// Bounds applied when parsing a stored hash so a tampered file cannot demand unbounded work.
const PARAM_BOUNDS = { memory: [8192, 1048576], passes: [1, 10], parallelism: [1, 8] };

export function argon2Available() {
  return typeof crypto.argon2 === "function";
}

function b64(buf) {
  return buf.toString("base64").replace(/=+$/, "");
}

function derive(password, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.argon2("argon2id", {
      message: Buffer.from(normalizePassword(password), "utf8"),
      nonce: salt,
      parallelism: params.parallelism,
      tagLength: params.tagLength,
      memory: params.memory,
      passes: params.passes,
    }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Unicode-normalize so the same passphrase typed on different keyboards verifies. Never truncates. */
export function normalizePassword(password) {
  return String(password).normalize("NFKC");
}

/** Produce a PHC string: $argon2id$v=19$m=..,t=..,p=..$salt$hash */
export async function hashPassword(password, params = DEFAULT_ARGON2) {
  const salt = crypto.randomBytes(params.saltLength ?? 16);
  const key = await derive(password, salt, params);
  return `$argon2id$v=19$m=${params.memory},t=${params.passes},p=${params.parallelism}$${b64(salt)}$${b64(key)}`;
}

export function parsePhc(phc) {
  const m = /^\$argon2id\$v=19\$m=(\d{1,7}),t=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]{11,64})\$([A-Za-z0-9+/]{22,128})$/.exec(String(phc));
  if (!m) return null;
  const params = { memory: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]) };
  for (const [k, [lo, hi]] of Object.entries(PARAM_BOUNDS)) {
    if (params[k] < lo || params[k] > hi) return null;
  }
  const salt = Buffer.from(m[4], "base64");
  const hash = Buffer.from(m[5], "base64");
  if (salt.length < 8 || hash.length < 16) return null;
  return { ...params, tagLength: hash.length, salt, hash };
}

export async function verifyPassword(password, phc) {
  const parsed = parsePhc(phc);
  if (!parsed) return false;
  const key = await derive(password, parsed.salt, parsed);
  return key.length === parsed.hash.length && crypto.timingSafeEqual(key, parsed.hash);
}

const COMMON = new Set([
  "password", "password1", "password123", "passw0rd", "123456789012", "1234567890123", "qwertyuiopas",
  "qwerty123456", "iloveyou1234", "letmein12345", "welcome12345", "administrator", "changeme1234",
  "lumexlumexlumex", "lumexpassword", "trustno1trustno1", "000000000000", "111111111111", "abc123abc123",
  "football1234", "monkey123456", "dragon123456", "sunshine1234", "princess1234", "baseball1234",
]);

/**
 * Local policy check. Returns null when acceptable, else a short reason code.
 * There is no breach-corpus lookup offline; the management UI should recommend a generated password.
 */
export function checkPasswordPolicy(password) {
  if (typeof password !== "string") return "invalid";
  const normalized = normalizePassword(password);
  if ([...normalized].length < MIN_PASSWORD_CHARS) return "too_short";
  if ([...normalized].length > MAX_PASSWORD_CHARS) return "too_long";
  if (/[\u0000-\u001f\u007f]/.test(normalized)) return "invalid";
  const lower = normalized.toLowerCase();
  if (COMMON.has(lower)) return "common";
  if (new Set(lower).size < 5) return "too_simple";
  return null;
}

/** The single viewer password. `epoch` changes on every reset and invalidates remembered devices. */
export class PasswordStore {
  constructor({ stateDir, params = DEFAULT_ARGON2, now = () => Date.now() }) {
    this.file = path.join(stateDir, PASSWORD_FILE);
    this.params = params;
    this.now = now;
    this.record = null;
  }

  load() {
    const data = readJsonFile(this.file);
    if (data && data.version === 1 && typeof data.epoch === "string" && /^[a-f0-9]{32}$/.test(data.epoch) && parsePhc(data.hash)) {
      this.record = { hash: data.hash, epoch: data.epoch, updatedAtMs: Number(data.updatedAtMs) || 0 };
    } else {
      this.record = null;
    }
    return this.record !== null;
  }

  isConfigured() {
    return this.record !== null;
  }

  get epoch() {
    return this.record ? this.record.epoch : null;
  }

  async verify(password) {
    if (!this.record) return false;
    return verifyPassword(password, this.record.hash);
  }

  /** Validate, hash and atomically replace the password. Returns the new epoch. */
  async set(password) {
    const reason = checkPasswordPolicy(password);
    if (reason) {
      const err = new Error(`password rejected: ${reason}`);
      err.code = reason;
      throw err;
    }
    const hash = await hashPassword(password, this.params);
    const record = { hash, epoch: crypto.randomBytes(16).toString("hex"), updatedAtMs: this.now() };
    writeJsonFileAtomic(this.file, { version: 1, ...record });
    this.record = record;
    return record.epoch;
  }
}
