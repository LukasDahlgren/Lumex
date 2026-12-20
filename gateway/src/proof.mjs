// Gateway → host service proof. The host on 127.0.0.1:47102 must verify this on every request and reject
// anything unsigned, stale or mismatched. Reference implementation for the integration owner to port.
import crypto from "node:crypto";
import { hmac, safeEqual } from "./tokens.mjs";

export const GATEWAY_HEADERS = Object.freeze({
  session: "x-lumex-gateway-session",
  profile: "x-lumex-gateway-profile",
  role: "x-lumex-gateway-role",
  expires: "x-lumex-gateway-expires",
  time: "x-lumex-gateway-time",
  proof: "x-lumex-gateway-proof",
  nonce: "x-lumex-gateway-nonce",
});

export const REVOKE_PATH = "/__gateway/revoke";

function contextString({ method, target, sessionId, profileId, role, expiresAtMs, timeMs, nonce, body }) {
  const parts = ["lumex-gateway-v1", method, target, sessionId, profileId, role, String(expiresAtMs), String(timeMs)];
  if (method === "POST") parts.push(nonce, crypto.createHash("sha256").update(body).digest("hex"));
  return parts.join("\n");
}

/** Headers to attach to one upstream request. `target` is the exact path+query sent upstream. */
export function signContext(key, { method, target, session, expiresAtMs, body }, timeMs) {
  const fields = {
    method, target, body, nonce: crypto.randomBytes(16).toString("hex"), sessionId: session.sessionId, profileId: session.profileId, role: session.role, expiresAtMs, timeMs,
  };
  return {
    ...(method === "POST" ? { [GATEWAY_HEADERS.nonce]: fields.nonce } : {}),
    [GATEWAY_HEADERS.session]: fields.sessionId,
    [GATEWAY_HEADERS.profile]: fields.profileId,
    [GATEWAY_HEADERS.role]: fields.role,
    [GATEWAY_HEADERS.expires]: String(expiresAtMs),
    [GATEWAY_HEADERS.time]: String(timeMs),
    [GATEWAY_HEADERS.proof]: hmac(key, contextString(fields)),
  };
}

function one(headers, name) {
  const v = headers[name];
  return typeof v === "string" ? v : null;
}

/**
 * Host-side check. Returns a BrowserSessionContext ({ sessionId, profileId, role, expiresAtMs }) or null.
 * Rejects missing fields, a wrong role, an expired context and clock skew beyond maxSkewMs.
 */
export function verifyContext(key, headers, { method, target, body, nowMs, maxSkewMs = 30_000 }) {
  const sessionId = one(headers, GATEWAY_HEADERS.session);
  const profileId = one(headers, GATEWAY_HEADERS.profile);
  const role = one(headers, GATEWAY_HEADERS.role);
  const expires = one(headers, GATEWAY_HEADERS.expires);
  const time = one(headers, GATEWAY_HEADERS.time);
  const proof = one(headers, GATEWAY_HEADERS.proof);
  if (!sessionId || !/^[a-f0-9]{32}$/.test(sessionId) || !profileId || role !== "viewer") return null;
  if (!expires || !/^\d{1,16}$/.test(expires) || !time || !/^\d{1,16}$/.test(time) || !proof) return null;
  const expiresAtMs = Number(expires);
  const timeMs = Number(time);
  if (Math.abs(nowMs - timeMs) > maxSkewMs || expiresAtMs <= nowMs) return null;
  const nonce = one(headers, GATEWAY_HEADERS.nonce);
  if (method === "POST" && (!nonce || !/^[a-f0-9]{32}$/.test(nonce) || body == null)) return null;
  const expected = hmac(key, contextString({ method, target, body, nonce, sessionId, profileId, role, expiresAtMs, timeMs }));
  if (!safeEqual(proof, expected)) return null;
  return { sessionId, profileId, role, expiresAtMs };
}

function revokeString(timeMs, body) {
  return `lumex-gateway-revoke-v1\n${timeMs}\n${crypto.createHash("sha256").update(body).digest("hex")}`;
}

export function signRevoke(key, body, timeMs) {
  return { [GATEWAY_HEADERS.time]: String(timeMs), [GATEWAY_HEADERS.proof]: hmac(key, revokeString(timeMs, body)) };
}

/** Host-side check for POST /__gateway/revoke. Returns the parsed body or null. */
export function verifyRevoke(key, headers, body, { nowMs, maxSkewMs = 30_000 }) {
  const time = one(headers, GATEWAY_HEADERS.time);
  const proof = one(headers, GATEWAY_HEADERS.proof);
  if (!time || !/^\d{1,16}$/.test(time) || !proof || Math.abs(nowMs - Number(time)) > maxSkewMs) return null;
  if (!safeEqual(proof, hmac(key, revokeString(Number(time), body)))) return null;
  try {
    const parsed = JSON.parse(body);
    if (parsed && parsed.all === true && Object.keys(parsed).length === 1) return { all: true };
    if (parsed && Array.isArray(parsed.sessionIds) && Object.keys(parsed).length === 1
      && parsed.sessionIds.every((id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id))) return { sessionIds: parsed.sessionIds };
  } catch { /* fall through */ }
  return null;
}
