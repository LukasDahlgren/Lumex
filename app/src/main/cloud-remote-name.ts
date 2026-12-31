// Which rclone remote this run uses. No imports from config.ts, which reads this while it loads.
import { createHash } from "node:crypto";
import * as path from "node:path";
import { readJsonFile } from "./json-file";

const DEFAULT_REMOTE = "movies-crypt";
export const CLOUD_REMOTE_FILE = "cloud-remote.json";

export interface CloudRemoteSettings {
  /** The remote the user picked. */
  name: string;
  /** The remote in use before the first pick. Its library keeps the original file names. */
  base: string;
}

/**
 * The name reaches rclone arguments, where a comma, colon or quote changes the remote's settings and a
 * leading dash is an option. Windows reads a single letter as a drive.
 */
export function isUsableRemoteName(name: unknown): name is string {
  return typeof name === "string" && name.length >= 2 && name.length <= 128 && /^\w[\w .-]*[\w.-]$/.test(name);
}

export function readCloudRemoteSettings(dataDir: string): CloudRemoteSettings | null {
  const raw = readJsonFile<Partial<CloudRemoteSettings>>(path.join(dataDir, CLOUD_REMOTE_FILE));
  if (!raw || !isUsableRemoteName(raw.name) || typeof raw.base !== "string" || !raw.base) return null;
  return { name: raw.name, base: raw.base };
}

let suffix = "";

export function resolveCloudRemote(
  environment: string | undefined,
  dataDir: string | null,
): { name: string; source: "environment" | "saved" | "default" } {
  const saved = dataDir ? readCloudRemoteSettings(dataDir) : null;
  const name = (environment || saved?.name || DEFAULT_REMOTE).replace(/:+$/, "");
  suffix = saved && saved.base !== name ? `.${createHash("sha256").update(name).digest("hex").slice(0, 12)}` : "";
  return { name, source: environment ? "environment" : saved ? "saved" : "default" };
}

/** True when this remote's library has its own files, because another remote was used here first. */
export function usesOwnRemoteData(): boolean {
  return suffix !== "";
}

/**
 * The file name for data that belongs to one remote's library. Each remote has its own files, so
 * switching never overwrites, prunes or replays another remote's data, and switching back finds it.
 */
export function remoteDataName(fileName: string): string {
  if (!suffix) return fileName;
  const ext = fileName.endsWith(".json") ? ".json" : "";
  return `${fileName.slice(0, fileName.length - ext.length)}${suffix}${ext}`;
}
