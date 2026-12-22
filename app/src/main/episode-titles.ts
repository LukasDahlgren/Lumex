// Episode titles learned from TMDB, kept on disk so files named only "S01E06" show their real title everywhere.
import fs from "node:fs";
import path from "node:path";
import type { ShowEpisodeGuide } from "../shared/types";
import type { EpisodeInfo } from "../shared/episodes";
import { getEpisodeTitlesPath } from "./config";

const MAX_SHOWS = 200;
/** "Episode 6" or "Ep. 6" carries nothing the episode number does not. */
const PLACEHOLDER_RE = /^(?:episode|ep|avsnitt|folge|part)\.?\s*\d+$/i;

export function isPlaceholderTitle(title: string | undefined): boolean {
  return !title?.trim() || PLACEHOLDER_RE.test(title.trim());
}

let loadedFrom = "";
/** Show key → { "season:episode": title }. */
let shows = new Map<string, Record<string, string>>();

function load(): Map<string, Record<string, string>> {
  const file = getEpisodeTitlesPath();
  if (loadedFrom === file) return shows;
  loadedFrom = file;
  shows = new Map();
  try {
    for (const [key, titles] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>)) {
      if (titles && typeof titles === "object") shows.set(key, titles as Record<string, string>);
    }
  } catch { /* A missing or damaged file only means the titles are learned again. */ }
  return shows;
}

export function rememberEpisodeTitles(showKey: string, guide: ShowEpisodeGuide): void {
  const titles: Record<string, string> = {};
  for (const entry of guide.episodes) {
    if (!isPlaceholderTitle(entry.title)) titles[`${entry.season}:${entry.episode}`] = entry.title;
  }
  const map = load();
  if (JSON.stringify(map.get(showKey)) === JSON.stringify(titles)) return;
  map.delete(showKey);
  map.set(showKey, titles);
  while (map.size > MAX_SHOWS) map.delete(map.keys().next().value as string);
  const file = getEpisodeTitlesPath();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* The in-memory copy still serves this session. */ }
  finally { try { fs.unlinkSync(tmp); } catch { /* Already renamed. */ } }
}

/** Fills in a missing or placeholder title. A real title from the file name or the user always wins. */
export function withKnownTitle(info: EpisodeInfo): EpisodeInfo {
  if (info.airDate || info.episodeEnd || !isPlaceholderTitle(info.episodeTitle)) return info;
  const map = load();
  let titles = map.get(info.showKey);
  if (!titles && !info.showYear) {
    // Like the show grouping: a name without a year belongs to the one show with that name and a year.
    const keys = [...map.keys()].filter((key) => key.startsWith(`${info.showKey}|`));
    if (keys.length === 1) titles = map.get(keys[0]);
  }
  const title = titles?.[`${info.season}:${info.episode}`];
  return typeof title === "string" && title ? { ...info, episodeTitle: title } : info;
}
