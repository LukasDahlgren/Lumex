/**
 * TV episode detection and the media-kind override shared by the main process,
 * cloud sync and tests. Pure functions only: no Node or Electron imports.
 *
 * Detection is deliberately conservative. A file is an episode only when its name or
 * folders carry an unambiguous episode marker; anything else stays a movie, and the
 * user can still mark it by hand (a manual classification always wins).
 */

export interface EpisodeInfo {
  /** Display name of the show. */
  show: string;
  /** Stable grouping key for the show (lowercase, punctuation-free, year kept apart). */
  showKey: string;
  /** Year in the show folder or name, such as "2005" for "Doctor Who (2005)". "" when none. */
  showYear: string;
  /** 0 is specials. Date-based episodes use the air year. */
  season: number;
  episode: number;
  /** Last episode of a multi-episode file (S01E01-E03 → 3). */
  episodeEnd?: number;
  episodeTitle?: string;
  /** YYYY-MM-DD for date-based (daily show) episodes. */
  airDate?: string;
  source: "auto" | "manual";
}

/**
 * The persisted, synced override. A complete value, never merged with detection:
 * `{ kind: "movie" }` suppresses a false positive, an episode value replaces detection.
 */
export type MediaClassification =
  | { kind: "movie" }
  | {
      kind: "episode";
      show: string;
      season: number;
      episode: number;
      episodeEnd?: number;
      episodeTitle?: string;
      showYear?: string;
    };

const MAX_SEASON = 3000; // date-based seasons are years
const MAX_EPISODE = 9999;
const MAX_TEXT = 200;

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|mpg|mpeg|flv|ogv|3gp)$/i;
/** Release tags that end a show or episode title. Mirrors parseTitle's list in media.ts. */
const TAG_RE =
  /(?:^|\s)(?:2160p|1080[pi]|720p|576p|480p|4K|UHD|HDR10\+?|HDR|DV|DoVi|Dolby|BluRay|Blu-Ray|BDRip|BRRip|WEB-?DL|WEBRip|WEB|HDTV|PDTV|DVDRip|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|INTERNAL|10bit|8bit|HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|DD5|FLAC|AAC\d?|EAC3|AC3|AMZN|NF|DSNP|HMAX|ATVP|HULU|MAX|Multi|ESub|MSubs|\[)/i;

function toInt(value: string | undefined): number {
  return value === undefined ? NaN : Number.parseInt(value, 10);
}

/** Dots and underscores separate words in release names; collapse them to spaces. */
function spaced(text: string): string {
  return text.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
}

function cutAtTags(text: string): string {
  const m = TAG_RE.exec(text);
  return m && m.index >= 0 ? text.slice(0, m.index) : text;
}

const TRIM_EDGES_RE = /^[\s\-–—:_.,~|]+|[\s\-–—:_.,~|(\[{]+$/g;

function tidy(text: string): string {
  return text.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").replace(TRIM_EDGES_RE, "").trim();
}

/** Splits "Doctor Who (2005)" or "Doctor.Who.2005" into name and year. */
export function splitShowYear(raw: string): { name: string; year: string } {
  const text = tidy(cutAtTags(spaced(raw)));
  const paren = /^(.*?)[\s(]*\(\s*((?:19|20)\d{2})\s*\)\s*$/.exec(text);
  if (paren && paren[1].trim()) return { name: tidy(paren[1]), year: paren[2] };
  const bare = /^(.*\S)\s+((?:19|20)\d{2})$/.exec(text);
  if (bare && bare[1].trim()) return { name: tidy(bare[1]), year: bare[2] };
  return { name: text, year: "" };
}

export function makeShowKey(show: string, year = ""): string {
  const name = (show || "").toLowerCase().replace(/&/g, " and ").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim()
    .replace(/^the /, "");
  return year ? `${name}|${year}` : name;
}

function finish(
  showRaw: string,
  season: number,
  episode: number,
  extras: { episodeEnd?: number; episodeTitle?: string; airDate?: string } = {},
): EpisodeInfo | null {
  const { name, year } = splitShowYear(showRaw);
  if (!name || !/[\p{L}\p{N}]/u.test(name)) return null;
  if (!Number.isInteger(season) || season < 0 || season > MAX_SEASON) return null;
  if (!Number.isInteger(episode) || episode < 0 || episode > MAX_EPISODE) return null;
  const info: EpisodeInfo = { show: name, showKey: makeShowKey(name, year), showYear: year, season, episode, source: "auto" };
  if (extras.episodeEnd !== undefined && Number.isInteger(extras.episodeEnd) && extras.episodeEnd > episode && extras.episodeEnd <= MAX_EPISODE) {
    info.episodeEnd = extras.episodeEnd;
  }
  const title = extras.episodeTitle ? tidy(cutAtTags(spaced(extras.episodeTitle))) : "";
  if (title && /[\p{L}]/u.test(title) && title.length <= MAX_TEXT) info.episodeTitle = title;
  if (extras.airDate) info.airDate = extras.airDate;
  return info;
}

/** "Season 1", "Season 01", "S01", "Series 2", "Staffel 3", "Saison 4", or "Specials". */
export function parseSeasonFolder(name: string): number | null {
  const text = spaced(name).trim();
  if (/^(?:specials?|extras? season|season 0+)$/i.test(text)) return 0;
  const m = /^(?:season|series|staffel|saison|temporada|säsong)\s*(\d{1,4})$/i.exec(text) || /^s(\d{1,2})$/i.exec(text);
  return m ? toInt(m[1]) : null;
}

/**
 * The text before an episode marker is the show title only when it reads like one.
 * Leaves "Show Name" from "Show.Name.S01E02" and "" from "S01E02".
 */
function leadingShow(text: string): string {
  return tidy(text);
}

interface Marker {
  index: number;
  length: number;
  season: number;
  episode: number;
  episodeEnd?: number;
  strong: boolean; // SxxEyy-style markers stand on their own; NxNN needs a title or folder context.
}

// S01E02, s1e2, S01 E02, S01.E02, S01E01E02, S01E01-E02, S01E01-02
const SXE_RE = /(?:^|[^\p{L}\p{N}])s(\d{1,2})[\s.]?e(\d{1,4})(?:(?:-?e|-)(\d{1,4}))*(?![\p{L}\p{N}])/giu;
// "Season 1 Episode 2", "Season 01 Ep 2"
const WORDY_RE = /(?:^|[^\p{L}\p{N}])season[\s.]*(\d{1,2})[\s.,-]*(?:episode|ep)[\s.]*(\d{1,4})(?:[\s.]*-[\s.]*(\d{1,4}))?(?![\p{L}\p{N}])/giu;
// 1x02, 01x02, 1x02-03. Season is at most two digits so 1920x1080 never matches.
const NXN_RE = /(?:^|[^\p{L}\p{N}])(\d{1,2})x(\d{2,3})(?:-(?:\d{1,2}x)?(\d{2,3}))?(?![\p{L}\p{N}])/giu;

function lastEpisode(match: RegExpExecArray, startGroup: number): number | undefined {
  // SXE_RE's repeated group only keeps its last capture, which is the range end.
  const value = toInt(match[startGroup]);
  return Number.isFinite(value) ? value : undefined;
}

function findMarker(text: string): Marker | null {
  const markers: Marker[] = [];
  for (const re of [SXE_RE, WORDY_RE]) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) {
      const lead = m[0].length - m[0].replace(/^[^\p{L}\p{N}]/u, "").length;
      markers.push({ index: m.index + lead, length: m[0].length - lead, season: toInt(m[1]), episode: toInt(m[2]),
        episodeEnd: lastEpisode(m, 3), strong: true });
    }
  }
  NXN_RE.lastIndex = 0;
  const n = NXN_RE.exec(text);
  if (n) {
    const lead = n[0].length - n[0].replace(/^[^\p{L}\p{N}]/u, "").length;
    markers.push({ index: n.index + lead, length: n[0].length - lead, season: toInt(n[1]), episode: toInt(n[2]),
      episodeEnd: lastEpisode(n, 3), strong: false });
  }
  if (!markers.length) return null;
  markers.sort((a, b) => Number(b.strong) - Number(a.strong) || a.index - b.index);
  return markers[0];
}

/** YYYY.MM.DD / YYYY-MM-DD / YYYY MM DD with a valid calendar date. */
const DATE_RE = /(?:^|[^\p{N}])((?:19|20)\d{2})[.\- ](\d{2})[.\- ](\d{2})(?![\p{N}])/u;

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= days;
}

/** Folder names that never name a show (roots, drive letters, generic library folders). */
function isGenericFolder(name: string): boolean {
  return !name || /^[a-z]:$/i.test(name) || /^@local$/i.test(name) || /^[0-9a-f]{12,}$/i.test(name)
    || /^(?:tv|tv shows?|shows?|series|television|movies?|films?|videos?|media|downloads?|library|complete|season packs?)$/i.test(spaced(name));
}

function cleanSegments(relPath: string): string[] {
  return String(relPath || "").split(/[\\/]+/).map((part) => part.trim()).filter(Boolean);
}

/**
 * Detects a TV episode from a path (cloud-relative or an absolute local path, `/` or `\` separators).
 * Returns null for anything that is not clearly an episode.
 */
export function detectEpisode(filePath: string): EpisodeInfo | null {
  const segments = cleanSegments(filePath);
  if (!segments.length) return null;
  const fileName = segments[segments.length - 1];
  if (/(?:^|[\s._-])sample(?:[\s._-]|$)/i.test(fileName.replace(VIDEO_EXT_RE, ""))) return null;
  // Release-group tags such as "[HorribleSubs]" are never part of a title.
  const stem = spaced(fileName.replace(VIDEO_EXT_RE, "").replace(/\[[^\]]*\]|\{[^}]*\}/g, " "));
  const folders = segments.slice(0, -1);
  const parent = folders[folders.length - 1] || "";
  const parentSeason = parent ? parseSeasonFolder(parent) : null;
  // The show folder sits above a season folder, otherwise it is the parent itself.
  const showFolder = parentSeason !== null ? folders[folders.length - 2] || "" : parent;
  const folderShow = isGenericFolder(showFolder) || parseSeasonFolder(showFolder) !== null ? "" : showFolder;

  const marker = findMarker(stem);
  if (marker) {
    const before = leadingShow(stem.slice(0, marker.index));
    const after = stem.slice(marker.index + marker.length);
    if (!marker.strong) {
      // A bare NxNN without a title in front and without a show or season folder is too weak,
      // and one inside the release tags ("AAC2.0x264") is a codec, not an episode.
      if (!before && parentSeason === null && !folderShow) return null;
      if (TAG_RE.test(stem.slice(0, marker.index)) || marker.episode === 264 || marker.episode === 265) return null;
    }
    if (!marker.strong && /^\d/.test(stem) && !before) {
      // "10x10 (2018)" style titles: a leading NxN followed only by a year is a movie name.
      if (/^\s*[([]?\s*(?:19|20)\d{2}\s*[)\]]?\s*$/.test(cutAtTags(after))) return null;
    }
    // "Doctor Who (2005)/Season 1/Doctor Who - 1x02.mkv": the folder adds the year the name leaves out.
    const sameAsFolder = before && folderShow && !splitShowYear(before).year
      && makeShowKey(splitShowYear(before).name) === makeShowKey(splitShowYear(folderShow).name);
    const show = sameAsFolder ? folderShow : before || folderShow;
    if (!show) return null;
    return finish(show, marker.season, marker.episode, { episodeEnd: marker.episodeEnd, episodeTitle: after });
  }

  // Daily shows: "Show Name 2024.03.15 Guest Name". A full, valid date with a title in front.
  const date = DATE_RE.exec(stem);
  if (date) {
    const y = toInt(date[1]);
    const mo = toInt(date[2]);
    const d = toInt(date[3]);
    const lead = date[0].length - date[0].replace(/^[^\p{N}]/u, "").length;
    const before = tidy(stem.slice(0, date.index + lead));
    if (validDate(y, mo, d) && (before || folderShow)) {
      const airDate = `${date[1]}-${date[2]}-${date[3]}`;
      return finish(before || folderShow, y, mo * 100 + d, { episodeTitle: stem.slice(date.index + date[0].length), airDate });
    }
  }

  // Folder context: "Show/Season 1/Episode 2.mkv", "Show/Season 01/02 - Title.mkv", "Show/Specials/E01.mkv".
  if (parentSeason !== null && folderShow) {
    const episodeWord = /^(?:.*?[^\p{L}\p{N}])?(?:episode|ep|e)[\s.]*(\d{1,4})(?:[\s.]*-[\s.]*(?:e|ep)?(\d{1,4}))?(?![\p{L}\p{N}])(.*)$/iu.exec(stem);
    if (episodeWord) {
      return finish(folderShow, parentSeason, toInt(episodeWord[1]), { episodeEnd: toInt(episodeWord[2]) || undefined, episodeTitle: episodeWord[3] });
    }
    const leadingNumber = /^(\d{1,3})(?:[\s.]*-[\s.]*(\d{1,3}))?(?:\s+[-–—.]?\s*(.*))?$/.exec(stem);
    if (leadingNumber && !/^(?:19|20)\d{2}$/.test(leadingNumber[1])) {
      return finish(folderShow, parentSeason, toInt(leadingNumber[1]), { episodeEnd: toInt(leadingNumber[2]) || undefined, episodeTitle: leadingNumber[3] });
    }
  }
  return null;
}

function cleanText(value: unknown, max = MAX_TEXT): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function cleanInt(value: unknown, min: number, max: number): number | null {
  const n = typeof value === "string" && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * Validates an untrusted classification (IPC, sync snapshots, persisted JSON).
 * Returns null for anything invalid so callers can drop it rather than throw.
 */
export function sanitizeMediaClassification(raw: unknown): MediaClassification | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (item.kind === "movie") return { kind: "movie" };
  if (item.kind !== "episode") return null;
  const show = cleanText(item.show);
  const season = cleanInt(item.season, 0, MAX_SEASON);
  const episode = cleanInt(item.episode, 0, MAX_EPISODE);
  if (!show || season === null || episode === null) return null;
  const out: MediaClassification = { kind: "episode", show, season, episode };
  const end = cleanInt(item.episodeEnd, 0, MAX_EPISODE);
  if (end !== null && end > episode) out.episodeEnd = end;
  const title = cleanText(item.episodeTitle);
  if (title) out.episodeTitle = title;
  const year = cleanText(item.showYear, 4);
  if (/^(?:19|20)\d{2}$/.test(year)) out.showYear = year;
  return out;
}

export function sameMediaClassification(a: MediaClassification | null | undefined, b: MediaClassification | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Manual classification wins over detection; `{kind:"movie"}` turns detection off for the file. */
export function resolveEpisode(filePath: string, override: MediaClassification | null | undefined): EpisodeInfo | null {
  const manual = sanitizeMediaClassification(override);
  if (manual?.kind === "movie") return null;
  if (manual?.kind === "episode") {
    const split = manual.showYear ? { name: manual.show, year: manual.showYear } : { name: manual.show, year: "" };
    const info: EpisodeInfo = {
      show: split.name, showKey: makeShowKey(split.name, split.year), showYear: split.year,
      season: manual.season, episode: manual.episode, source: "manual",
    };
    if (manual.episodeEnd) info.episodeEnd = manual.episodeEnd;
    if (manual.episodeTitle) info.episodeTitle = manual.episodeTitle;
    return info;
  }
  return detectEpisode(filePath);
}

/** "S01E02", "S01E02–E03", or "2024-03-15" for daily shows. */
export function formatEpisodeCode(info: Pick<EpisodeInfo, "season" | "episode" | "episodeEnd" | "airDate">): string {
  if (info.airDate) return info.airDate;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `S${pad(info.season)}E${pad(info.episode)}${info.episodeEnd ? `–E${pad(info.episodeEnd)}` : ""}`;
}
