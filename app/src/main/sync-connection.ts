/**
 * Where cross-device sync connects to: environment variables, then the connection saved in the app
 * (token encrypted by the operating system), then hand-written files, which Lumex only reads.
 */
import fs from "node:fs";
import path from "node:path";
import type { SyncConnectionFailure, SyncConnectionResult, SyncConnectionStatus, SyncTestResult } from "../shared/types";
import { DEV_DATA_DIR, getDataDir, getNextRemoteName, REMOTE_NAME, REPO_ROOT } from "./config";
import { readJsonFile, writeJsonAtomicOrThrow } from "./json-file";
import { isLabEnabled, labDisabledError } from "./labs";
import { defaultSecretStore, ENCRYPTION_UNAVAILABLE, type SecretStore } from "./secret-store";

const TEST_TIMEOUT_MS = 10_000;
const MAX_TEST_BYTES = 64 * 1024;
const UNREADABLE = "The saved sync token cannot be read on this computer. Enter it again.";
const connectionFile = () => path.join(getDataDir(), "sync-connection.json");

export interface ResolvedSyncConnection {
  url: string;
  token: string;
  source: SyncConnectionStatus["source"];
  /** Set when a saved connection cannot be read. It never falls back to a file, which may name another server. */
  error?: string;
}

export function assertSyncUrl(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))) {
    throw new Error("Cloud sync needs HTTPS (HTTP is allowed for localhost tests).");
  }
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const cleanUrl = (value: unknown): string => text(value).trim().replace(/\/+$/, "");

/** The last decryption, good or bad, so the operating system is asked once per saved token. */
let decrypted: { enc: string; token: string } | undefined;

function readSaved(secrets: SecretStore): { url: string; token: string } | null {
  const raw = readJsonFile<{ url?: unknown; tokenEnc?: unknown }>(connectionFile());
  if (!raw) return null;
  const enc = text(raw.tokenEnc);
  if (decrypted?.enc !== enc) {
    let token = "";
    try { token = enc ? secrets.decrypt(enc) : ""; } catch { /* Reported by the caller. */ }
    decrypted = { enc, token };
  }
  return { url: cleanUrl(raw.url), token: decrypted.token };
}

function readFiles(): { url: string; token: string } {
  // Never read sync configs from untrusted process.cwd(); use trusted app/data directories only.
  const dataDir = getDataDir();
  const legacyDataDir = path.join(path.dirname(dataDir === DEV_DATA_DIR ? REPO_ROOT : dataDir), "GWatch");
  const candidates = [
    path.dirname(process.execPath),
    process.env.PORTABLE_EXECUTABLE_DIR,
    REPO_ROOT,
    legacyDataDir,
    dataDir,
  ];
  const config: { url?: unknown; token?: unknown } = Object.assign(
    {},
    ...candidates
      .filter((dir): dir is string => Boolean(dir))
      .flatMap((dir) => [
        readJsonFile<object>(path.join(dir, ".gwatch-sync.json")),
        readJsonFile<object>(path.join(dir, ".lumex-sync.json")),
      ]),
  );
  return { url: cleanUrl(config.url), token: text(config.token).trim() };
}

export function resolveSyncConnection(secrets: SecretStore = defaultSecretStore()): ResolvedSyncConnection {
  const envUrl = cleanUrl(process.env.LUMEX_SYNC_URL);
  const envToken = text(process.env.LUMEX_SYNC_TOKEN).trim();
  if (envUrl && envToken) return { url: envUrl, token: envToken, source: "environment" };
  const saved = readSaved(secrets);
  if (saved && (!saved.url || !saved.token)) return { url: saved.url, token: "", source: "saved", error: UNREADABLE };
  const base = saved ?? readFiles();
  const url = envUrl || base.url;
  const token = envToken || base.token;
  if (!url || !token) return { url, token, source: null };
  return { url, token, source: envUrl || envToken ? "environment" : saved ? "saved" : "file" };
}

/** An address as shown to the user. A hand-written one can hold a password. */
function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) return url;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

export function getSyncConnectionStatus(secrets?: SecretStore): SyncConnectionStatus {
  const { url, source, error } = resolveSyncConnection(secrets);
  let problem = error ?? null;
  if (source && !problem) {
    try { assertSyncUrl(url); } catch (err) { problem = err instanceof Error ? err.message : "Invalid address."; }
  }
  return {
    enabled: isLabEnabled("cloudSync"),
    configured: source !== null && !problem,
    source,
    url: displayUrl(url),
    saved: fs.existsSync(connectionFile()),
    problem,
  };
}

type Failure = { ok: false; reason: SyncConnectionFailure; error: string };
const failure = (reason: SyncConnectionFailure, error: string): Failure => ({ ok: false, reason, error });

function parseConnection(value: unknown): { ok: true; url: string; token: string } | Failure {
  const input = value && typeof value === "object" ? value as { url?: unknown; token?: unknown } : {};
  const url = cleanUrl(input.url);
  const token = text(input.token).trim();
  if (!url || url.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(url) || !URL.canParse(url)) {
    return failure("invalid", "Enter the full address of your sync server, for example https://sync.example.com.");
  }
  const parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return failure("invalid", "Enter only the server address, without a user name, password or query.");
  }
  try { assertSyncUrl(url); } catch (err) { return failure("invalid", err instanceof Error ? err.message : "Invalid address."); }
  if (!/^[\x21-\x7e]{1,4096}$/.test(token)) return failure("invalid", "Enter the sync token of your server.");
  return { ok: true, url, token };
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_TEST_BYTES) return null;
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Only reads. The token is sent after the server has answered like a Lumex sync server. */
async function testServer(url: string, token: string, request: typeof fetch): Promise<SyncTestResult> {
  const notLumex = failure("not-lumex", "There is no Lumex sync server at this address.");
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const get = (route: string, headers: Record<string, string> = {}) =>
    request(`${url}${route}`, { headers: { Accept: "application/json", ...headers }, redirect: "manual", signal });
  const discard = (response: Response) => response.body?.cancel().catch(() => undefined);
  try {
    const health = await get("/health");
    if (!health.ok) {
      await discard(health);
      return health.status >= 500 ? failure("server-error", `The server answered with an error (HTTP ${health.status}). Check that it is running correctly.`) : notLumex;
    }
    const state = await readJson(health);
    if (state?.ok !== true || typeof state.db !== "string") return notLumex;

    // One database read for a file that does not exist.
    const lookup = await get(`/api/meta/lookup?cacheKey=${encodeURIComponent("lumex-connection-test|0|0")}`, { Authorization: `Bearer ${token}` });
    if (lookup.ok) return "meta" in (await readJson(lookup) ?? {}) ? { ok: true } : notLumex;
    await discard(lookup);
    if (lookup.status === 401) return failure("wrong-token", "The sync server does not accept this token.");
    if (lookup.status >= 500) return failure("server-error", `The sync server answered with an error (HTTP ${lookup.status}). Check that LUMEX_SYNC_TOKEN is set on it.`);
    return notLumex;
  } catch {
    return failure("unreachable", "Lumex could not reach the sync server. Check the address and that the server is running.");
  }
}

interface Options { secrets?: SecretStore; request?: typeof fetch }

/** Tests the given connection, or the one in use when none is given. */
export async function testSyncConnection(value?: unknown, { secrets, request = fetch }: Options = {}): Promise<SyncTestResult> {
  if (!isLabEnabled("cloudSync")) return failure("lab-disabled", labDisabledError("cloudSync"));
  let input = value;
  if (value === undefined || value === null) {
    const current = resolveSyncConnection(secrets);
    if (current.error) return failure("invalid", current.error);
    if (!current.source) return failure("invalid", "Cross-device sync is not set up yet.");
    input = current;
  }
  const parsed = parseConnection(input);
  return parsed.ok ? testServer(parsed.url, parsed.token, request) : parsed;
}

/** Tests and saves a connection. The caller restarts sync. */
export async function saveSyncConnection(value: unknown, { secrets = defaultSecretStore(), request = fetch }: Options = {}): Promise<SyncConnectionResult> {
  const fail = ({ reason, error }: Failure): SyncConnectionResult => ({ ok: false, reason, error, status: getSyncConnectionStatus(secrets) });
  if (!isLabEnabled("cloudSync")) return fail(failure("lab-disabled", labDisabledError("cloudSync")));
  if (process.env.LUMEX_SYNC_URL?.trim() || process.env.LUMEX_SYNC_TOKEN?.trim()) {
    return fail(failure("environment", "Environment variables set the sync server on this computer. Remove LUMEX_SYNC_URL and LUMEX_SYNC_TOKEN to use a connection saved in Lumex."));
  }
  // Sync would upload the current library now and mix it with the newly picked storage after the restart.
  if (getNextRemoteName() !== REMOTE_NAME) return fail(failure("restart-first", "Restart Lumex to finish changing the cloud storage, then set up sync."));
  const parsed = parseConnection(value);
  if (!parsed.ok) return fail(parsed);
  if (!secrets.isAvailable()) return fail(failure("encryption-unavailable", ENCRYPTION_UNAVAILABLE));
  const tested = await testServer(parsed.url, parsed.token, request);
  if (!tested.ok) return fail(tested);
  let tokenEnc: string;
  try {
    tokenEnc = secrets.encrypt(parsed.token);
  } catch {
    return fail(failure("encryption-unavailable", ENCRYPTION_UNAVAILABLE));
  }
  try {
    writeJsonAtomicOrThrow(connectionFile(), { version: 1, url: parsed.url, tokenEnc }, { mode: 0o600 });
  } catch {
    return fail(failure("not-saved", "Lumex could not write to its data folder, so the connection was not saved."));
  }
  decrypted = { enc: tokenEnc, token: parsed.token };
  return { ok: true, status: getSyncConnectionStatus(secrets) };
}

/** Removes only the connection saved in the app. A file or environment variable can still supply one. */
export function removeSyncConnection(): SyncConnectionResult {
  try {
    fs.rmSync(connectionFile(), { force: true });
  } catch {
    return { ...failure("not-saved", "Lumex could not remove the saved connection from its data folder."), status: getSyncConnectionStatus() };
  }
  decrypted = undefined;
  return { ok: true, status: getSyncConnectionStatus() };
}
