/**
 * Web Sharing contract (pass 1) shared by the host server (src/main/web-share*.ts),
 * the browser pages (src/web-share/), and the desktop settings UI.
 * Change this file only in coordination with all three.
 *
 * Transport: plain HTTP on the LAN (pass 1 only; HTTPS is an open question in the doc).
 * Default port WEB_SHARE_DEFAULT_PORT; mDNS `lumex.local` and port 80 are pass 2.
 */

export const WEB_SHARE_DEFAULT_PORT = 47100;

/** HttpOnly, SameSite=Strict cookie holding the per-browser device credential. A trusted device's secret is
 * replaced the first time it connects in each sharing session (the response sets the new cookie). */
export const WEB_SHARE_COOKIE = "lumex_device";
/** Every state-changing request (POST) must send this header with the value from GET /api/session. */
export const WEB_SHARE_CSRF_HEADER = "x-lumex-csrf";

export const PAIRING_CODE_LENGTH = 6;
export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const PAIRING_MAX_FAILED_ATTEMPTS = 5;

/** player = receiving screen; remote = phone. A device has exactly one role. */
export type WebShareRole = "player" | "remote";

// ---------- Pages (HTML, served from dist/web-share/) ----------
// GET /          pairing + library (redirects to /player or /remote once paired if ?role given)
// GET /player    receiving screen (requires player device)
// GET /remote    phone remote (requires remote device)
// GET /assets/*  static JS/CSS/fonts for the pages (no auth, no library data)

// ---------- JSON API ----------
// GET  /api/session                -> WebShareSession (works unauthenticated: { paired:false })
// POST /api/pair    PairRequest    -> PairResponse (sets cookie on success)
// POST /api/unpair                 -> { ok: true } (revokes this device, clears cookie)
// POST /api/invite  ScreenInviteRequest -> ScreenInviteResponse (player role: "Connect a phone" QR)
// POST /api/connect ConnectRequest -> ConnectResponse (redeems a screen invite; sets cookie when it pairs)
// GET  /api/library                -> WebShareLibrary              (any paired role)
// GET  /api/screens                -> WebShareScreen[]             (any paired role)
// POST /api/command WebShareCommand -> { ok: boolean; error?: string } (remote role; also player for its own screen)
// POST /api/state   WebSharePlayerState -> { ok: true }            (player role, reports its own state)
// GET  /api/events  (text/event-stream, Server-Sent Events)        (any paired role)
//        event: "state"   data: WebSharePlayerState   (to remotes; latest per screen)
//        event: "command" data: WebShareCommand       (to the targeted player only)
//        event: "screens" data: WebShareScreen[]
//        event: "transfers" data: WebShareTransfer[]  (reserved for future administrators)
//        event: "library" data: {}                    (library changed, e.g. upload finished)
//        event: "revoked" data: {}                    (then the stream closes)
//        event: "phoneConnected" data: { name: string } (to the player whose invite was just used)
// GET  /api/transfers              -> { transfers: WebShareTransfer[] } (future administrator only)
// POST /api/transfers/url          WebShareUploadUrlRequest -> WebShareUploadUrlResponse (future administrator + CSRF)
// POST /api/transfers/cancel       { jobId: string } -> { ok: boolean; error?: string } (future administrator + CSRF, host jobs only)
// GET  /api/stream/:movieId        -> WebShareStreamToken (player role). The token is bound to this device
//        and movie and to the current sharing session. It expires after 10 idle minutes unless the
//        player's event stream stays connected, and after 12 hours at most.
// GET  /s/:token/media/:movieId     byte-range video (app clients only, never a browser; MP4/M4V)
//
//
// ---- Pass 2 additions ----
// GET  /api/movie/:movieId         -> WebShareMovieInfo           (any paired role; may probe on first call)
// GET  /s/:token/hls/:movieId/master.m3u8?audio=<trackId>   HLS master playlist (player role)
//        Optional: &quality=<WebShareQuality> &video=h264 &sound=flac (lossless tracks only).
// GET  /s/:token/hls/:movieId/<anything the playlists reference>  init segment, media playlists, fMP4 segments
//        Paths after /hls/:movieId/ are host-generated and relative, so they keep the token.
//        Each request rechecks share + role, like /media.
// GET  /s/:token/subs/:movieId/:trackId.vtt  WebVTT text subtitles (player role)
// GET  /s/:token/subs/:movieId/:trackId.pgs?page=N  Paged JSON/PNG PGS image subtitles (player role)
//        A missing, expired or foreign token answers 403 { error: "stream_token" }.
// GET  /api/poster/:movieId        poster image (any paired role), referenced by WebShareMovie.posterUrl
// GET  /i/:imageToken/poster/:movieId        the same poster, authorized by the session's imageToken
// GET  /i/:imageToken/art/:movieId/:kind     the same art as /api/art/..., authorized by the imageToken
//        For <img> tags that cannot send a credential (the TV app). Cached for a day (private); a
//        missing or revoked token answers 401 { error: "unpaired" }.
//
// ---- App clients (Samsung TV app, tv/tizen/) ----
// They run from their own origin, so instead of the cookie they send `Authorization: Bearer <credential>`
// (CORS allowed without credentials; OPTIONS preflights answered for /api/ and stream paths). They pair
// with `Authorization: Bearer new` and receive `credential` in the PairResponse. A rotated credential
// arrives in the `X-Lumex-Credential` response header. Stream tokens they get are standalone: the
// native player fetches /s/:token/... without any credential.
// GET  /s/:token/file/:movieId      the original file in any video container (MKV too), byte ranges
// POST /api/tracks  WebShareTrackChoice -> { ok: true }  (player role; shares the desktop player's
//        per-movie track memory, read back as WebShareMovieInfo.remembered)
//
// Errors: 401 { error: "unpaired" }, 403 { error: "forbidden" }, 429 { error: "rate_limited" }.

export interface WebShareStreamToken {
  token: string;
  idleTimeoutSec: number;
}

export interface WebShareSession {
  paired: boolean;
  /** Private phone pairing only. Browser playback uses the password gateway. */
  remoteOnly?: boolean;
  role?: WebShareRole;
  deviceId?: string;
  deviceName?: string;
  /** Present when paired; echo it in WEB_SHARE_CSRF_HEADER on POSTs. */
  csrfToken?: string;
  hostName: string;
  /** Guest sessions can browse and play but not change Favorites or the Watchlist. */
  guest?: boolean;
  /** Legacy field. Paired devices cannot obtain transfer permissions. */
  canUpload?: boolean;
  /**
   * Present when paired: an opaque token for /i/:imageToken/poster/... and /i/:imageToken/art/... image
   * URLs that work without a credential. Stable for the device for the whole sharing session; dies when
   * the device is revoked or sharing stops.
   */
  imageToken?: string;
}

export interface PairRequest {
  code: string;
  role: WebShareRole;
  /** User-facing name, e.g. "MacBook" or "Lukas's phone". Trimmed, max 40 chars. */
  deviceName: string;
  /** Guest sessions expire when sharing stops; trusted ones survive a normal stop. */
  guest?: boolean;
}

export type PairResponse =
  | {
    ok: true;
    session: WebShareSession;
    /** App clients only (paired with `Authorization: Bearer new`): send it back as `Bearer <credential>`. */
    credential?: string;
  }
  | { ok: false; error: "invalid_code" | "expired" | "rate_limited" | "bad_request" };

/**
 * Pairing links. The desktop QR opens `<url>#pair=<code>` and pairs the phone as a Remote; a screen's
 * QR opens `<origin>/#connect=<invite>` and also opens the remote for that screen. Secrets stay in the
 * URL fragment (never sent to the host or kept in history: the page strips it before anything else).
 */
export const PAIR_LINK_PARAM = "pair";
export const CONNECT_LINK_PARAM = "connect";

/** SVG drawing of a QR code: one path of dark modules in a `0 0 size size` viewBox (quiet zone included). */
export interface WebShareQr {
  size: number;
  path: string;
}

/** POST /api/invite body. `cancel: true` drops the screen's live invite (the QR dialog closed). */
export interface ScreenInviteRequest {
  cancel?: boolean;
}

export type ScreenInviteResponse =
  | { ok: true; url: string; expiresAt: string; qr: WebShareQr }
  | { ok: true; cancelled: true }
  | { ok: false; error: "forbidden" | "bad_request" };

export interface ConnectRequest {
  invite: string;
  /** Used only when this browser is not paired yet. */
  deviceName: string;
}

export type ConnectResponse =
  | { ok: true; session: WebShareSession; screenId: string }
  | { ok: false; error: "invalid_code" | "expired" | "rate_limited" | "bad_request" };

export interface WebShareMovie {
  id: string; // opaque host-issued id; never a Drive path
  title: string;
  year?: number;
  posterUrl?: string; // host-relative, e.g. /api/poster/:id (optional in pass 1)
  durationSec?: number;
  resumeSec?: number;
  /** Whether a client can play it. Browsers play only delivery "hls". */
  playable: boolean;
  /** Pass 2. "original" -> /media/:id byte ranges; "hls" -> /hls/:id/master.m3u8. Absent = "original" when playable. */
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
 * HLS `?quality=`: "auto" follows the host's TV Sharing cap (if any), "original" skips any cap
 * (video copied), "1080p" (15 Mbps) / "720p" (8 Mbps) cap resolution and bitrate, and "<N>mbps"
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
  /** Only the continuous TV stream can draw this image track into the video. */
  burnIn?: boolean;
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
  /** The host's TV Sharing quality cap applies: only the converted stream respects it, so clients skip the original file. */
  capped?: { maxBitrateMbps: number; maxResolution?: number };
}

export interface WebShareMovieInfo {
  movieId: string;
  delivery: WebShareDelivery;
  audioTracks: WebShareAudioTrack[];
  subtitleTracks: WebShareSubtitleTrack[];
  playback: WebSharePlaybackInfo;
  /** Present for HLS delivery: lets the player request `?video=h264` before it hits a decode error. */
  sourceVideo?: WebShareSourceVideo;
  /**
   * The audio and subtitle tracks last chosen for this movie, on any Lumex player (desktop included).
   * subtitleTrackId null = subtitles were turned off. Absent = nothing remembered.
   */
  remembered?: { audioTrackId?: string; subtitleTrackId?: string | null };
  /** The desktop player's subtitle height for this movie (mpv sub-pos, 20-100; 100 = bottom). */
  subtitlePosition?: number;
}

/** POST /api/tracks (player role, not guests): remember this movie's audio/subtitle choice for every player. */
export interface WebShareTrackChoice {
  movieId: string;
  audioTrackId?: string;
  /** null = subtitles off. */
  subtitleTrackId?: string | null;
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

export interface WebShareMovieProgressUpdate {
  movieId: string;
  /** Resumable position in seconds, or 0 when cleared / finished. */
  resumeSec: number;
  durationSec?: number;
  watched: boolean;
}

/** SSE "progress" event pushed to players when watch progress changes on this host or another synced device. */
export interface WebShareProgressUpdate {
  updates: WebShareMovieProgressUpdate[];
  continueWatching: string[];
}

/** POST /api/favorite and /api/watchlist body. Guests may not change the owner's lists. */
export interface WebShareListToggle {
  movieId: string;
  on: boolean;
}

export interface WebShareScreen {
  deviceId: string;
  name: string;
  online: boolean;
}

export type WebShareCommand =
  | { type: "play"; screenId: string; movieId: string; startSec?: number }
  | { type: "pause"; screenId: string }
  | { type: "resume"; screenId: string }
  | { type: "seek"; screenId: string; positionSec: number }
  | { type: "volume"; screenId: string; level: number; muted?: boolean } // level 0..1
  | { type: "stop"; screenId: string }
  // Pass 2: the player reloads the HLS master with ?audio=<id> at the current position.
  | { type: "audio"; screenId: string; trackId: string }
  | { type: "subtitle"; screenId: string; trackId: string | null }
  | { type: "subtitleStyle"; screenId: string; size?: number; brightness?: number }; // size 0.5..2, brightness 0.2..1

export type WebSharePlaybackStatus = "idle" | "ready" | "loading" | "playing" | "paused" | "buffering" | "ended" | "error";

export interface WebSharePlayerState {
  screenId: string; // filled in by the host from the authenticated device
  /** Monotonic per-player session counter; the host ignores reports for an older movie/session. */
  sessionSeq: number;
  movieId?: string;
  status: WebSharePlaybackStatus;
  positionSec: number;
  durationSec?: number;
  volume: number;
  muted: boolean;
  /** Set when the browser blocked autoplay/fullscreen and needs a local "Play fullscreen" tap. */
  needsGesture?: boolean;
  error?: string;
  /** Pass 2 */
  audioTrackId?: string;
  subtitleTrackId?: string | null;
}

/** Sanitized transfer snapshot shared over Web Sharing (never contains raw URLs, cookies, or local paths). */
export type WebShareTransferStatus = "queued" | "running" | "paused" | "done" | "error" | "cancelled";

export interface WebShareTransfer {
  id: string;
  title: string;
  filename: string;
  kind: string;
  status: WebShareTransferStatus;
  pct?: number;
  bytes?: number;
  totalBytes?: number;
  speed?: number;
  eta?: number | null;
  exact?: boolean;
  stage?: string;
  log?: string;
  remote?: boolean;
  deviceName?: string;
  canCancel: boolean;
}

export interface WebShareUploadUrlRequest {
  url: string;
  filename?: string;
  deepClean?: boolean;
}

export type WebShareUploadUrlResponse =
  | { ok: true; jobId: string }
  | { ok: false; error: string };

// ---------- Desktop (host) side: settings + status for the Electron renderer ----------

export interface WebShareTrustedDevice {
  deviceId: string;
  name: string;
  role: WebShareRole;
  guest: boolean;
  canUpload?: boolean;
  pairedAt: string; // ISO
  lastSeenAt?: string;
}

export interface WebShareState {
  running: boolean;
  port?: number;
  /** LAN URLs to show the user, e.g. ["http://192.168.1.20:47100/"]. */
  urls: string[];
  pairingCode?: string;
  pairingCodeExpiresAt?: string; // ISO
  /** urls[0] + "#pair=<code>": opens on a phone and pairs it as a Remote in one step. */
  pairingLink?: string;
  pairingQr?: WebShareQr;
  devices: WebShareTrustedDevice[];
  error?: string;
}

/** IPC channels (main <-> desktop renderer), all handleTrusted in ipc.ts. */
export const WEB_SHARE_IPC = {
  getState: "lumex:getWebShareState",
  setRunning: "lumex:setWebShareRunning", // (running: boolean) -> WebShareState
  newPairingCode: "lumex:newWebSharePairingCode", // () -> WebShareState
  revokeDevice: "lumex:revokeWebShareDevice", // (deviceId: string) -> WebShareState
  stateEvent: "lumex:web-share-state", // main -> renderer push: WebShareState
} as const;
