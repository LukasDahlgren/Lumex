/**
 * The TMDB key saved in the app, encrypted by the operating system. TMDB_API_KEY still wins.
 * The key itself never leaves the main process, except to the job worker, and is never logged.
 */
import fs from "node:fs";
import path from "node:path";
import type { TmdbKeyFailure, TmdbKeyResult, TmdbKeyStatus } from "../shared/types";
import { getDataDir, getTmdbApiKey, isTmdbKeyFromEnvironment, setSavedTmdbKey } from "./config";
import { retryFranchiseChecks } from "./franchise-detector";
import { pushTmdbKeyToWorker } from "./jobs";
import { readJsonFile, writeJsonAtomicOrThrow } from "./json-file";
import { retryPosterMisses } from "./media";
import { clearTmdbLookups } from "./media-descriptions";
import { defaultSecretStore, ENCRYPTION_UNAVAILABLE, type SecretStore } from "./secret-store";
import { tmdbRequest } from "./tmdb-client";

const CHECK_TIMEOUT_MS = 10_000;
const keyFile = () => path.join(getDataDir(), "tmdb-key.json");

let unreadable = false;

function readSaved(): { keyEnc: string; savedAt: number } | null {
  const raw = readJsonFile<{ keyEnc?: unknown; savedAt?: unknown }>(keyFile());
  if (!raw || typeof raw.keyEnc !== "string" || !raw.keyEnc) return null;
  return { keyEnc: raw.keyEnc, savedAt: typeof raw.savedAt === "number" ? raw.savedAt : 0 };
}

/** Call once at startup, after `app.whenReady()` and before anything looks up movies. */
export function loadSavedTmdbKey(secrets: SecretStore = defaultSecretStore()): void {
  setSavedTmdbKey("");
  unreadable = false;
  const saved = readSaved();
  if (!saved) return;
  retryPosterMisses(saved.savedAt);
  // Reading protected storage can ask for permission, so leave it alone when the environment wins.
  if (isTmdbKeyFromEnvironment()) return;
  try {
    setSavedTmdbKey(secrets.decrypt(saved.keyEnc));
  } catch {
    unreadable = true;
  }
}

export function getTmdbKeyStatus(): TmdbKeyStatus {
  const configured = Boolean(getTmdbApiKey());
  return {
    configured,
    source: !configured ? null : isTmdbKeyFromEnvironment() ? "environment" : "saved",
    saved: Boolean(readSaved()),
    unreadable,
  };
}

/** Asks TMDB whether it accepts a key. Undefined means yes. */
async function checkKey(key: string, request: typeof fetch): Promise<{ reason: TmdbKeyFailure; error: string } | undefined> {
  const { url, headers } = tmdbRequest(key, "configuration");
  // Errors stay generic: a v3 key is part of the URL.
  const unreachable = { reason: "unreachable" as const, error: "Lumex could not reach TMDB to check the key. Check your internet connection and try again." };
  try {
    const response = await request(url, {
      headers: { Accept: "application/json", ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (response.status === 401) {
      await response.body?.cancel();
      return { reason: "wrong-key", error: "TMDB does not accept this key. Copy the API key or the API read access token again." };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { reason: "unreachable", error: `TMDB could not check the key right now (HTTP ${response.status}). Try again later.` };
    }
    // A Wi-Fi sign-in page also answers with 200.
    const body = await response.json() as { images?: unknown } | null;
    return body && typeof body.images === "object" && body.images ? undefined : unreachable;
  } catch {
    return unreachable;
  }
}

/** Puts a changed key to use everywhere without a restart. */
function applyKey(key: string, savedAt: number): void {
  setSavedTmdbKey(key);
  unreadable = false;
  clearTmdbLookups();
  retryPosterMisses(savedAt);
  pushTmdbKeyToWorker();
  if (key) retryFranchiseChecks();
}

export async function saveTmdbKey(
  value: unknown,
  { secrets = defaultSecretStore(), request = fetch }: { secrets?: SecretStore; request?: typeof fetch } = {},
): Promise<TmdbKeyResult> {
  const fail = (reason: TmdbKeyFailure, error: string): TmdbKeyResult => ({ ok: false, reason, error, status: getTmdbKeyStatus() });
  if (isTmdbKeyFromEnvironment()) return fail("environment", "The TMDB_API_KEY environment variable sets the key on this computer. Remove it to use a key saved in Lumex.");
  const key = typeof value === "string" ? value.trim() : "";
  if (!/^[\w.-]{16,2048}$/.test(key)) return fail("invalid", "Enter a TMDB API key or API read access token.");
  if (!secrets.isAvailable()) return fail("encryption-unavailable", ENCRYPTION_UNAVAILABLE);
  const problem = await checkKey(key, request);
  if (problem) return fail(problem.reason, problem.error);
  let keyEnc: string;
  try {
    keyEnc = secrets.encrypt(key);
  } catch {
    return fail("encryption-unavailable", ENCRYPTION_UNAVAILABLE);
  }
  const savedAt = Math.floor(Date.now() / 1000);
  try {
    writeJsonAtomicOrThrow(keyFile(), { version: 1, keyEnc, savedAt }, { mode: 0o600 });
  } catch {
    return fail("not-saved", "Lumex could not write to its data folder, so the key was not saved.");
  }
  applyKey(key, savedAt);
  return { ok: true, status: getTmdbKeyStatus() };
}

export function removeTmdbKey(): TmdbKeyResult {
  try {
    fs.rmSync(keyFile(), { force: true });
  } catch {
    return { ok: false, reason: "not-saved", error: "Lumex could not remove the saved key from its data folder.", status: getTmdbKeyStatus() };
  }
  applyKey("", 0);
  return { ok: true, status: getTmdbKeyStatus() };
}
