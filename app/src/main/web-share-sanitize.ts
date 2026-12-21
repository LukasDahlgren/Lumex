import { isSubtitlePosition } from "./subtitle-position";
// Validates what browsers send to Web Sharing and trims what the host sends back to them.
import {
  type WebShareCommand,
  type WebShareHomeShelf,
  type WebShareLibrary,
  type WebShareMovie,
  type WebShareMovieInfo,
  type WebSharePlaybackStatus,
  type WebSharePlayerState,
} from "../shared/web-share-protocol";

export const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

const TRACK_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

const DELIVERIES = new Set(["original", "hls"]);
const HDR_LABELS = new Set(["SDR", "HDR10", "HDR10+", "HLG", "Dolby Vision"]);
const PLAYBACK_MODES = new Set(["original", "compatible", "transcoded"]);

const STATUSES = new Set<WebSharePlaybackStatus>(["idle", "ready", "loading", "playing", "paused", "buffering", "ended", "error"]);

function finiteNonNeg(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

export function parseCommand(body: unknown): WebShareCommand | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const screenId = b.screenId;
  if (typeof screenId !== "string" || !DEVICE_ID_RE.test(screenId)) return null;
  switch (b.type) {
    case "play": {
      if (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId)) return null;
      if (b.startSec !== undefined && !finiteNonNeg(b.startSec)) return null;
      return { type: "play", screenId, movieId: b.movieId, ...(b.startSec !== undefined ? { startSec: b.startSec as number } : {}) };
    }
    case "pause":
    case "resume":
    case "stop":
      return { type: b.type, screenId };
    case "seek":
      if (!finiteNonNeg(b.positionSec)) return null;
      return { type: "seek", screenId, positionSec: b.positionSec };
    case "volume": {
      if (!finiteNonNeg(b.level) || (b.level as number) > 1) return null;
      if (b.muted !== undefined && typeof b.muted !== "boolean") return null;
      return { type: "volume", screenId, level: b.level as number, ...(b.muted !== undefined ? { muted: b.muted } : {}) };
    }
    case "audio":
      if (typeof b.trackId !== "string" || !TRACK_ID_RE.test(b.trackId)) return null;
      return { type: "audio", screenId, trackId: b.trackId };
    case "subtitle":
      if (b.trackId !== null && (typeof b.trackId !== "string" || !TRACK_ID_RE.test(b.trackId))) return null;
      return { type: "subtitle", screenId, trackId: b.trackId as string | null };
    case "subtitleStyle": {
      const inRange = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
      if (b.size === undefined && b.brightness === undefined) return null;
      if (b.size !== undefined && !inRange(b.size, 0.5, 2)) return null;
      if (b.brightness !== undefined && !inRange(b.brightness, 0.2, 1)) return null;
      return {
        type: "subtitleStyle",
        screenId,
        ...(b.size !== undefined ? { size: b.size as number } : {}),
        ...(b.brightness !== undefined ? { brightness: b.brightness as number } : {}),
      };
    }
    default:
      return null;
  }
}

/** Validate a player report. screenId is always overwritten by the host. */
export function parsePlayerState(body: unknown, screenId: string): WebSharePlayerState | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.sessionSeq !== "number" || !Number.isSafeInteger(b.sessionSeq) || b.sessionSeq < 0) return null;
  if (typeof b.status !== "string" || !STATUSES.has(b.status as WebSharePlaybackStatus)) return null;
  if (!finiteNonNeg(b.positionSec)) return null;
  if (!finiteNonNeg(b.volume) || (b.volume as number) > 1) return null;
  if (typeof b.muted !== "boolean") return null;
  if (b.movieId !== undefined && (typeof b.movieId !== "string" || !MOVIE_ID_RE.test(b.movieId))) return null;
  if (b.durationSec !== undefined && !finiteNonNeg(b.durationSec)) return null;
  if (b.needsGesture !== undefined && typeof b.needsGesture !== "boolean") return null;
  if (b.error !== undefined && typeof b.error !== "string") return null;
  if (b.audioTrackId !== undefined && (typeof b.audioTrackId !== "string" || !TRACK_ID_RE.test(b.audioTrackId))) return null;
  if (b.subtitleTrackId !== undefined && b.subtitleTrackId !== null &&
      (typeof b.subtitleTrackId !== "string" || !TRACK_ID_RE.test(b.subtitleTrackId))) return null;
  const state: WebSharePlayerState = {
    screenId,
    sessionSeq: b.sessionSeq,
    status: b.status as WebSharePlaybackStatus,
    positionSec: b.positionSec,
    volume: b.volume as number,
    muted: b.muted,
  };
  if (b.movieId !== undefined) state.movieId = b.movieId as string;
  if (b.durationSec !== undefined) state.durationSec = b.durationSec as number;
  if (b.needsGesture !== undefined) state.needsGesture = b.needsGesture as boolean;
  if (typeof b.error === "string") state.error = b.error.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 200);
  if (b.audioTrackId !== undefined) state.audioTrackId = b.audioTrackId as string;
  if (b.subtitleTrackId !== undefined) state.subtitleTrackId = b.subtitleTrackId as string | null;
  return state;
}

/** Copy only contract fields so integrator mistakes cannot leak Drive paths or internal URLs. */
export function sanitizeLibrary(lib: WebShareLibrary): WebShareLibrary {
  const movies: WebShareMovie[] = [];
  const ids = new Set<string>();
  for (const m of Array.isArray(lib?.movies) ? lib.movies : []) {
    if (!m || typeof m.id !== "string" || !MOVIE_ID_RE.test(m.id) || ids.has(m.id)) continue;
    ids.add(m.id);
    const out: WebShareMovie = {
      id: m.id,
      title: typeof m.title === "string" ? m.title.slice(0, 300) : "",
      playable: m.playable === true,
    };
    if (typeof m.year === "number" && Number.isInteger(m.year)) out.year = m.year;
    if (finiteNonNeg(m.durationSec)) out.durationSec = m.durationSec;
    if (finiteNonNeg(m.resumeSec)) out.resumeSec = m.resumeSec;
    if (typeof m.posterUrl === "string" && /^\/api\/poster\/[A-Za-z0-9_-]{1,128}$/.test(m.posterUrl)) {
      out.posterUrl = m.posterUrl;
    }
    if (out.playable && typeof m.delivery === "string" && DELIVERIES.has(m.delivery)) out.delivery = m.delivery;
    const reason = cleanLabel(m.unplayableReason, 200);
    if (!out.playable && reason) out.unplayableReason = reason;
    const overview = cleanLabel(m.overview, 2000);
    if (overview) out.overview = overview;
    if (Array.isArray(m.badges)) {
      const badges = m.badges.map((x) => cleanLabel(x, 20)).filter((x): x is string => Boolean(x)).slice(0, 8);
      if (badges.length) out.badges = badges;
    }
    const artRe = /^\/api\/art\/[A-Za-z0-9_-]{1,128}\/(?:backdrop(?:-[1-4])?|card-backdrop|logo)$/;
    if (typeof m.backdropUrl === "string" && artRe.test(m.backdropUrl)) out.backdropUrl = m.backdropUrl;
    if (Array.isArray(m.backdropUrls)) {
      const backdropUrls = m.backdropUrls
        .filter((x): x is string => typeof x === "string" && artRe.test(x))
        .slice(0, 5);
      if (backdropUrls.length) out.backdropUrls = backdropUrls;
    }
    if (typeof m.cardBackdropUrl === "string" && artRe.test(m.cardBackdropUrl)) out.cardBackdropUrl = m.cardBackdropUrl;
    if (typeof m.logoUrl === "string" && artRe.test(m.logoUrl)) out.logoUrl = m.logoUrl;
    const certification = cleanLabel(m.certification, 16);
    if (certification) out.certification = certification;
    const tagline = cleanLabel(m.tagline, 300);
    if (tagline) out.tagline = tagline;
    const director = cleanLabel(m.director, 120);
    if (director) out.director = director;
    if (Array.isArray(m.genres)) {
      const genres = m.genres.map((x) => cleanLabel(x, 40)).filter((x): x is string => Boolean(x)).slice(0, 12);
      if (genres.length) out.genres = genres;
    }
    if (Array.isArray(m.cast)) {
      const cast = m.cast.map((x) => cleanLabel(x, 80)).filter((x): x is string => Boolean(x)).slice(0, 10);
      if (cast.length) out.cast = cast;
    }
    if (typeof m.rating === "number" && Number.isFinite(m.rating) && m.rating > 0 && m.rating <= 10) {
      out.rating = Math.round(m.rating * 10) / 10;
    }
    const originalTitle = cleanLabel(m.originalTitle, 200);
    if (originalTitle) out.originalTitle = originalTitle;
    const labels = (value: unknown, maxLen: number, max: number) => Array.isArray(value)
      ? value.map((x) => cleanLabel(x, maxLen)).filter((x): x is string => Boolean(x)).slice(0, max)
      : [];
    const writers = labels(m.writers, 80, 4);
    if (writers.length) out.writers = writers;
    const studios = labels(m.studios, 80, 4);
    if (studios.length) out.studios = studios;
    if (typeof m.releaseDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(m.releaseDate) && !Number.isNaN(Date.parse(m.releaseDate))) {
      out.releaseDate = m.releaseDate;
    }
    if (typeof m.originalLanguage === "string" && /^[a-z]{2,3}$/.test(m.originalLanguage)) out.originalLanguage = m.originalLanguage;
    if (Array.isArray(m.roles)) {
      const roles: NonNullable<WebShareMovie["roles"]> = [];
      for (const role of m.roles) {
        const name = cleanLabel(role?.name, 80);
        if (!name) continue;
        const character = cleanLabel(role?.character, 80);
        const photoUrl = typeof role?.photoUrl === "string" && /^\/api\/art\/[A-Za-z0-9_-]{1,128}\/cast-(?:\d|1[01])$/.test(role.photoUrl)
          ? role.photoUrl : "";
        roles.push({ name, ...(character ? { character } : {}), ...(photoUrl ? { photoUrl } : {}) });
        if (roles.length >= 12) break;
      }
      if (roles.length) out.roles = roles;
    }
    if (m.favorite === true) out.favorite = true;
    if (m.inWatchlist === true) out.inWatchlist = true;
    if (typeof m.addedAt === "string" && m.addedAt.length <= 40 && !Number.isNaN(Date.parse(m.addedAt))) {
      out.addedAt = m.addedAt;
    }
    if (m.watched === true) out.watched = true;
    const ep = m.episode;
    if (ep && typeof ep === "object") {
      const show = cleanLabel(ep.show, 200);
      const showKey = cleanLabel(ep.showKey, 200);
      const ok = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 100_000;
      if (show && showKey && ok(ep.season) && ok(ep.episode)) {
        const title = cleanLabel(ep.title, 200);
        out.episode = { show, showKey, season: ep.season, episode: ep.episode, ...(title ? { title } : {}) };
      }
    }
    movies.push(out);
  }
  const continueWatching = (Array.isArray(lib?.continueWatching) ? lib.continueWatching : [])
    .filter((id): id is string => typeof id === "string" && ids.has(id));
  const watchlist = [...new Set((Array.isArray(lib?.watchlist) ? lib.watchlist : [])
    .filter((id): id is string => typeof id === "string" && ids.has(id)))];
  const homeShelves: WebShareHomeShelf[] = [];
  for (const s of Array.isArray(lib?.homeShelves) ? lib.homeShelves.slice(0, 20) : []) {
    const id = typeof s?.id === "string" && /^[a-z]{1,32}$/.test(s.id) ? s.id : "";
    const title = cleanLabel(s?.title, 200);
    const movieIds = [...new Set((Array.isArray(s?.movieIds) ? s.movieIds : [])
      .filter((mid): mid is string => typeof mid === "string" && ids.has(mid)))].slice(0, 50);
    if (id && title && movieIds.length) homeShelves.push({ id, title, movieIds });
  }
  return { movies, continueWatching, watchlist, ...(homeShelves.length ? { homeShelves } : {}) };
}

function cleanLabel(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
  return t ? t.slice(0, max) : undefined;
}

function sanitizeTracks<T extends { id: string; label: string; language?: string; default?: boolean }>(
  tracks: unknown,
  extra: (t: Record<string, unknown>) => Record<string, unknown> | null,
): T[] {
  const out: T[] = [];
  const ids = new Set<string>();
  for (const raw of Array.isArray(tracks) ? tracks.slice(0, 64) : []) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || !TRACK_ID_RE.test(t.id) || ids.has(t.id)) continue;
    const more = extra(t);
    if (!more) continue;
    ids.add(t.id);
    const track: Record<string, unknown> = { id: t.id, label: cleanLabel(t.label, 120) ?? t.id, ...more };
    if (typeof t.language === "string" && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(t.language)) track.language = t.language;
    if (t.default === true) track.default = true;
    out.push(track as T);
  }
  return out;
}

/** Copy only contract fields of a movie info, like sanitizeLibrary. */
export function sanitizeMovieInfo(info: WebShareMovieInfo, movieId: string): WebShareMovieInfo | null {
  if (!info || typeof info !== "object" || !DELIVERIES.has(info.delivery)) return null;
  const p = (info.playback ?? {}) as unknown as Record<string, unknown>;
  const playback: WebShareMovieInfo["playback"] = {
    mode: PLAYBACK_MODES.has(p.mode as string) ? p.mode as WebShareMovieInfo["playback"]["mode"] : "compatible",
    container: cleanLabel(p.container, 20) ?? "Unknown",
    videoCodec: cleanLabel(p.videoCodec, 60) ?? "Unknown",
  };
  const reason = cleanLabel(p.reason, 300);
  if (reason) playback.reason = reason;
  for (const k of ["width", "height", "bitrateKbps"] as const) {
    if (typeof p[k] === "number" && Number.isFinite(p[k]) && (p[k] as number) > 0) playback[k] = Math.round(p[k] as number);
  }
  if (typeof p.hdr === "string" && HDR_LABELS.has(p.hdr)) playback.hdr = p.hdr as WebShareMovieInfo["playback"]["hdr"];
  const delivered = cleanLabel(p.deliveredVideoCodec, 60);
  if (delivered) playback.deliveredVideoCodec = delivered;
  // AVPlay selects the continuous stream from this flag, including uncapped or resolution-only transcodes.
  const cap = info.playback?.capped;
  if (info.delivery === "hls" && playback.mode === "transcoded" && cap) {
    const { maxBitrateMbps, maxResolution } = cap;
    const validHeight = Number.isSafeInteger(maxResolution) && (maxResolution ?? 0) > 0;
    if (Number.isSafeInteger(maxBitrateMbps) && maxBitrateMbps >= 0) {
      playback.capped = { maxBitrateMbps, ...(validHeight ? { maxResolution } : {}) };
    }
  }
  const out: WebShareMovieInfo = {
    movieId,
    delivery: info.delivery,
    audioTracks: sanitizeTracks(info.audioTracks, (t) => {
      const codec = cleanLabel(t.codec, 30);
      const deliveredAs = cleanLabel(t.delivered, 20);
      if (!codec || !deliveredAs) return null;
      const extra: Record<string, unknown> = { codec, delivered: deliveredAs };
      if (typeof t.channels === "number" && Number.isInteger(t.channels) && t.channels > 0 && t.channels <= 32) extra.channels = t.channels;
      if (t.lossless === true) extra.lossless = true;
      return extra;
    }),
    subtitleTracks: sanitizeTracks(info.subtitleTracks, (t) => ({
      available: t.available === true,
      ...(t.pgsOverlay === true ? { pgsOverlay: true } : {}),
      ...(t.burnIn === true ? { burnIn: true } : {}),
      ...(t.pageSeconds === 30 ? { pageSeconds: 30 } : {}),
      ...(t.forced === true ? { forced: true } : {}),
    })),
    playback,
  };
  const r = info.remembered;
  if (r && typeof r === "object") {
    const remembered: NonNullable<WebShareMovieInfo["remembered"]> = {};
    if (typeof r.audioTrackId === "string" && out.audioTracks.some((t) => t.id === r.audioTrackId)) {
      remembered.audioTrackId = r.audioTrackId;
    }
    if (r.subtitleTrackId === null) remembered.subtitleTrackId = null;
    else if (typeof r.subtitleTrackId === "string" && out.subtitleTracks.some((t) => t.id === r.subtitleTrackId)) {
      remembered.subtitleTrackId = r.subtitleTrackId;
    }
    if (Object.keys(remembered).length) out.remembered = remembered;
  }
  if (isSubtitlePosition(info.subtitlePosition)) out.subtitlePosition = info.subtitlePosition;
  return out;
}
