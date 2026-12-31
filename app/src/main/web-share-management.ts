/**
 * Private loopback client for the Lumex Web Share gateway management channel (127.0.0.1:47103).
 *
 * Security invariants:
 * - Connects only to 127.0.0.1 (IPv4 loopback) with an explicit Host header and no Origin/Cookie.
 * - Reads the management key from LUMEX_GATEWAY_MANAGEMENT_KEY_FILE or, on Windows,
 *   %ProgramData%\Lumex\web-share\shared-auth\management-key.txt.
 * - Never exposes, logs, or echoes the management key or viewer passwords.
 * - Explicitly projects gateway JSON responses before returning data to IPC/renderer.
 */
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { normalizeCustomDomain } from "./web-share-http";
import { isLabEnabled, labDisabledError } from "./labs";
import type {
  BrowserAccessMode,
  WebShareGatewayDevice,
  WebShareGatewaySession,
  WebShareManagementActionResult,
  WebShareManagementErrorCode,
  WebShareManagementState,
} from "../shared/types";

export const WEB_SHARE_MANAGEMENT_HOST = "127.0.0.1";
export const WEB_SHARE_MANAGEMENT_PORT = 47103;
export const MANAGEMENT_KEY_HEADER = "x-lumex-management-key";

const MIN_MANAGEMENT_KEY_LENGTH = 32;
const MAX_KEY_FILE_BYTES = 4096;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const PASSWORD_TIMEOUT_MS = 15_000;
const MAX_PASSWORD_CHARS = 1024;

const KEY_CHAR_RE = /^[\x21-\x7e]+$/;
const ID_RE = /^[a-f0-9]{1,128}$/i;

export interface ManagementClientOptions {
  /** Test-only override for loopback port; production always uses 47103. */
  port?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  passwordTimeoutMs?: number;
  fsImpl?: Pick<typeof fs, "statSync" | "readFileSync">;
  /** Optional override for the Public Web Share Gateway Labs gate (defaults to isLabEnabled("publicGateway")). */
  isPublicGatewayEnabled?: () => boolean;
}

export type KeyLoadResult =
  | { ok: true; key: string }
  | { ok: false; error: "key_missing" | "key_unreadable" | "key_invalid"; message: string };

export function resolveManagementKeyPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { ok: true; filePath: string } | { ok: false; error: "key_missing" | "key_invalid"; message: string } {
  const fromEnv = typeof env.LUMEX_GATEWAY_MANAGEMENT_KEY_FILE === "string"
    ? env.LUMEX_GATEWAY_MANAGEMENT_KEY_FILE.trim()
    : "";
  if (fromEnv) {
    if (fromEnv.includes("\0")) {
      return { ok: false, error: "key_invalid", message: "Management key path is invalid." };
    }
    const isAbs = platform === "win32" ? path.win32.isAbsolute(fromEnv) : path.posix.isAbsolute(fromEnv);
    if (!isAbs) {
      return { ok: false, error: "key_invalid", message: "Management key path must be an absolute path." };
    }
    return { ok: true, filePath: fromEnv };
  }

  if (platform === "win32") {
    const programData = (
      (typeof env.ProgramData === "string" && env.ProgramData.trim()) ||
      (typeof env.PROGRAMDATA === "string" && env.PROGRAMDATA.trim()) ||
      "C:\\ProgramData"
    );
    return {
      ok: true,
      filePath: path.win32.join(programData, "Lumex", "web-share", "shared-auth", "management-key.txt"),
    };
  }

  return {
    ok: false,
    error: "key_missing",
    message: "Management key file is not configured. Set LUMEX_GATEWAY_MANAGEMENT_KEY_FILE.",
  };
}

export function readManagementKey(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fsImpl: Pick<typeof fs, "statSync" | "readFileSync"> = fs,
): KeyLoadResult {
  const resolved = resolveManagementKeyPath(env, platform);
  if (!resolved.ok) return resolved;

  let stat: fs.Stats;
  try {
    stat = fsImpl.statSync(resolved.filePath);
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "ENOENT") {
      return { ok: false, error: "key_missing", message: "Management key file was not found." };
    }
    return { ok: false, error: "key_unreadable", message: "Management key file could not be read." };
  }

  if (!stat.isFile() || stat.size > MAX_KEY_FILE_BYTES) {
    return { ok: false, error: "key_invalid", message: "Management key file is invalid." };
  }

  let raw: string;
  try {
    raw = String(fsImpl.readFileSync(resolved.filePath, "utf8"));
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "ENOENT") {
      return { ok: false, error: "key_missing", message: "Management key file was not found." };
    }
    return { ok: false, error: "key_unreadable", message: "Management key file could not be read." };
  }

  const key = raw.replace(/^\uFEFF/, "").trim();
  if (key.length < MIN_MANAGEMENT_KEY_LENGTH || !KEY_CHAR_RE.test(key)) {
    return { ok: false, error: "key_invalid", message: "Management key format is invalid." };
  }
  return { ok: true, key };
}

function weakPasswordMessage(reason: string | undefined): string {
  switch (reason) {
    case "too_short":
      return "Password must be at least 12 characters.";
    case "too_long":
      return "Password is too long (maximum 1024 characters).";
    case "common":
      return "Choose a less common password.";
    case "too_simple":
      return "Password needs more varied characters.";
    case "invalid":
      return "Password contains unsupported control characters.";
    default:
      return "Password does not meet security requirements.";
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sanitizeSession(raw: unknown): WebShareGatewaySession | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sessionId !== "string" || !ID_RE.test(obj.sessionId)) return null;
  const deviceId = obj.deviceId === null || obj.deviceId === undefined
    ? null
    : (typeof obj.deviceId === "string" && ID_RE.test(obj.deviceId) ? obj.deviceId : null);
  const createdAtMs = finiteNumber(obj.createdAtMs);
  const lastActiveAtMs = finiteNumber(obj.lastActiveAtMs);
  const expiresAtMs = finiteNumber(obj.expiresAtMs);
  const absoluteExpiresAtMs = finiteNumber(obj.absoluteExpiresAtMs);
  if (createdAtMs === null || lastActiveAtMs === null || expiresAtMs === null || absoluteExpiresAtMs === null) {
    return null;
  }
  return { sessionId: obj.sessionId, deviceId, createdAtMs, lastActiveAtMs, expiresAtMs, absoluteExpiresAtMs };
}

/** The name comes from another computer: strip control and invisible formatting characters, and cap it. */
function sanitizeDeviceName(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.slice(0, 1024).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").replace(/\s+/g, " ").trim();
  return [...text].slice(0, 64).join("").trim();
}

function sanitizeDevice(raw: unknown): WebShareGatewayDevice | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.deviceId !== "string" || !ID_RE.test(obj.deviceId)) return null;
  const createdAtMs = finiteNumber(obj.createdAtMs);
  const lastUsedAtMs = finiteNumber(obj.lastUsedAtMs);
  const expiresAtMs = finiteNumber(obj.expiresAtMs);
  if (createdAtMs === null || lastUsedAtMs === null) return null;
  const kind = obj.kind === "app" ? "app" : "browser"; // an older gateway sends no kind
  // Only an app may have no expiry, and it must say so explicitly.
  if (expiresAtMs === null && !(kind === "app" && obj.expiresAtMs === null)) return null;
  const name = kind === "app" ? sanitizeDeviceName(obj.name) : "";
  return { deviceId: obj.deviceId, createdAtMs, lastUsedAtMs, expiresAtMs, kind, ...(name ? { name } : {}) };
}

type RawGatewayResponse =
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; error: WebShareManagementErrorCode; reason?: string; message: string };

export interface WebShareManagementClient {
  getManagementState: (viewerEnabled: boolean) => Promise<WebShareManagementState>;
  setPassword: (password: string) => Promise<WebShareManagementActionResult>;
  /** Switching to Tailscale only also ends live sessions, but keeps remembered devices. */
  setAccessMode: (mode: BrowserAccessMode) => Promise<WebShareManagementActionResult>;
  revokeSession: (sessionId: string) => Promise<WebShareManagementActionResult>;
  revokeDevice: (deviceId: string) => Promise<WebShareManagementActionResult>;
  /** End live sessions but keep remembered devices. */
  endAllSessions: () => Promise<WebShareManagementActionResult>;
  /** Sign out everywhere, forgetting every remembered device. */
  revokeAll: () => Promise<WebShareManagementActionResult>;
}

export function createWebShareManagementClient(options: ManagementClientOptions = {}): WebShareManagementClient {
  const port = options.port ?? WEB_SHARE_MANAGEMENT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError("Management port must be a valid TCP port number");
  }
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const passwordTimeoutMs = options.passwordTimeoutMs ?? PASSWORD_TIMEOUT_MS;
  const fsImpl = options.fsImpl ?? fs;
  const isPublicGatewayEnabled = options.isPublicGatewayEnabled ?? (() => isLabEnabled("publicGateway"));

  const request = (
    method: "GET" | "POST",
    urlPath: string,
    payload?: Record<string, unknown>,
    timeoutMs: number = defaultTimeoutMs,
  ): Promise<RawGatewayResponse> => {
    const keyResult = readManagementKey(env, platform, fsImpl);
    if (!keyResult.ok) {
      return Promise.resolve({ ok: false, error: keyResult.error, message: keyResult.message });
    }

    const encodedBody = payload !== undefined ? Buffer.from(JSON.stringify(payload), "utf8") : null;
    const headers: http.OutgoingHttpHeaders = {
      Host: `${WEB_SHARE_MANAGEMENT_HOST}:${port}`,
      [MANAGEMENT_KEY_HEADER]: keyResult.key,
      Accept: "application/json",
      Connection: "close",
    };
    if (encodedBody !== null) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = encodedBody.length;
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: RawGatewayResponse) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const req = http.request(
        {
          hostname: WEB_SHARE_MANAGEMENT_HOST,
          port,
          family: 4,
          method,
          path: urlPath,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on("data", (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > MAX_RESPONSE_BYTES) {
              res.destroy();
              finish({ ok: false, error: "unavailable", message: "Gateway returned an oversized response." });
              return;
            }
            chunks.push(chunk);
          });

          res.on("end", () => {
            const status = res.statusCode ?? 0;
            let parsed: unknown = null;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            } catch {
              parsed = null;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              finish({ ok: false, error: "unavailable", message: "Gateway returned an invalid response." });
              return;
            }
            const body = parsed as Record<string, unknown>;
            if (status >= 200 && status < 300 && body.ok === true) {
              finish({ ok: true, status, body });
              return;
            }

            if (status === 403) {
              finish({ ok: false, error: "unauthorized", message: "Gateway rejected the management key." });
              return;
            }
            if (body.error === "password_required") {
              finish({ ok: false, error: "bad_request", message: "Set a viewer password before opening browser access to the internet." });
              return;
            }
            if (status === 409 || body.error === "busy") {
              finish({
                ok: false,
                error: "busy",
                message: "Gateway is busy processing another password change. Try again.",
              });
              return;
            }
            if (status === 400 && body.error === "weak_password") {
              const reason = typeof body.reason === "string" ? body.reason : undefined;
              finish({
                ok: false,
                error: "weak_password",
                ...(reason ? { reason } : {}),
                message: weakPasswordMessage(reason),
              });
              return;
            }
            if (status === 400) {
              finish({ ok: false, error: "bad_request", message: "Gateway rejected the request." });
              return;
            }
            if (status === 404) {
              finish({ ok: false, error: "not_found", message: "Gateway management endpoint was not found." });
              return;
            }
            finish({ ok: false, error: "unavailable", message: "Gateway returned an unexpected error." });
          });

          res.on("error", () => {
            finish({
              ok: false,
              error: "gateway_unreachable",
              message: `Web Share gateway is not reachable on ${WEB_SHARE_MANAGEMENT_HOST}:${port}.`,
            });
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("timeout"));
      });

      req.on("error", () => {
        finish({
          ok: false,
          error: "gateway_unreachable",
          message: `Web Share gateway is not reachable on ${WEB_SHARE_MANAGEMENT_HOST}:${port}.`,
        });
      });

      if (encodedBody !== null) req.write(encodedBody);
      req.end();
    });
  };

  return {
    async getManagementState(viewerEnabled: boolean): Promise<WebShareManagementState> {
      const health = await request("GET", "/health");
      if (!health.ok) {
        return {
          viewerEnabled,
          gateway: {
            reachable: false,
            passwordConfigured: false,
            sessionCount: 0,
            deviceCount: 0,
            error: health.error,
            message: health.message,
          },
          sessions: [],
          devices: [],
        };
      }

      const passwordConfigured = health.body.passwordConfigured === true;
      const publicGatewayEnabled = isPublicGatewayEnabled();
      const rawAccessMode = health.body.accessMode;
      // When Public Web Share Gateway is disabled in Labs, do not expose "public" mode or public gateway hostnames
      // (saved gateway config on disk is preserved). Treat a saved "public" mode as non-public ("tailscale").
      const effectiveAccessMode: BrowserAccessMode | undefined =
        rawAccessMode === "tailscale"
          ? "tailscale"
          : rawAccessMode === "public"
            ? (publicGatewayEnabled ? "public" : "tailscale")
            : undefined;
      const host = publicGatewayEnabled ? normalizeCustomDomain(health.body.host) : undefined;
      const access = {
        ...(effectiveAccessMode ? { accessMode: effectiveAccessMode } : {}),
        ...(host ? { host } : {}),
      };
      const sessionsRes = await request("GET", "/sessions");
      if (!sessionsRes.ok) {
        return {
          viewerEnabled,
          gateway: {
            reachable: true,
            passwordConfigured,
            sessionCount: finiteNumber(health.body.sessions) ?? 0,
            deviceCount: finiteNumber(health.body.devices) ?? 0,
            ...access,
            error: sessionsRes.error,
            message: sessionsRes.message,
          },
          sessions: [],
          devices: [],
        };
      }

      const sessions = Array.isArray(sessionsRes.body.sessions)
        ? sessionsRes.body.sessions.map(sanitizeSession).filter((s): s is WebShareGatewaySession => s !== null)
        : [];
      const devices = Array.isArray(sessionsRes.body.devices)
        ? sessionsRes.body.devices.map(sanitizeDevice).filter((d): d is WebShareGatewayDevice => d !== null)
        : [];

      return {
        viewerEnabled,
        gateway: {
          reachable: true,
          passwordConfigured,
          sessionCount: sessions.length,
          deviceCount: devices.length,
          ...access,
        },
        sessions,
        devices,
      };
    },

    async setPassword(password: string): Promise<WebShareManagementActionResult> {
      if (typeof password !== "string" || password.length === 0) {
        return { ok: false, error: "weak_password", reason: "too_short", message: weakPasswordMessage("too_short") };
      }
      if ([...password].length > MAX_PASSWORD_CHARS) {
        return { ok: false, error: "weak_password", reason: "too_long", message: weakPasswordMessage("too_long") };
      }
      const res = await request("POST", "/password", { password }, passwordTimeoutMs);
      if (!res.ok) {
        return { ok: false, error: res.error, ...(res.reason ? { reason: res.reason } : {}), message: res.message };
      }
      return { ok: true };
    },

    async setAccessMode(mode: BrowserAccessMode): Promise<WebShareManagementActionResult> {
      if (mode === "public" && !isPublicGatewayEnabled()) {
        const message = labDisabledError("publicGateway");
        return { ok: false, error: message as WebShareManagementErrorCode, message };
      }
      const res = await request("POST", "/access", { mode });
      if (res.ok) return { ok: true };
      return {
        ok: false,
        error: res.error,
        message: res.error === "not_found" ? "Update the Web Share gateway to choose who can connect." : res.message,
      };
    },

    async revokeSession(sessionId: string): Promise<WebShareManagementActionResult> {
      if (typeof sessionId !== "string" || !ID_RE.test(sessionId)) {
        return { ok: false, error: "bad_request", message: "Invalid session identifier." };
      }
      const res = await request("POST", "/sessions/revoke", { sessionId });
      if (!res.ok) return { ok: false, error: res.error, message: res.message };
      return { ok: true, revoked: res.body.revoked === true };
    },

    async revokeDevice(deviceId: string): Promise<WebShareManagementActionResult> {
      if (typeof deviceId !== "string" || !ID_RE.test(deviceId)) {
        return { ok: false, error: "bad_request", message: "Invalid device identifier." };
      }
      const res = await request("POST", "/devices/revoke", { deviceId });
      if (!res.ok) return { ok: false, error: res.error, message: res.message };
      return { ok: true, revoked: res.body.revoked === true };
    },

    async endAllSessions(): Promise<WebShareManagementActionResult> {
      let res = await request("POST", "/sessions/end-all", {});
      // A gateway from before this route can only sign out everything.
      if (!res.ok && res.error === "not_found") res = await request("POST", "/revoke-all", {});
      if (!res.ok) return { ok: false, error: res.error, message: res.message };
      return { ok: true };
    },

    async revokeAll(): Promise<WebShareManagementActionResult> {
      const res = await request("POST", "/revoke-all", {});
      if (!res.ok) return { ok: false, error: res.error, message: res.message };
      return { ok: true };
    },
  };
}

let defaultClient: WebShareManagementClient | null = null;

export function getWebShareManagementClient(): WebShareManagementClient {
  if (!defaultClient) {
    defaultClient = createWebShareManagementClient();
  }
  return defaultClient;
}
