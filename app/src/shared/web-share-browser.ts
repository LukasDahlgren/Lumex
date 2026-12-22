// Browser contracts for the existing Web Share. No listener, persistence or authorization runs here.
// WebShareRole (player/remote) describes a paired device, never its browser permissions.
import type { MovieCopy } from "./types";
import type {
  WebShareHomeShelf,
  WebShareListToggle,
  WebShareMovie,
  WebShareMovieInfo,
  WebShareStreamToken,
} from "./web-share-protocol";

export type BrowserRole = "viewer" | "admin";
export type BrowserPermission =
  | "browse" | "play" | "editFavorites" | "editWatchlist"
  | "viewTransfers" | "upload" | "cancelTransfer";

// Admin capabilities are reserved for a future authenticated administrator.
// Neither role grants storage management. No network or legacy canUpload override.
export const WEB_SHARE_PERMISSIONS = Object.freeze({
  viewer: Object.freeze(["browse", "play", "editFavorites", "editWatchlist"] as const),
  admin: Object.freeze(["browse", "play", "editFavorites", "editWatchlist",
    "viewTransfers", "upload", "cancelTransfer"] as const),
} satisfies Record<BrowserRole, readonly BrowserPermission[]>);

export const WEB_SHARE_PROFILE_ID = "shared";

// Host-only state. Profile IDs are independent of credentials and session lifetimes.
export interface BrowserProfile {
  readonly profileId: string;
  readonly favorites: readonly string[];
  readonly watchlist: readonly string[];
}

// Gateway-to-host context after service authentication. Never accept these fields from browser JSON.
// sessionId identifies a revocable session, not the secret cookie. Times are Unix milliseconds.
export interface BrowserSessionContext {
  readonly sessionId: string;
  readonly profileId: string;
  readonly role: "viewer";
  readonly expiresAtMs: number;
}

// Browser-visible data only. Do not serialize the gateway context or paired-device session.
export interface BrowserSession {
  readonly role: BrowserSessionContext["role"];
  readonly permissions: typeof WEB_SHARE_PERMISSIONS.viewer;
  readonly csrfToken: string;
  readonly expiresAtMs: number;
}

export interface BrowserLoginRequest {
  password: string;
  rememberDevice: boolean;
}

// CSRF proof travels in WEB_SHARE_CSRF_HEADER. Login uses a pre-login challenge.
// Successful authentication sets an HttpOnly cookie outside the JSON response.
export type BrowserLoginResponse =
  | { ok: true; session: BrowserSession }
  | { ok: false; error: "invalid_credentials" | "forbidden" | "bad_request" | "unavailable" }
  | { ok: false; error: "rate_limited"; retryAfterSec: number };

// Explicit projections keep future owner-only fields out of the browser schema.
// Construct these from allowed fields at runtime. TypeScript alone cannot strip extra properties.
export type BrowserMovie = Pick<WebShareMovie,
  | "id" | "title" | "year" | "posterUrl" | "durationSec" | "playable" | "delivery"
  | "unplayableReason" | "overview" | "badges" | "backdropUrl" | "backdropUrls"
  | "cardBackdropUrl" | "logoUrl" | "certification" | "tagline" | "director"
  | "genres" | "cast" | "rating" | "addedAt" | "episode" | "resumeSec" | "watched"
  | "originalTitle" | "writers" | "releaseDate" | "originalLanguage" | "studios" | "roles"
> & { favorite: boolean; inWatchlist: boolean };

export interface BrowserLibrary {
  movies: BrowserMovie[];
  continueWatching: string[];
  watchlist: string[];
  homeShelves?: WebShareHomeShelf[];
}

export type BrowserMovieInfo = Pick<WebShareMovieInfo,
  "movieId" | "delivery" | "audioTracks" | "subtitleTracks" | "playback" | "sourceVideo" | "subtitlePosition" | "remembered"
> & {
  /** Finished smaller copies. Each is a file at GET /api/download/:id/:kind. */
  downloads?: MovieCopy[];
};

/** POST /api/tracks: the track the viewer just picked (one field per post). subtitleTrackId null = off. */
export type BrowserTrackChoice =
  | { movieId: string; audioTrackId: string }
  | { movieId: string; subtitleTrackId: string | null };

export type BrowserApiError =
  | { ok: false; error: "unauthenticated" | "forbidden" | "not_found" | "bad_request" | "unavailable" }
  | { ok: false; error: "busy" | "rate_limited"; retryAfterSec: number };

type BrowserEndpoint<Response, Body = never> = {
  body: Body;
  response: Response | BrowserApiError;
};

type ListEndpoint = BrowserEndpoint<WebShareListToggle & { ok: true }, WebShareListToggle>;

// JSON operations only. Route parameters come from the URL. This is not a request router.
export interface WebShareBrowserApi {
  "POST /login": { body: BrowserLoginRequest; response: BrowserLoginResponse };
  "POST /logout": BrowserEndpoint<{ ok: true }>;
  "GET /api/session": BrowserEndpoint<BrowserSession>;
  "GET /api/library": BrowserEndpoint<BrowserLibrary>;
  "GET /api/movie/:id": BrowserEndpoint<BrowserMovieInfo>;
  "GET /api/stream/:id": BrowserEndpoint<WebShareStreamToken>;
  "POST /api/playback": BrowserEndpoint<{ ok: true }, { token: string; stop: boolean; positionSec?: number; durationSec?: number; status?: "playing" | "paused" | "ended" }>;
  "POST /api/favorite": ListEndpoint;
  "POST /api/watchlist": ListEndpoint;
  "POST /api/tracks": BrowserEndpoint<{ ok: true }, BrowserTrackChoice>;
}

// Host-side admission is per logical playback. Media requests reuse the server-issued
// playbackId across ranges and seeks. Closing a session releases all its playbacks.
export interface BrowserPlaybackAdmission {
  acquire(session: BrowserSessionContext, movieId: string, transcode: boolean): Promise<
    | { ok: true; playbackId: string }
    | { ok: false; error: "busy"; retryAfterSec: number }
  >;
  release(sessionId: string, playbackId: string): void;
  revokeSession(sessionId: string): void;
}

// No secrets, hostname or machine-specific paths in shared configuration.
// Viewer playback shares account history. Admin remains unavailable.
export interface WebShareBrowserConfig {
  readonly publicAccessEnabled: boolean;
  readonly adminEnabled: false;
  readonly historyEnabled: true;
  readonly maxStreams: number;
  readonly maxTranscodes: number;
  /** Cap on bytes sent to all browser playbacks together. */
  readonly aggregateMbps: number;
  /** Cap on Drive reads for all browser playbacks together. */
  readonly sourceMbps: number;
  readonly idleTimeoutMs: number;
  readonly absoluteTimeoutMs: number;
  readonly rememberDeviceMs: number;
  readonly playbackLeaseMs: number;
  readonly loginAttemptsPerSourcePerMinute: number;
  readonly loginAttemptsGlobalPerMinute: number;
  readonly maxConcurrentPasswordChecks: number;
}

const minute = 60_000;
export const WEB_SHARE_BROWSER_DEFAULTS = Object.freeze({
  publicAccessEnabled: false,
  adminEnabled: false,
  historyEnabled: true,
  maxStreams: 4,
  maxTranscodes: 1,
  // The host line is 600/600 Mbps: leave headroom for everything else on it.
  aggregateMbps: 500,
  sourceMbps: 500,
  idleTimeoutMs: 30 * minute,
  absoluteTimeoutMs: 12 * 60 * minute,
  rememberDeviceMs: 30 * 24 * 60 * minute,
  playbackLeaseMs: 30_000,
  loginAttemptsPerSourcePerMinute: 5,
  loginAttemptsGlobalPerMinute: 30,
  maxConcurrentPasswordChecks: 2,
} satisfies WebShareBrowserConfig);
