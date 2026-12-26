// The quality this computer starts remote host movies in. The player's own menu does not change it.
import path from "node:path";
import { getDataDir } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { isValidRemoteStreamQuality } from "./remote-host";

const qualityFile = (): string => path.join(getDataDir(), "stream-quality.json");

export function getStreamQuality(): string {
  const saved = readJsonFile<{ quality?: unknown }>(qualityFile())?.quality;
  return isValidRemoteStreamQuality(saved) ? saved : "original";
}

export function setStreamQuality(quality: string): void {
  if (!isValidRemoteStreamQuality(quality)) throw new Error("Invalid stream quality");
  writeJsonAtomic(qualityFile(), { quality });
}
