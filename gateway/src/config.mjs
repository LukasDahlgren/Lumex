// Gateway configuration. Fails closed: any missing or weak secret, host or state directory throws.
// Secrets come from the environment or from files named by *_FILE variables, never from argv.
import fs from "node:fs";
import path from "node:path";

const MINUTE = 60_000;

// Mirrors WEB_SHARE_BROWSER_DEFAULTS in app/src/shared/web-share-browser.ts (checked by test/contract.test.mjs).
export const BROWSER_DEFAULTS = Object.freeze({
  idleTimeoutMs: 30 * MINUTE,
  absoluteTimeoutMs: 12 * 60 * MINUTE,
  rememberDeviceMs: 30 * 24 * 60 * MINUTE,
  loginAttemptsPerSourcePerMinute: 5,
  loginAttemptsGlobalPerMinute: 30,
  maxConcurrentPasswordChecks: 2,
});

export const LOOPBACK = "127.0.0.1";
export const DEFAULT_PORTS = Object.freeze({ gateway: 47101, backend: 47102, management: 47103 });
export const MIN_SECRET_LENGTH = 32;

// OWASP baseline is m=19456 KiB, t=2, p=1. These defaults exceed it (64 MiB, 3 passes). Benchmark on the host.
export const DEFAULT_ARGON2 = Object.freeze({ memory: 65536, passes: 3, parallelism: 1, tagLength: 32, saltLength: 16 });

export const DEFAULT_LIMITS = Object.freeze({
  ...BROWSER_DEFAULTS,
  loginWindowMs: MINUTE,
  maxTrackedSources: 10_000,
  preloginTtlMs: 15 * MINUTE,
  rememberGraceMs: 60_000,
  appCookieMaxAgeMs: 400 * 24 * 60 * MINUTE, // cookie lifetime only; an app device itself never expires
  maxSessions: 500,
  maxRememberedDevices: 50,
  maxSessionsPerAppDevice: 16,
  maxPasswordChars: 1024,
  maxLoginBodyBytes: 4096,
  maxApiBodyBytes: 4096,
  maxUrlLength: 2048,
  maxHeaderBytes: 16 * 1024,
  maxConnections: 256,
  sweepIntervalMs: 5_000,
  mediaActivityIntervalMs: 10_000,
  upstreamHeadersTimeoutMs: 15_000,
  upstreamIdleTimeoutMs: 120_000,
  clientRequestTimeoutMs: 30_000,
  notifyTimeoutMs: 2_000,
  proofMaxSkewMs: 30_000,
});

export class ConfigError extends Error {}

function readSecret(env, name, readFile) {
  const fileVar = env[`${name}_FILE`];
  let value;
  if (fileVar) {
    try {
      value = String(readFile(fileVar, "utf8")).replace(/^\uFEFF/, "").trim();
    } catch {
      throw new ConfigError(`${name}_FILE is unreadable`);
    }
  } else if (typeof env[name] === "string") {
    value = env[name].trim();
  }
  if (!value) throw new ConfigError(`${name} is required`);
  if (value.length < MIN_SECRET_LENGTH) throw new ConfigError(`${name} must be at least ${MIN_SECRET_LENGTH} characters`);
  if (!/^[\x21-\x7e]+$/.test(value)) throw new ConfigError(`${name} must be printable ASCII without spaces`);
  return value;
}

function readPort(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d{1,5}$/.test(raw)) throw new ConfigError(`${name} must be a port number`);
  const port = Number(raw);
  if (port < 1 || port > 65535) throw new ConfigError(`${name} must be a port number`);
  return port;
}

// A DNS hostname only: lowercase, no port, no scheme, no IP literal. Browsers reach every network by this name.
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export function normalizeHosts(raw) {
  const hosts = String(raw || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!hosts.length) throw new ConfigError("LUMEX_GATEWAY_HOSTS is required");
  for (const h of hosts) if (!HOST_RE.test(h)) throw new ConfigError(`invalid host: ${h}`);
  return [...new Set(hosts)];
}

/** Build a complete configuration from an environment object. Throws ConfigError on any gap. */
export function loadConfig(env = process.env, { readFile = fs.readFileSync } = {}) {
  const hosts = normalizeHosts(env.LUMEX_GATEWAY_HOSTS);
  const edgeKey = readSecret(env, "LUMEX_GATEWAY_EDGE_KEY", readFile);
  const serviceKey = readSecret(env, "LUMEX_GATEWAY_SERVICE_KEY", readFile);
  const managementKey = readSecret(env, "LUMEX_GATEWAY_MANAGEMENT_KEY", readFile);
  if (new Set([edgeKey, serviceKey, managementKey]).size !== 3) {
    throw new ConfigError("edge, service and management keys must all differ");
  }
  const stateDir = env.LUMEX_GATEWAY_STATE_DIR;
  if (!stateDir || !path.isAbsolute(stateDir)) throw new ConfigError("LUMEX_GATEWAY_STATE_DIR must be an absolute path");
  const listenPort = readPort(env, "LUMEX_GATEWAY_PORT", DEFAULT_PORTS.gateway);
  const backendPort = readPort(env, "LUMEX_GATEWAY_BACKEND_PORT", DEFAULT_PORTS.backend);
  const managementPort = readPort(env, "LUMEX_GATEWAY_MANAGEMENT_PORT", DEFAULT_PORTS.management);
  if (new Set([listenPort, backendPort, managementPort]).size !== 3) throw new ConfigError("ports must all differ");
  const loginDir = env.LUMEX_GATEWAY_LOGIN_DIR || null;
  if (loginDir && !path.isAbsolute(loginDir)) throw new ConfigError("LUMEX_GATEWAY_LOGIN_DIR must be an absolute path");
  return buildConfig({ hosts, edgeKey, serviceKey, managementKey, stateDir, listenPort, backendPort, managementPort, loginDir });
}

/** Fill defaults for a programmatic configuration (tests, embedding). Validates the same invariants. */
export function buildConfig(input) {
  const hosts = Array.isArray(input.hosts) ? normalizeHosts(input.hosts.join(",")) : normalizeHosts(input.hosts);
  for (const key of ["edgeKey", "serviceKey", "managementKey"]) {
    if (typeof input[key] !== "string" || input[key].length < MIN_SECRET_LENGTH) throw new ConfigError(`${key} is too short`);
  }
  if (!input.stateDir || !path.isAbsolute(input.stateDir)) throw new ConfigError("stateDir must be absolute");
  return Object.freeze({
    hosts,
    edgeKey: input.edgeKey,
    serviceKey: input.serviceKey,
    managementKey: input.managementKey,
    stateDir: input.stateDir,
    loginDir: input.loginDir || null,
    listenHost: LOOPBACK,
    listenPort: input.listenPort ?? DEFAULT_PORTS.gateway,
    managementPort: input.managementPort ?? DEFAULT_PORTS.management,
    backend: Object.freeze({ host: LOOPBACK, port: input.backendPort ?? DEFAULT_PORTS.backend }),
    limits: Object.freeze({ ...DEFAULT_LIMITS, ...(input.limits || {}) }),
    argon2: Object.freeze({ ...DEFAULT_ARGON2, ...(input.argon2 || {}) }),
  });
}
