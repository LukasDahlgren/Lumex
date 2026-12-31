/** Picking the encrypted rclone remote that holds the library. Reads rclone's list of remotes, never its settings. */
import path from "node:path";
import type { CloudRemoteFailure, CloudRemoteList, CloudRemoteResult, CloudRemoteStatus } from "../shared/types";
import { CLOUD_REMOTE_FILE, isUsableRemoteName, readCloudRemoteSettings } from "./cloud-remote-name";
import { getDataDir, getNextRemoteName, REMOTE_NAME, REMOTE_SOURCE } from "./config";
import { readJsonFile, writeJsonAtomicOrThrow } from "./json-file";
import { checkRemote, type SetupDeps } from "./setup-wizard";
import { resolveSyncConnection } from "./sync-connection";

/**
 * The remote that the library files with the original names belong to. It differs from the current one
 * after LUMEX_REMOTE is removed, so that picking the same remote in the app finds its library again.
 */
function originalRemote(): string {
  const { remote } = readJsonFile<{ remote?: unknown }>(path.join(getDataDir(), "library-cache.json")) ?? {};
  return (typeof remote === "string" && remote.replace(/:+$/, "")) || REMOTE_NAME;
}

export function getCloudRemoteStatus(): CloudRemoteStatus {
  const next = getNextRemoteName();
  return { current: REMOTE_NAME, next, source: REMOTE_SOURCE, restartRequired: next !== REMOTE_NAME };
}

export async function listCloudRemotes(deps?: Partial<SetupDeps>): Promise<CloudRemoteList> {
  const { remotes, error, errorKind } = await checkRemote(deps);
  const crypt = remotes.filter(({ type }) => type === "crypt").map(({ name }) => name.replace(/:$/, ""));
  return {
    ok: !error,
    remotes: crypt.filter(isUsableRemoteName),
    unsupported: crypt.filter((name) => !isUsableRemoteName(name)),
    status: getCloudRemoteStatus(),
    ...(error ? { error } : {}),
    ...(errorKind ? { errorKind } : {}),
  };
}

/**
 * Saves the remote for the next start. Changing it live could send running transfers, unfinished
 * replacements or an open player to the wrong storage.
 */
export async function chooseCloudRemote(value: unknown, deps?: Partial<SetupDeps>): Promise<CloudRemoteResult> {
  const fail = (reason: CloudRemoteFailure, error: string): CloudRemoteResult => ({ ok: false, reason, error, status: getCloudRemoteStatus() });
  if (REMOTE_SOURCE === "environment") return fail("environment", "The LUMEX_REMOTE environment variable sets the cloud storage on this computer. Remove it to choose here.");
  if (!isUsableRemoteName(value)) {
    return fail("invalid", "Lumex cannot use this name. Use at least two letters, numbers, spaces, dots, dashes or underscores.");
  }
  const list = await listCloudRemotes(deps);
  if (!list.ok) return fail("rclone", list.error || "rclone could not list your cloud storage.");
  if (!list.remotes.includes(value)) return fail("not-found", `rclone has no encrypted (crypt) remote named ${value}.`);
  const saved = readCloudRemoteSettings(getDataDir());
  const base = saved?.base ?? originalRemote();
  const sameLibrary = value === REMOTE_NAME || (!saved && value === base);
  // The sync server holds one library. Refreshing another storage would remove the old movies from it on every device.
  if (!sameLibrary && resolveSyncConnection().source) {
    return fail("sync-connected", "Cross-device sync is set up for the current library. Remove its connection before choosing other cloud storage.");
  }
  if (saved || value !== REMOTE_NAME) {
    try {
      writeJsonAtomicOrThrow(path.join(getDataDir(), CLOUD_REMOTE_FILE), { version: 1, name: value, base }, { mode: 0o600 });
    } catch {
      return fail("not-saved", "Lumex could not write to its data folder, so the choice was not saved.");
    }
  }
  return { ok: true, status: getCloudRemoteStatus() };
}
