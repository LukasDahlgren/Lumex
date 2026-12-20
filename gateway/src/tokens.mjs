// Random tokens, hashing and constant-time comparison.
import crypto from "node:crypto";

export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

export function hmac(key, value) {
  return crypto.createHmac("sha256", key).update(String(value)).digest("base64url");
}

/** Constant-time string equality that does not leak length (both sides hashed first). */
export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

/**
 * Stateless pre-login CSRF challenge. GET /login sets a random __Host- cookie and embeds
 * `${expiresAtMs}.${HMAC(key, cookie|expiresAtMs)}` in the form. Anonymous GETs allocate no server memory.
 * The key is per process, so a restart invalidates outstanding challenges.
 */
export class PreloginChallenges {
  constructor({ ttlMs, now, key = crypto.randomBytes(32) }) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.key = key;
  }

  issue() {
    const cookieValue = randomToken();
    const expiresAtMs = this.now() + this.ttlMs;
    return { cookieValue, token: `${expiresAtMs}.${hmac(this.key, `prelogin|${cookieValue}|${expiresAtMs}`)}`, expiresAtMs };
  }

  verify(cookieValue, token) {
    if (typeof cookieValue !== "string" || !TOKEN_RE.test(cookieValue)) return false;
    const m = typeof token === "string" ? /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(token) : null;
    if (!m) return false;
    const exp = Number(m[1]);
    const t = this.now();
    if (!(exp > t) || exp > t + this.ttlMs) return false;
    return safeEqual(m[2], hmac(this.key, `prelogin|${cookieValue}|${exp}`));
  }
}
