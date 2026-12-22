// Turns release file names into display titles, years and episode info.
import { formatEpisodeCode, resolveEpisode, type EpisodeInfo } from "../shared/episodes";
import { withKnownTitle } from "./episode-titles";
import { getLocalLibraryEntry, getOverride } from "./store";

const TAG_CUT_RE =
  /(?:^|\s)(?:2160p|1080p|720p|480p|4K|UHD|HDR10\+?P?|HDR|DV|Dolby|BluRay|Blu-Ray|BDRip|BRRip|WEB-DL|WEBRip|HDTV|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|10bit|8bit|HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|FLAC|AAC|EAC3|AC3|7\.1|5\.1|2\.0|7 1|5 1|2 0|Multi|FRENCH|GERMAN|SPANISH|HINDI|ESub|MSubs|\[)/i;

const VIDEO_EXT_STRIP_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i;

export interface ParsedTitle {
  title: string;
  year: string;
}

export function parseTitle(filename: string): ParsedTitle {
  let s = (filename || "").replace(VIDEO_EXT_STRIP_RE, "");
  s = s.replace(/[._]/g, " ").replace(/\s+/g, " ").trim();

  let year = "";
  let cutIdx = s.length;

  const parenMatch = /\(\s*((?:19|20)\d{2})\s*\)/.exec(s);
  if (parenMatch && parenMatch.index > 0) {
    year = parenMatch[1];
    cutIdx = Math.min(cutIdx, parenMatch.index);
  } else {
    const yearRe = /\b((?:19\d{2}|20[0-3]\d))\b/g;
    let m: RegExpExecArray | null;
    while ((m = yearRe.exec(s)) !== null) {
      if (m.index > 0) {
        year = m[1];
        cutIdx = Math.min(cutIdx, m.index);
        break;
      }
    }
  }

  const tagMatch = TAG_CUT_RE.exec(s);
  if (tagMatch && tagMatch.index > 0) {
    cutIdx = Math.min(cutIdx, tagMatch.index);
  }

  let title = s.slice(0, cutIdx).replace(/[\s\-–—._(\[{~]+$/, "").trim();
  if (!title) {
    title = s;
  }
  return { title, year };
}

export function normTitle(text: string): string {
  return (text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function makePosterKey(title: string, year = ""): string {
  return `${normTitle(title)}|${(year || "").trim()}`;
}

export interface ResolvedDisplay {
  title: string;
  year: string;
  poster: string;
}

/**
 * The file's episode identity: the manual classification when set, else detection.
 * Local files are detected from their real path so their folders count; separators may be / or \\.
 */
export function episodeForPath(relPath: string, localPath?: string): EpisodeInfo | null {
  const clean = (relPath || "").replace(/^\/+/, "");
  const source = localPath || (clean.startsWith("@local/") ? getLocalLibraryEntry(clean)?.localPath : "") || clean;
  const info = resolveEpisode(source, getOverride(clean)?.media);
  return info && withKnownTitle(info);
}

/** "Show – S01E02 – Episode Title", used for player windows, history and TV sharing. */
export function episodeDisplayTitle(info: EpisodeInfo): string {
  return [info.show, formatEpisodeCode(info), info.episodeTitle].filter(Boolean).join(" – ");
}

export function resolveDisplay(relPath: string, name: string): ResolvedDisplay {
  const episode = episodeForPath(relPath);
  if (episode) {
    const ov = getOverride(relPath);
    const custom = typeof ov?.title === "string" ? ov.title.trim() : "";
    const poster = typeof ov?.poster === "string" ? ov.poster.trim() : "";
    // Episodes carry no movie year: a year here would send movie lookups after the show name.
    return { title: custom || episodeDisplayTitle(episode), year: "", poster };
  }
  const auto = parseTitle(name);
  const ov = getOverride(relPath);
  if (!ov) {
    return { title: auto.title, year: auto.year, poster: "" };
  }
  const title = typeof ov.title === "string" ? ov.title.trim() : "";
  const year = typeof ov.year === "string" ? ov.year.trim() : auto.year;
  const poster = typeof ov.poster === "string" ? ov.poster.trim() : "";
  return {
    title: title || auto.title,
    year,
    poster,
  };
}
