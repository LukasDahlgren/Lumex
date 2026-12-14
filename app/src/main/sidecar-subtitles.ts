/**
 * Sidecar subtitle files next to a movie in the same cloud folder, matched from the library
 * snapshot so the play path needs no extra cloud listing.
 */
export const SIDECAR_SUBTITLE_EXTS: ReadonlySet<string> = new Set([".srt", ".ass", ".ssa", ".vtt"]);
/** Subtitle files are text; anything larger is not a subtitle worth holding in memory. */
export const MAX_SIDECAR_SUBTITLE_BYTES = 8 * 1024 * 1024;
export const MAX_SIDECAR_SUBTITLES = 16;

export interface SidecarSubtitle {
  relPath: string;
  /** The file's basename; mpv shows it as the track's filename. */
  name: string;
  /** Shown in the track menus. */
  title: string;
  /** ISO 639-1/2 code taken from the filename, when it has one. */
  lang?: string;
  forced: boolean;
  hearingImpaired: boolean;
}

interface LibraryFileLike {
  Path: string;
  Name?: string;
  Size?: number;
}

// Common language names used in subtitle filenames, mapped to the codes mpv's language
// preferences understand. Two- and three-letter codes are taken as they are.
const LANGUAGE_NAMES: Record<string, string> = {
  english: "en", french: "fr", german: "de", spanish: "es", italian: "it", portuguese: "pt",
  dutch: "nl", swedish: "sv", norwegian: "no", danish: "da", finnish: "fi", polish: "pl",
  russian: "ru", japanese: "ja", chinese: "zh", korean: "ko", arabic: "ar", turkish: "tr",
  greek: "el", hebrew: "he", hindi: "hi", czech: "cs", hungarian: "hu", romanian: "ro",
  ukrainian: "uk", thai: "th", vietnamese: "vi", indonesian: "id", brazilian: "pt",
};
const FORCED_TOKENS = new Set(["forced", "foreign"]);
const HEARING_IMPAIRED_TOKENS = new Set(["sdh", "cc", "hi"]);
// Tokens that describe the file but carry neither language nor flags.
const IGNORED_TOKENS = new Set(["default", "full", "sub", "subs", "subtitle", "subtitles"]);

function splitPath(relPath: string): { dir: string; base: string } {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? { dir: "", base: relPath } : { dir: relPath.slice(0, slash), base: relPath.slice(slash + 1) };
}

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

/** Reads `Movie.en.forced.srt` style tags. Returns null when the tags are not subtitle tags. */
export function parseSidecarTags(tags: string[]): { lang?: string; forced: boolean; hearingImpaired: boolean; label?: string } | null {
  let lang: string | undefined;
  let forced = false;
  let hearingImpaired = false;
  const unknown: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase();
    if (!tag) continue;
    if (FORCED_TOKENS.has(tag)) { forced = true; continue; }
    // "hi" is Hindi when it is the only tag that could be a language.
    if (HEARING_IMPAIRED_TOKENS.has(tag) && (tag !== "hi" || lang)) { hearingImpaired = true; continue; }
    if (IGNORED_TOKENS.has(tag)) continue;
    if (!lang && LANGUAGE_NAMES[tag]) { lang = LANGUAGE_NAMES[tag]; continue; }
    if (!lang && /^[a-z]{2,3}$/.test(tag)) { lang = tag; continue; }
    // Region-tagged codes such as pt-BR or en_US.
    const regional = /^([a-z]{2,3})[-_][a-z0-9]{2,4}$/.exec(tag);
    if (!lang && regional) { lang = regional[1]; continue; }
    unknown.push(raw.trim());
  }
  if (unknown.length > 2) return null;
  return { lang, forced, hearingImpaired, ...(unknown.length ? { label: unknown.join(" ").slice(0, 60) } : {}) };
}

function trackTitle(tags: { lang?: string; forced: boolean; hearingImpaired: boolean; label?: string }): string {
  const parts = [tags.lang ? languageName(tags.lang) : "External"];
  if (tags.label) parts.push(tags.label);
  if (tags.forced) parts.push("Forced");
  if (tags.hearingImpaired) parts.push("SDH");
  return parts.join(" · ");
}

/**
 * Subtitle files in the movie's folder whose name starts with the movie's name, such as
 * Movie.srt, Movie.en.srt or Movie.eng.forced.srt. Matching ignores case.
 */
export function findSidecarSubtitles(videoRelPath: string, files: readonly LibraryFileLike[]): SidecarSubtitle[] {
  const video = splitPath(videoRelPath);
  const dot = video.base.lastIndexOf(".");
  const stem = (dot > 0 ? video.base.slice(0, dot) : video.base).toLowerCase();
  if (!stem) return [];
  const out: SidecarSubtitle[] = [];
  for (const file of files) {
    if (out.length >= MAX_SIDECAR_SUBTITLES) break;
    const { dir, base } = splitPath(file.Path);
    if (dir !== video.dir) continue;
    const ext = extension(base);
    if (!SIDECAR_SUBTITLE_EXTS.has(ext)) continue;
    if (typeof file.Size === "number" && file.Size > MAX_SIDECAR_SUBTITLE_BYTES) continue;
    const name = base.slice(0, base.length - ext.length);
    const lower = name.toLowerCase();
    // A dot boundary keeps "Movie Part1" from matching "Movie Part10.srt".
    if (lower !== stem && !lower.startsWith(stem + ".")) continue;
    const tags = parseSidecarTags(lower === stem ? [] : name.slice(stem.length + 1).split("."));
    if (!tags) continue;
    out.push({
      relPath: file.Path,
      name: base,
      title: trackTitle(tags),
      ...(tags.lang ? { lang: tags.lang } : {}),
      forced: tags.forced,
      hearingImpaired: tags.hearingImpaired,
    });
  }
  // Untagged files first, then by language, so the menu order is stable between plays.
  out.sort((a, b) => (a.lang ?? "").localeCompare(b.lang ?? "") || a.name.localeCompare(b.name));
  // Titles identify sidecar tracks in mpv's track list, so each must be unique.
  const seen = new Set<string>();
  for (const sub of out) {
    let title = seen.has(sub.title.toLowerCase()) ? `${sub.title} (${extension(sub.name).slice(1).toUpperCase()})` : sub.title;
    for (let n = 2; seen.has(title.toLowerCase()); n++) title = `${sub.title} (${n})`;
    sub.title = title;
    seen.add(title.toLowerCase());
  }
  return out;
}

/**
 * `.srt` sidecars of each movie, for TV Sharing: rclone lists a subtitle next to a movie only when
 * it is in `--files-from`, and TVs take SRT (CaptionInfo.sec and DIDL-Lite subtitle resources).
 */
export function sidecarSrtPaths(moviePaths: readonly string[], files: readonly LibraryFileLike[]): string[] {
  const byDir = new Map<string, LibraryFileLike[]>();
  for (const file of files) {
    if (typeof file?.Path !== "string" || !file.Path.toLowerCase().endsWith(".srt")) continue;
    const { dir } = splitPath(file.Path);
    let list = byDir.get(dir);
    if (!list) byDir.set(dir, list = []);
    list.push(file);
  }
  const out = new Set<string>();
  for (const movie of moviePaths) {
    const candidates = byDir.get(splitPath(movie).dir);
    if (!candidates) continue;
    for (const sub of findSidecarSubtitles(movie, candidates)) out.add(sub.relPath);
  }
  return [...out];
}
