/**
 * Web Sharing types shared by the host (src/main/web-share*.ts) and the browser pages (src/web-share/).
 * The browser API itself is in web-share-browser.ts; the gateway forwards it to the host.
 */

/** HttpOnly, SameSite=Strict cookie holding the per-browser device credential. A trusted device's secret is
 * replaced the first time it connects in each sharing session (the response sets the new cookie). */
export const WEB_SHARE_COOKIE = "lumex_device";
/** Every state-changing request (POST) must send this header with the value from GET /api/session. */
export const WEB_SHARE_CSRF_HEADER = "x-lumex-csrf";

export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const PAIRING_MAX_FAILED_ATTEMPTS = 5;

/** What a device paired with a code may be (web-share-pairing.ts): a screen that plays, or its remote. */
export type WebShareRole = "player" | "remote";

export interface WebShareStreamToken {
  token: string;
  idleTimeoutSec: number;
}

/** SVG drawing of a QR code: one path of dark modules in a `0 0 size size` viewBox (quiet zone included). */
export interface WebShareQr {
  size: number;
  path: string;
}

export interface WebShareMovie {
  id: string; // opaque host-issued id; never a Drive path
  title: string;
  year?: number;
  posterUrl?: string; // host-relative, e.g. /api/poster/:id (optional in pass 1)
  durationSec?: number;
  resumeSec?: number;
  /** Whether a client can play it. Browsers play only delivery "hls". */
  playable: boolean;
  /** "original" -> byte ranges of the file; "hls" -> /hls/:id/master.m3u8. Absent = "original" when playable. */
  delivery?: WebShareDelivery;
  /** Short reason shown when not playable, e.g. "Unsupported video codec (VC-1)". */
  unplayableReason?: string;
  overview?: string;
  /** e.g. ["4K", "HDR10", "5.1"] for badges. */
  badges?: string[];
  /** Pass 3: rich TMDB / Railway metadata (art URLs served via host cache: /api/art/:id/...). */
  backdropUrl?: string;
  backdropUrls?: string[];
  cardBackdropUrl?: string;
  logoUrl?: string;
  certification?: string;
  tagline?: string;
  director?: string;
  genres?: string[];
  cast?: string[];
  rating?: number;
  /** TMDB's original title (the desktop movie page heading), when it differs from nothing. */
  originalTitle?: string;
  /** "About the movie" facts from the cached TMDB description. */
  writers?: string[];
  /** YYYY-MM-DD. */
  releaseDate?: string;
  /** ISO 639 code, e.g. "en". */
  originalLanguage?: string;
  studios?: string[];
  /** Billed cast with their characters, up to twelve. */
  roles?: WebShareCastRole[];
  favorite?: boolean;
  /** On the owner's Watchlist (synced through Lumex's Railway state). */
  inWatchlist?: boolean;
  addedAt?: string;
  /** Finished, per the host's watch history (shared with the desktop player). */
  watched?: boolean;
  /** TV episodes: lets clients group a show and offer the next episode. */
  episode?: WebShareEpisode;
}

export interface WebShareCastRole {
  name: string;
  character?: string;
  /** /api/art/:id/cast-N when TMDB has a photo. It is a 404 until the host has cached it, so show initials then. */
  photoUrl?: string;
}

export interface WebShareEpisode {
  show: string;
  /** Stable grouping key for the show. */
  showKey: string;
  season: number;
  episode: number;
  title?: string;
}

export type WebShareDelivery = "original" | "hls";
/**
 * `?quality=`: "auto" and "original" have no cap (video copied when the browser can play it), "1080p" (15 Mbps) / "720p" (8 Mbps) cap resolution and bitrate, and "<N>mbps"
 * (integer 2-100) caps bitrate while keeping the source resolution (e.g. 4K at 40 Mbps).
 */
export type WebShareQuality = "auto" | "original" | "1080p" | "720p" | `${number}mbps`;
/**
 * HLS `?video=`: "auto" keeps the source codec (HEVC is usually copied); "h264" asks for an 8-bit
 * H.264 transcode (at most 1080p), tone-mapped to SDR when the source is HDR. The player picks
 * "h264" when the browser cannot decode the source, or for 1080p/720p of HDR on an SDR display.
 */
export type WebShareVideoFormat = "auto" | "h264";
/**
 * HLS `?sound=`: "auto" is the normal delivery (AAC, AC-3 and E-AC-3 copied, everything else AAC);
 * "flac" asks for the selected track as lossless FLAC in fMP4 with every channel kept. Only honored
 * for tracks with `lossless: true`. The player asks for it when the browser can decode FLAC.
 */
export type WebShareAudioFormat = "auto" | "flac";

/** Source video facts the browser needs to choose a {@link WebShareVideoFormat} (HLS only). */
export interface WebShareSourceVideo {
  codec: string; // ffprobe codec name, e.g. "hevc", "h264", "av1"
  width?: number;
  height?: number;
  frameRate?: number;
  is10Bit?: boolean;
  range?: "SDR" | "PQ" | "HLG";
}

export interface WebShareTrack {
  id: string; // opaque, stable per movie
  label: string; // e.g. "English · 5.1 · E-AC-3"
  language?: string; // BCP-47 / ISO 639 as found
  default?: boolean;
  /** `label` is a name the viewer gave the track in the desktop player; show it as is. */
  renamed?: boolean;
}

export interface WebShareAudioTrack extends WebShareTrack {
  codec: string; // source codec
  channels?: number;
  /** "copy" when passed through, "aac" etc. when converted for the browser. */
  delivered: string;
  /** The source is lossless (TrueHD, DTS-HD MA, FLAC, ALAC, PCM), or Opus, and the host can send it as FLAC (`?sound=flac`). */
  lossless?: boolean;
}

export interface WebShareSubtitleTrack extends WebShareTrack {
  forced?: boolean;
  /** Indexed PGS image subtitles can be fetched as transparent PNG cues (/subs/:movieId/:trackId.pgs?page=N). */
  pgsOverlay?: boolean;
  /** Indexed text or PGS can be requested one page at a time with ?page=N, in movie time. */
  pageSeconds?: number;
  /** A text track is available as WebVTT. */
  available: boolean;
}

/** What the Playback information panel shows. Unknowns stay undefined, never guessed. */
export interface WebSharePlaybackInfo {
  mode: "original" | "compatible" | "transcoded";
  reason?: string; // why not original, e.g. "MKV repackaged to HLS; TrueHD converted to AAC 5.1"
  container: string;
  videoCodec: string; // e.g. "HEVC Main 10"
  width?: number;
  height?: number;
  hdr?: "SDR" | "HDR10" | "HDR10+" | "HLG" | "Dolby Vision";
  bitrateKbps?: number;
  deliveredVideoCodec?: string;
}

export interface WebShareMovieInfo {
  movieId: string;
  delivery: WebShareDelivery;
  audioTracks: WebShareAudioTrack[];
  subtitleTracks: WebShareSubtitleTrack[];
  playback: WebSharePlaybackInfo;
  /** Present for HLS delivery: lets the player request `?video=h264` before it hits a decode error. */
  sourceVideo?: WebShareSourceVideo;
  /** Missing on older hosts: lower qualities stay available. */
  conversion?: { qualities: boolean; originalOnly: boolean };
  /**
   * The audio and subtitle tracks last chosen for this movie, on any Lumex player (desktop included).
   * subtitleTrackId null = subtitles were turned off. Absent = nothing remembered.
   */
  remembered?: { audioTrackId?: string; subtitleTrackId?: string | null };
}

export interface WebShareLibrary {
  movies: WebShareMovie[];
  continueWatching: string[]; // movie ids
  /** Shared movies on the Watchlist, in Watchlist order (movie ids). */
  watchlist?: string[];
  /**
   * The desktop's generated Home shelves (home-shelves.js) over the shared movies, in the owner's saved
   * order with hidden ones left out. They never repeat Continue Watching or Favorites.
   */
  homeShelves?: WebShareHomeShelf[];
}

export interface WebShareHomeShelf {
  /** Shelf kind, e.g. "tonight" or "because". */
  id: string;
  title: string;
  movieIds: string[];
}

/** POST /api/favorite and /api/watchlist body. */
export interface WebShareListToggle {
  movieId: string;
  on: boolean;
}

export interface WebShareTrustedDevice {
  deviceId: string;
  name: string;
  role: WebShareRole;
  guest: boolean;
  pairedAt: string; // ISO
  lastSeenAt?: string;
}
