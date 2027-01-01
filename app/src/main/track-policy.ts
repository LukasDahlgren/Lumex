/**
 * Which audio and subtitle tracks a movie keeps, what they are called and which ones play by default.
 * Pure functions over probed metadata: no file access, no network. Container titles are untrusted; they
 * only help classify a track and never reach FFmpeg. Titles written to a file are built from validated fields.
 */

import type { TrackLanguages } from "../shared/types";

/** What the policy reads from a track, whichever probe it came from (ffprobe or mpv's track list). */
export interface PolicyTrack {
  /** Any ISO 639-1/-2/-3 or BCP-47 tag. */
  language?: string;
  /** Untrusted container title. */
  title?: string;
  codec?: string;
  profile?: string;
  /** A channel count, or mpv's layout name such as "5.1(side)". */
  channels?: number | string;
  default?: boolean;
  forced?: boolean;
  commentary?: boolean;
  hearingImpaired?: boolean;
  visualImpaired?: boolean;
  /** Matroska's "original language" flag. */
  original?: boolean;
  dub?: boolean;
  /** Playing now; settles a tie so equal tracks do not cause a switch. */
  selected?: boolean;
}

export type RemuxTrack = PolicyTrack & { ordinal: number };

// ---------- languages ----------

// ISO 639-1 code, then its ISO 639-2/B code (what Matroska stores), then the /T code where it differs.
const ISO_639 = `aa:aar ab:abk ae:ave af:afr ak:aka am:amh an:arg ar:ara as:asm av:ava ay:aym az:aze ba:bak be:bel
bg:bul bi:bis bm:bam bn:ben bo:tib:bod br:bre bs:bos ca:cat ce:che ch:cha co:cos cr:cre cs:cze:ces cu:chu cv:chv
cy:wel:cym da:dan de:ger:deu dv:div dz:dzo ee:ewe el:gre:ell en:eng eo:epo es:spa et:est eu:baq:eus fa:per:fas
ff:ful fi:fin fj:fij fo:fao fr:fre:fra fy:fry ga:gle gd:gla gl:glg gn:grn gu:guj gv:glv ha:hau he:heb hi:hin
ho:hmo hr:hrv ht:hat hu:hun hy:arm:hye hz:her ia:ina id:ind ie:ile ig:ibo ii:iii ik:ipk io:ido is:ice:isl it:ita
iu:iku ja:jpn jv:jav ka:geo:kat kg:kon ki:kik kj:kua kk:kaz kl:kal km:khm kn:kan ko:kor kr:kau ks:kas ku:kur
kv:kom kw:cor ky:kir la:lat lb:ltz lg:lug li:lim ln:lin lo:lao lt:lit lu:lub lv:lav mg:mlg mh:mah mi:mao:mri
mk:mac:mkd ml:mal mn:mon mr:mar ms:may:msa mt:mlt my:bur:mya na:nau nb:nor nd:nde ne:nep ng:ndo nl:dut:nld nr:nbl
nv:nav ny:nya oc:oci oj:oji om:orm or:ori os:oss pa:pan pi:pli pl:pol ps:pus pt:por qu:que rm:roh rn:run
ro:rum:ron ru:rus rw:kin sa:san sc:srd sd:snd se:sme sg:sag si:sin sk:slo:slk sl:slv sm:smo sn:sna so:som sq:alb:sqi
sr:srp ss:ssw st:sot su:sun sv:swe sw:swa ta:tam te:tel tg:tgk th:tha ti:tir tk:tuk tl:tgl tn:tsn to:ton tr:tur
ts:tso tt:tat tw:twi ty:tah ug:uig uk:ukr ur:urd uz:uzb ve:ven vi:vie vo:vol wa:wln wo:wol xh:xho yi:yid yo:yor
za:zha zh:chi:zho zu:zul`;

const BIBLIOGRAPHIC = new Map<string, string>();
const CANONICAL = new Map<string, string>();
for (const entry of ISO_639.split(/\s+/)) {
  const [two, bibliographic, terminology] = entry.split(":");
  BIBLIOGRAPHIC.set(two, bibliographic);
  for (const code of [two, bibliographic, terminology]) if (code) CANONICAL.set(code, two);
}
for (const [code, canonical] of Object.entries({
  // Norwegian is tagged four ways for the same audience.
  no: "nb", nob: "nb", nn: "nb", nno: "nb",
  // Withdrawn codes that old files still carry.
  iw: "he", in: "id", ji: "yi", mo: "ro", mol: "ro", scr: "hr", scc: "sr", sh: "sr", fil: "tl",
  // Twi is a kind of Akan, and is shown under that name.
  tw: "ak", twi: "ak",
  // TMDB calls Cantonese "cn".
  cn: "yue", yue: "yue", cmn: "zh",
})) CANONICAL.set(code, canonical);

/** One canonical code for every language with an ISO 639-1 code. */
export const LANGUAGE_CODES: readonly string[] = [...new Set(CANONICAL.values())].filter((code) => code.length === 2);

const displayNames = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });

function knownName(code: string): string | undefined {
  try { return displayNames.of(code) || undefined; } catch { return undefined; }
}

/**
 * The canonical code of a language tag: ISO 639-1 where one exists ("eng", "en-US" and "en" are "en"),
 * otherwise the three-letter code. Unknown, undefined and reserved tags are undefined.
 */
export function normalizeLanguageCode(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const base = /^([a-z]{2,3})(?:[-_][a-z0-9_-]{1,32})?$/.exec(raw.trim().toLowerCase())?.[1];
  if (!base || ["und", "unk", "zxx", "mul", "mis"].includes(base) || /^q[a-t][a-z]$/.test(base)) return undefined;
  return CANONICAL.get(base) ?? (base.length === 3 && knownName(base) ? base : undefined);
}

/** The ISO 639-2/B code Matroska uses. */
export function toMkvLanguageTag(iso2: string): string {
  const code = normalizeLanguageCode(iso2);
  return code ? BIBLIOGRAPHIC.get(code) ?? code : "und";
}

export function languageDisplayName(iso2: string): string {
  const code = normalizeLanguageCode(iso2);
  if (!code) return "Unknown";
  return code === "nb" ? "Norwegian" : knownName(code) ?? code.toUpperCase();
}

/** Mandarin and Cantonese tracks are often just tagged "chi", so they match each other when no exact match decides. */
function languageFamily(code: string): string {
  return code === "yue" ? "zh" : code;
}

const TITLE_LANGUAGES: Record<string, string> = {
  english: "en", engelska: "en", swedish: "sv", svenska: "sv", danish: "da", dansk: "da", norwegian: "nb", norsk: "nb",
  finnish: "fi", suomi: "fi", icelandic: "is", íslenska: "is", french: "fr", français: "fr", francais: "fr",
  german: "de", deutsch: "de", spanish: "es", español: "es", espanol: "es", castellano: "es", italian: "it", italiano: "it",
  portuguese: "pt", português: "pt", portugues: "pt", brazilian: "pt", dutch: "nl", nederlands: "nl", polish: "pl", polski: "pl",
  czech: "cs", čeština: "cs", slovak: "sk", slovenčina: "sk", slovenian: "sl", slovenščina: "sl", hungarian: "hu", magyar: "hu",
  romanian: "ro", română: "ro", bulgarian: "bg", български: "bg", croatian: "hr", hrvatski: "hr", serbian: "sr", srpski: "sr",
  greek: "el", ελληνικά: "el", turkish: "tr", türkçe: "tr", russian: "ru", русский: "ru", ukrainian: "uk", українська: "uk",
  estonian: "et", eesti: "et", latvian: "lv", latviešu: "lv", lithuanian: "lt", lietuvių: "lt",
  arabic: "ar", العربية: "ar", hebrew: "he", עברית: "he", persian: "fa", farsi: "fa", hindi: "hi", हिन्दी: "hi",
  tamil: "ta", telugu: "te", bengali: "bn", urdu: "ur", japanese: "ja", 日本語: "ja", korean: "ko", 한국어: "ko",
  chinese: "zh", mandarin: "zh", 中文: "zh", cantonese: "yue", thai: "th", ไทย: "th", vietnamese: "vi",
  indonesian: "id", malay: "ms", tagalog: "tl", filipino: "tl",
};
// Words split on anything but letters and combining marks, so "Français (Forced)" and "eng_Swedish" both work.
const WORD = /[\p{L}\p{M}]+/gu;

/** The language a title names, if it names exactly one. */
export function languageFromTitle(title?: string): string | undefined {
  if (typeof title !== "string") return undefined;
  const found = new Set<string>();
  for (const word of title.slice(0, 200).normalize("NFC").toLowerCase().match(WORD) ?? []) {
    if (Object.hasOwn(TITLE_LANGUAGES, word)) found.add(TITLE_LANGUAGES[word]);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** A track's language; the title is only asked when the tag says nothing. */
export function trackLanguage(track: PolicyTrack): string | undefined {
  return normalizeLanguageCode(track.language) ?? languageFromTitle(track.title);
}

// ---------- roles ----------

// \b treats "_" as a letter, and titles are often written with it.
const words = (pattern: string, flags = "iu") => new RegExp(`(?<![\\p{L}\\p{N}])(?:${pattern})(?![\\p{L}\\p{N}])`, flags);
const COMMENTARY = words("commentar(?:y|ies)|commentators?|kommentar(?:e|er|spår|spor|spur)?|commentaires?|comentarios?");
const AUDIO_DESCRIPTION = words("audio[ ._-]*descri(?:ption|ptive|bed)|descriptive[ ._-]*(?:audio|video)(?:[ ._-]*service)?|described[ ._-]*video|dvs");
// Case-sensitive: "ad" is an ordinary word, "AD" is the label.
const AD = words("AD", "u");
const FORCED = words("(?<!non[ ._-]*)(?:forced|foreign)");
const SDH = words("sdh|cc|hoh|hearing[ ._-]*impaired|hard[ ._-]*of[ ._-]*hearing|closed[ ._-]*captions?");

export interface TrackRoles {
  commentary: boolean;
  audioDescription: boolean;
  forced: boolean;
  sdh: boolean;
}

/** A flag that is set, true or false, beats the title; probes only set the ones the container raises. */
export function classifyAudioTrack(track: PolicyTrack): Pick<TrackRoles, "commentary" | "audioDescription"> {
  const title = track.title?.slice(0, 200) ?? "";
  return {
    commentary: track.commentary ?? COMMENTARY.test(title),
    audioDescription: track.visualImpaired ?? (AUDIO_DESCRIPTION.test(title) || AD.test(title)),
  };
}

export function classifySubtitleTrack(track: PolicyTrack): Pick<TrackRoles, "commentary" | "forced" | "sdh"> {
  const title = track.title?.slice(0, 200) ?? "";
  return {
    commentary: track.commentary ?? COMMENTARY.test(title),
    forced: track.forced ?? FORCED.test(title),
    sdh: track.hearingImpaired ?? SDH.test(title),
  };
}

// ---------- audio format ----------

const CODEC_NAMES: Record<string, string> = {
  aac: "AAC", ac3: "AC3", eac3: "EAC3", dts: "DTS", truehd: "TrueHD", mlp: "MLP", flac: "FLAC", opus: "Opus",
  vorbis: "Vorbis", mp3: "MP3", mp2: "MP2", alac: "ALAC",
};
const CHANNEL_NAMES: Record<number, string> = { 1: "1.0", 2: "2.0", 3: "2.1", 4: "4.0", 5: "5.0", 6: "5.1", 7: "6.1", 8: "7.1" };

/** `hints` is the profile, plus the title where a wrong guess only affects ranking. */
function audioFormat(track: PolicyTrack, hints = track.profile ?? ""): string | undefined {
  const codec = track.codec?.toLowerCase() ?? "";
  if (codec.startsWith("pcm_")) return "PCM";
  if (codec === "dts" && /dts[ ._-]*hd[ ._-]*(?:ma\b|master)/i.test(hints)) return "DTS-HD MA";
  if ((codec === "truehd" || codec === "eac3") && /atmos/i.test(hints)) return `${CODEC_NAMES[codec]} Atmos`;
  return Object.hasOwn(CODEC_NAMES, codec) ? CODEC_NAMES[codec] : undefined;
}

const QUALITY: Record<string, number> = {
  "TrueHD Atmos": 7, TrueHD: 6, MLP: 6, "DTS-HD MA": 6, FLAC: 6, PCM: 6, ALAC: 6,
  "EAC3 Atmos": 5, EAC3: 4, DTS: 4, AC3: 3, AAC: 2, Opus: 2,
};

function channelCount(channels: number | string | undefined): number {
  if (typeof channels === "number") return Number.isFinite(channels) ? channels : 0;
  const name = channels?.toLowerCase() ?? "";
  if (name.startsWith("stereo") || name === "downmix") return 2;
  if (name.startsWith("mono")) return 1;
  if (name.startsWith("quad")) return 4;
  // "5.1(side)" and "7.1.4" add up to their speakers; "unknown6" is mpv's name for a bare count.
  return (/^(?:unknown)?(\d{1,2}(?:\.\d{1,2})*)/.exec(name)?.[1] ?? "").split(".").reduce((sum, n) => sum + Number(n), 0);
}

// ---------- titles ----------

/** Such as "AC3 5.1". */
export function audioFormatLabel(track: PolicyTrack): string {
  const channels = channelCount(track.channels);
  return [audioFormat(track), CHANNEL_NAMES[channels] ?? (channels > 0 ? `${channels}ch` : undefined)].filter(Boolean).join(" ");
}

/** A title built only from validated fields. The container's own title never appears in it. */
export function synthesizeAudioTitle(track: PolicyTrack): string {
  const format = audioFormatLabel(track);
  const { commentary, audioDescription } = classifyAudioTrack(track);
  return [languageDisplayName(trackLanguage(track) ?? ""), format].filter(Boolean).join(" · ") +
    (commentary ? " (Commentary)" : audioDescription ? " (Audio Description)" : "");
}

export function synthesizeSubtitleTitle(track: PolicyTrack): string {
  const { commentary, forced, sdh } = classifySubtitleTrack(track);
  const roles = [forced && "Forced", sdh && "SDH", commentary && "Commentary"].filter(Boolean).join(", ");
  return languageDisplayName(trackLanguage(track) ?? "") + (roles ? ` (${roles})` : "");
}

const GENERATED_AUDIO = new RegExp(`^[^·]+ · (?:${[...new Set(Object.values(CODEC_NAMES))].join("|")}|PCM|DTS-HD MA)(?: Atmos)?(?: (?:\\d\\.\\d|\\d{1,2}ch))?$`);

/**
 * Whether Lumex wrote this title when it cleaned the movie. Such a title only repeats the language and
 * format, and changes when the audio is converted, so it does not identify a track. Titles that
 * name a role, such as commentary, do.
 */
export function isGeneratedTitle(type: "audio" | "sub", track: PolicyTrack): boolean {
  if (!track.title) return false;
  return type === "audio" ? GENERATED_AUDIO.test(track.title) : track.title === languageDisplayName(track.language ?? "");
}

// ---------- keep or drop ----------

/** Languages the viewer reads and hears without subtitles, in order of preference. */
const PREFERRED_LANGUAGES = ["en", "sv", "da"];
export const UNDERSTOOD_LANGUAGES: ReadonlySet<string> = new Set(PREFERRED_LANGUAGES);
/** Kept in every movie until the user chooses other languages in Settings. */
export const DEFAULT_KEEP_LANGUAGES: Readonly<TrackLanguages> = { audio: PREFERRED_LANGUAGES, subtitles: PREFERRED_LANGUAGES };
export const MAX_KEPT_SUBTITLES = 32;

/** A decision about one track that beats its metadata, such as a detected language or a reviewer's choice. */
export interface TrackOverride {
  lang?: string;
  /** true always drops the track, false always keeps it. */
  drop?: boolean;
  forced?: boolean;
  sdh?: boolean;
  commentary?: boolean;
}

/** Keyed by the track's ordinal among the source's audio or subtitle streams (FFmpeg's 0:a:N and 0:s:N). */
export interface TrackOverrides {
  audio?: Readonly<Record<number, TrackOverride>>;
  subtitles?: Readonly<Record<number, TrackOverride>>;
}

export interface TrackPolicyOptions {
  /** The title's original language; leave it out when unknown rather than guessing. */
  originalLanguage?: string;
  /** The languages to keep besides the original. An empty list keeps no others. */
  keepLanguages?: Readonly<TrackLanguages>;
  /** false keeps every language and role. Names, flags and the subtitle limit still apply. */
  trackFilter?: boolean;
  trackOverrides?: TrackOverrides;
}

export interface PolicyStreams<A extends RemuxTrack = RemuxTrack, S extends RemuxTrack = RemuxTrack> {
  audio: A[];
  /** Text subtitles a remux can write as SRT. */
  subtitles: S[];
  /** Blu-ray picture subtitles. A lossless remux copies them after the text tracks; converted downloads leave them out. */
  pgsSubtitles?: S[];
  /** Styled ASS/SSA subtitles. Not remuxed. */
  assSubtitles?: S[];
}

export interface DroppedTrack {
  type: "audio" | "subtitle";
  ordinal: number;
  reason: "language" | "commentary" | "audio-description" | "override" | "limit";
}

export interface FilteredTracks<A extends RemuxTrack, S extends RemuxTrack> extends PolicyStreams<A, S> {
  dropped: DroppedTrack[];
  /** Set when the rules would have removed every audio track, so some were kept against them. */
  audioFallbackKept?: true;
  /** Set when foreign audio was kept because the original language is unknown: one of those tracks may be it. */
  unknownOriginalKept?: true;
}

function applyOverride<T extends RemuxTrack>(track: T, override: TrackOverride | undefined): T {
  if (!override) return track;
  const language = normalizeLanguageCode(override.lang);
  return {
    ...track,
    ...(language ? { language: toMkvLanguageTag(language) } : {}),
    ...(override.forced !== undefined ? { forced: override.forced } : {}),
    ...(override.sdh !== undefined ? { hearingImpaired: override.sdh } : {}),
    ...(override.commentary !== undefined ? { commentary: override.commentary } : {}),
  };
}

/** The given language, or the one language the file itself flags as original. */
export function resolveOriginalLanguage(audio: readonly PolicyTrack[], given?: string): string | undefined {
  const known = normalizeLanguageCode(given);
  if (known) return known;
  const flagged = new Set(audio.filter((track) => track.original).map(trackLanguage));
  return flagged.size === 1 ? [...flagged][0] : undefined;
}

/**
 * Keeps every version of the original language and the chosen languages (English, Swedish and Danish by
 * default), and every track whose language is unknown. Commentary, audio description and other languages go. When the original language
 * is unknown, audio in other languages stays too, since it may be the original. Audio never ends up empty.
 * Filtering its own result again changes nothing.
 */
export function filterTracksForRemux<A extends RemuxTrack, S extends RemuxTrack>(
  streams: PolicyStreams<A, S>, options: TrackPolicyOptions = {},
): FilteredTracks<A, S> {
  const { trackFilter = true, trackOverrides, keepLanguages = DEFAULT_KEEP_LANGUAGES } = options;
  const dropped: DroppedTrack[] = [];
  const allAudio = streams.audio.map((track) => applyOverride(track, trackOverrides?.audio?.[track.ordinal]));
  const original = resolveOriginalLanguage(allAudio, options.originalLanguage);
  const families = (codes: readonly string[]) => new Set([original, ...codes.map(normalizeLanguageCode)]
    .flatMap((code) => code ? [languageFamily(code)] : []));
  const wanted = { audio: families(keepLanguages.audio), subtitle: families(keepLanguages.subtitles) };

  let unknownOriginalKept = false;
  const dropReason = (type: DroppedTrack["type"], track: RemuxTrack, override?: TrackOverride): DroppedTrack["reason"] | undefined => {
    if (override?.drop !== undefined) return override.drop ? "override" : undefined;
    if (!trackFilter) return undefined;
    const roles = type === "audio" ? classifyAudioTrack(track) : { ...classifySubtitleTrack(track), audioDescription: false };
    if (roles.commentary) return "commentary";
    if (roles.audioDescription) return "audio-description";
    const language = trackLanguage(track);
    if (!language || wanted[type].has(languageFamily(language))) return undefined;
    if (type === "audio" && !original) {
      unknownOriginalKept = true;
      return undefined;
    }
    return "language";
  };

  const audioReasons = new Map(allAudio.map((track) => [track, dropReason("audio", track, trackOverrides?.audio?.[track.ordinal])]));
  let audio = allAudio.filter((track) => !audioReasons.get(track));
  const audioFallbackKept = allAudio.length > 0 && audio.length === 0;
  if (audioFallbackKept) {
    // The least bad non-empty set: a foreign main track, then audio description, then commentary.
    const candidates = [
      (track: A) => audioReasons.get(track) === "language",
      (track: A) => audioReasons.get(track) === "audio-description",
      (track: A) => audioReasons.get(track) === "commentary",
      () => true,
    ];
    for (const accepts of candidates) if (!audio.length) audio = allAudio.filter(accepts);
  }
  for (const track of allAudio) {
    if (!audio.includes(track)) dropped.push({ type: "audio", ordinal: track.ordinal, reason: audioReasons.get(track)! });
  }

  const filterSubtitles = (tracks: readonly S[]): S[] => {
    const kept: S[] = [];
    for (const source of tracks) {
      const override = trackOverrides?.subtitles?.[source.ordinal];
      const track = applyOverride(source, override);
      // The limit counts kept tracks, so a wanted language late in a long list is still reached.
      const reason = dropReason("subtitle", track, override) ?? (kept.length >= MAX_KEPT_SUBTITLES ? "limit" : undefined);
      if (reason) dropped.push({ type: "subtitle", ordinal: track.ordinal, reason });
      else kept.push(track);
    }
    return kept;
  };
  return {
    audio,
    subtitles: filterSubtitles(streams.subtitles),
    ...(streams.pgsSubtitles ? { pgsSubtitles: filterSubtitles(streams.pgsSubtitles) } : {}),
    ...(streams.assSubtitles ? { assSubtitles: filterSubtitles(streams.assSubtitles) } : {}),
    dropped,
    ...(audioFallbackKept ? { audioFallbackKept: true as const } : {}),
    ...(unknownOriginalKept ? { unknownOriginalKept: true as const } : {}),
  };
}

// ---------- default tracks ----------

/** The best track by the given scores, compared in order. Ties go to the playing track, then the first. */
function best<T extends PolicyTrack>(tracks: readonly T[], scores: (track: T) => number[]): T | undefined {
  let winner: { track: T; score: number[] } | undefined;
  for (const track of tracks) {
    const score = [...scores(track), track.selected ? 1 : 0];
    const difference = winner ? score.map((n, i) => n - winner!.score[i]).find((n) => n !== 0) ?? 0 : 1;
    if (difference > 0) winner = { track, score };
  }
  return winner?.track;
}

function inLanguage<T extends PolicyTrack>(tracks: readonly T[], language: string): T[] {
  const exact = tracks.filter((track) => trackLanguage(track) === language);
  if (exact.length) return exact;
  return tracks.filter((track) => {
    const code = trackLanguage(track);
    return code !== undefined && languageFamily(code) === languageFamily(language);
  });
}

/** The audio track to play: original language first, then the best format, then the most channels. */
export function selectDefaultAudioTrack<T extends PolicyTrack>(tracks: readonly T[], originalLanguage?: string): T | undefined {
  const main = tracks.filter((track) => {
    const { commentary, audioDescription } = classifyAudioTrack(track);
    return !commentary && !audioDescription;
  });
  const eligible = main.length ? main : tracks;
  const original = resolveOriginalLanguage(tracks, originalLanguage);
  const pool = [original, ...PREFERRED_LANGUAGES].flatMap((code) => code ? [inLanguage(eligible, code)] : [])
    .find((matches) => matches.length) ?? eligible;
  return best(pool, (track) => [
    QUALITY[audioFormat(track, `${track.profile ?? ""} ${track.title ?? ""}`) ?? ""] ?? 1,
    channelCount(track.channels),
  ]);
}

const IMAGE_SUBTITLES = /pgs|vobsub|dvd_sub|dvb_sub|xsub/i;

/**
 * The subtitle to show, or "no". A title in a language the viewer understands gets forced subtitles
 * only; any other title gets full English, Swedish or Danish ones.
 */
export function selectDefaultSubtitleTrack<T extends PolicyTrack>(tracks: readonly T[], originalLanguage?: string): T | "no" {
  const original = normalizeLanguageCode(originalLanguage);
  const readable = tracks.flatMap((track) => {
    const roles = classifySubtitleTrack(track);
    return roles.commentary ? [] : [{ track, ...roles }];
  });
  const pick = (language: string, forced: boolean, sdh?: boolean): T | undefined => best(
    readable.filter((entry) => entry.forced === forced && (sdh === undefined || entry.sdh === sdh) && trackLanguage(entry.track) === language)
      .map(({ track }) => track),
    (track) => [classifySubtitleTrack(track).sdh ? 0 : 1, IMAGE_SUBTITLES.test(track.codec ?? "") ? 0 : 1],
  );
  if (!original || UNDERSTOOD_LANGUAGES.has(original)) {
    return pick("en", true) ?? pick("sv", true) ?? pick("da", true) ?? "no";
  }
  return pick("en", false, false) ?? pick("en", false, true) ?? pick("sv", false, false) ?? pick("da", false, false) ?? "no";
}

// ---------- FFmpeg arguments ----------

/**
 * Maps for the kept tracks, and the names, languages and flags of the output tracks they become. Every
 * track gets an explicit disposition: `-map_metadata -1` leaves the source's flags in place.
 */
export function buildTrackRemuxArgs(opts: {
  audio: readonly RemuxTrack[];
  subtitles: readonly RemuxTrack[];
  /** Picture subtitles to copy. They follow the text tracks, so those keep their numbers. */
  copiedSubtitles?: readonly RemuxTrack[];
  originalLanguage?: string;
  /** What the audio is encoded to, so a converted track is not named after its source format. */
  audioOutput?: { codec: string; channels?: number };
}): { mapArgs: string[]; metadataArgs: string[] } {
  const { audio, audioOutput } = opts;
  const subtitles = [...opts.subtitles, ...opts.copiedSubtitles ?? []];
  const original = resolveOriginalLanguage(audio, opts.originalLanguage);
  const defaultAudio = selectDefaultAudioTrack(audio, original);
  const defaultSubtitle = selectDefaultSubtitleTrack(subtitles, original);
  const describe = (stream: string, track: RemuxTrack, title: string, flags: Array<string | false>) => {
    const language = trackLanguage(track);
    return [
      ...(language ? [`-metadata:s:${stream}`, `language=${toMkvLanguageTag(language)}`] : []),
      `-metadata:s:${stream}`, `title=${title}`,
      `-disposition:${stream}`, flags.filter(Boolean).join("+") || "0",
    ];
  };
  return {
    mapArgs: [
      ...audio.flatMap(({ ordinal }) => ["-map", `0:a:${ordinal}`]),
      ...subtitles.flatMap(({ ordinal }) => ["-map", `0:s:${ordinal}`]),
    ],
    metadataArgs: [
      ...audio.flatMap((track, i) => {
        const { commentary, audioDescription } = classifyAudioTrack(track);
        const output = audioOutput
          ? { ...track, profile: undefined, codec: audioOutput.codec, channels: audioOutput.channels ?? track.channels } : track;
        return describe(`a:${i}`, track, synthesizeAudioTitle(output),
          [track === defaultAudio && "default", commentary && "comment", audioDescription && "visual_impaired"]);
      }),
      ...subtitles.flatMap((track, i) => {
        const { commentary, forced, sdh } = classifySubtitleTrack(track);
        return describe(`s:${i}`, track, synthesizeSubtitleTitle(track),
          [track === defaultSubtitle && "default", forced && "forced", sdh && "hearing_impaired", commentary && "comment"]);
      }),
    ],
  };
}
