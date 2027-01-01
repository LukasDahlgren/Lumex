import type { RemoteHostSharing } from "./sharing-panel";
import type { EpisodeInfo, MediaClassification } from "./episodes";
import type { LabsSettings, LabsState } from "./labs";
import type { PerformanceSettings, PerformanceStatus } from "./performance-settings";
export type { EpisodeInfo, MediaClassification } from "./episodes";
export type { LabsFeatureKey, LabsSettings, LabsState } from "./labs";

export type FolderKind = "franchise";
export interface MovieFolder {
  name: string;
  paths: string[];
  /** Present when the folder represents a movie franchise/collection rather than a custom user folder. */
  kind?: FolderKind;
}
export type MovieFolders = Record<string, MovieFolder>;
export interface FolderResponse {
  ok: boolean;
  folders?: MovieFolders;
  /** Maps cloud folder paths to their deterministic `remote/<id>` paths for Remote Host matching. */
  folderRemotePaths?: Record<string, string>;
  id?: string;
  error?: string;
}

export interface HomeShelfPreferences {
  order: string[];
  hidden: string[];
}

export interface Preferences {
  layout?: "list" | "grid";
  sort?: "title" | "recent" | "size" | "duration" | "watched";
  maxConcurrentTransfers?: number;
  homeShelves?: HomeShelfPreferences;
}

export interface SyncStatus {
  enabled: boolean;
  connected: boolean;
  pending: number;
  lastSyncAt: string | null;
  error: string | null;
}

export interface MovieProgress {
  positionSec: number;
  durationSec?: number | null;
  watched: boolean;
  playCount: number;
  lastPlayedAt?: string | null;
  device?: string;
}

export interface WatchHistoryItem {
  id: string | number;
  path: string;
  title: string;
  device?: string;
  positionSec?: number;
  durationSec?: number | null;
  playedAt: string;
}

export interface MediaMeta {
  width?: number | null;
  height?: number | null;
  resolution?: string | null;
  hdr?: string | null;
  imax?: boolean;
  vcodec?: string | null;
  audio?: string | null;
  videoCodec?: string | null;
  fps?: number | null;
  bitDepth?: number | null;
  audioCodec?: string | null;
  audioChannels?: number | null;
  audioLayout?: string | null;
  audioTracks?: number;
  /** Normalized ISO language codes of tagged audio streams (e.g. ["en", "sv"]). */
  audioLanguages?: string[];
  subtitleTracks?: number;
  duration?: number | null;
  bitrate?: number | null;
  probedAt?: number;
  error?: boolean | string;
  sanitized?: {
    version: number;
    /** "remux", or "reencode" for movies an older version Deep Cleaned. Both count as cleaned. */
    mode: string;
    cleanedAt: string;
  };
}

/** Intro and credits positions in seconds. Manual ones are stored with the movie's override and synced. */
export interface SkipMarkers {
  introStart?: number;
  introEnd?: number;
  creditsStart?: number;
}

export interface MovieOverride {
  title?: string;
  year?: string;
  poster?: string;
  archived?: boolean;
  favorite?: boolean;
  /**
   * Manual movie/episode classification. Absent means auto-detect from the path.
   * Synced as one JSONB value; older clients and servers ignore it (see store.applySharedState).
   */
  media?: MediaClassification;
  /** The viewer's own intro/credits markers; they override markers detected from chapters. */
  markers?: SkipMarkers;
}

export interface PosterCacheEntry {
  posterUrl: string | null;
  url?: string | null;
  title?: string | null;
  year?: string | null;
  source?: string | null;
  matchedTitle?: string | null;
  matchedYear?: string | null;
  ts?: number;
}

/** One episode as TMDB lists it, whether or not the library has a file for it. */
export interface ShowGuideEpisode {
  season: number;
  episode: number;
  title: string;
  /** YYYY-MM-DD, or "" when TMDB has no date. */
  airDate: string;
  /** Seconds; 0 when unknown. */
  runtime: number;
  overview: string;
  /** 16:9 frame from the episode, or "" when TMDB has none. */
  stillUrl: string;
}

export interface ShowEpisodeGuide {
  episodes: ShowGuideEpisode[];
}

export interface MovieDescription {
  source: "TMDB" | "IMDb";
  tmdbId?: number;
  originalTitle?: string;
  /** The first entry of backdropUrls, kept for callers that show one image. */
  backdropUrl: string;
  /** Up to five TMDB backdrops for the movie page hero, best first. Leaves out cardBackdropUrl when TMDB has others. */
  backdropUrls: string[];
  /** The most-voted textless TMDB backdrop (w780) for landscape cards; "" when TMDB has none. Absent on older cached entries. */
  cardBackdropUrl?: string;
  /** Which art-ranking rules produced the image fields; entries from older rules are refetched once. */
  artVersion?: number;
  /** The best transparent TMDB title logo (w500, PNG or SVG); "" when TMDB has none. */
  logoUrl?: string;
  overview: string;
  year: string;
  runtime: number;
  genres: string[];
  cast: string[];
  details?: MovieEditorialDetails;
  imdbId?: string | null;
  imdbUrl?: string;
}

export interface MovieEditorialDetails {
  directors: string[];
  writers: string[];
  /** Up to twelve billed cast members; photoUrl is a TMDB w185 profile image when TMDB has one. */
  roles: { name: string; character: string; photoUrl?: string }[];
  releaseDate: string;
  swedishCertification: string;
  studios: string[];
  originalLanguage: string;
}

export interface PosterSearchResult {
  posterUrl: string;
  url?: string;
  thumb?: string;
  title: string;
  year: string;
  source: string;
}

/** A TMDB movie search hit for the library search's "Not in your library" row. posterUrl is "" when TMDB has no poster. */
export interface TmdbMovieResult {
  id: number;
  title: string;
  originalTitle: string;
  year: string;
  posterUrl: string;
  /** TMDB community average vote (0–10), when available. */
  voteAverage?: number;
  /** False for obscure titles (few votes, little current interest); the row hides them behind "Show all". */
  wellKnown: boolean;
}

/** A TMDB TV search hit. `showKey` is the key the library groups this show's episodes under. */
export interface TmdbShowResult extends TmdbMovieResult {
  kind: "show";
  showKey: string;
}

/** A show the user added from TMDB; it stays in TV Shows without any episode files. */
export interface AddedShow {
  tmdbId: number;
  showKey: string;
  title: string;
  year: string;
  posterUrl: string;
  addedAt: string;
}

export interface DiscoverSeedReason {
  tmdbId: number;
  title: string;
  year: string;
  weight: number;
  source: "library" | "seen";
}

export interface DiscoverSuggestion {
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: string;
  posterUrl: string;
  backdropUrl: string;
  overview: string;
  voteAverage: number;
  voteCount: number;
  genreIds: number[];
  genres: string[];
  score: number;
  seedReasons: DiscoverSeedReason[];
  explanation: string;
  inWatchlist?: boolean;
  /** "More like this" only: the movie is already in the library, at `libraryPath`. */
  inLibrary?: boolean;
  libraryPath?: string;
  /** "More like this" only: another part of the same TMDB collection (sequel, prequel). */
  franchise?: boolean;
}

export interface DiscoverSettings {
  enabled: boolean;
}

export interface DiscoverFeedbackEntry {
  tmdbId: number;
  kind: "dismissed" | "seen";
  liked: boolean;
  title: string;
  year: string;
  posterUrl: string;
  updatedAt: string;
}

export interface DiscoverFeedbackState {
  dismissed: Record<string, DiscoverFeedbackEntry>;
  seen: Record<string, DiscoverFeedbackEntry>;
}

export interface DiscoverResponse {
  enabled: boolean;
  hasTmdbKey: boolean;
  suggestions: DiscoverSuggestion[];
  seedsUsed: number;
  fromCache: boolean;
  offline: boolean;
  rateLimited: boolean;
  updatedAt: string | null;
  error?: string;
}

export interface WatchlistItem {
  id: string;
  tmdbId: number | null;
  title: string;
  originalTitle?: string;
  year: string;
  posterUrl: string;
  rating: number | null;
  note: string;
  addedAt: string;
  sortOrder: number;
  updatedAt: string;
  libraryPath?: string | null;
}

export interface WatchlistEntryView extends WatchlistItem {
  inLibrary: boolean;
  matchedLibraryPath: string | null;
}

export interface WatchlistResponse {
  ok: boolean;
  items: WatchlistEntryView[];
  hasTmdbKey: boolean;
  error?: string;
}

export interface WatchlistAddRequest {
  tmdbId?: number | null;
  libraryPath?: string | null;
  title: string;
  originalTitle?: string;
  year?: string;
  posterUrl?: string;
  rating?: number | null;
  note?: string;
}

export interface DiscoverFeedbackRequest {
  tmdbId: number;
  kind: "dismissed" | "seen";
  liked?: boolean;
  title: string;
  year?: string;
  posterUrl?: string;
}

export interface LibraryRawItem {
  ID?: string;
  Path: string;
  Name: string;
  Size: number;
  ModTime: string;
  MimeType: string;
}

export interface SpaceInfo {
  total?: number;
  used?: number;
  trashed?: number;
  other?: number;
  free?: number;
  [key: string]: unknown;
}

export interface LibraryCacheFile {
  version: number;
  remote: string;
  syncedAt: string | null;
  seededFromMeta: boolean;
  space: SpaceInfo | null;
  files: LibraryRawItem[];
}

export type LibrarySource = "drive" | "local" | "remote";

/**
 * Where the remote-host connection stands right now:
 * - "off": no host configured
 * - "connecting": first contact since launch or sign-in, nothing loaded yet
 * - "connected": the last request reached the host and was authorized
 * - "reconnecting": the connection dropped; Lumex is retrying on its own
 * - "unreachable": still retrying in the background, but the host has not answered for a while
 * - "host-off": the host answers, but Lumex or browser streaming is not running there (also retried)
 * - "signed-out": the host no longer accepts this device; a password is needed
 */
export type RemoteHostStatus = "off" | "connecting" | "connected" | "reconnecting" | "unreachable" | "host-off" | "signed-out";

/** Live link to the remote host during playback, shown in the native players' info popup. */
export interface RemotePlaybackConnection {
  hostLabel: string;
  status: "connected" | "reconnecting";
  /** Recent download rate from the host while bytes are arriving; null when idle (buffer full) or unknown. */
  bitsPerSecond: number | null;
  /** Recent round trip to the host; null until measured. */
  latencyMs: number | null;
}

export interface RemoteHostState {
  configured: boolean;
  status: RemoteHostStatus;
  /** True when this device's sign-in is stored and will survive an app or host restart. */
  remembered: boolean;
  enabled: boolean;
  connected: boolean;
  url: string;
  hostLabel: string;
  needsAuth: boolean;
  /** Signed out only because this computer's credential store would not decrypt the saved sign-in. */
  signInLocked?: boolean;
  movieCount: number;
  lastSyncedAt: string | null;
  error: string | null;
  /** Hosts used before and not connected now, newest first. */
  savedHosts: SavedRemoteHost[];
  auto: RemoteHostAuto;
}

/** Which computer Lumex streams from when it chooses by itself. */
export interface RemoteHostAuto {
  enabled: boolean;
  /** Addresses of all known hosts: the first choice, then its fallbacks. This computer comes after them. */
  order: string[];
  /** Ask for the first choice to be woken when Lumex is opened. */
  wake: boolean;
  /** Whether the first choice has said how to wake it. */
  canWake: boolean;
}

export interface SavedRemoteHost {
  url: string;
  hostLabel: string;
  /** True when a sign-in is kept, so connecting needs no password unless the host revoked it. */
  remembered: boolean;
  lastConnectedAt: string | null;
}

export interface RemoteHostConnectRequest {
  url: string;
  password: string;
}

export interface RemoteHostActionResponse {
  ok: boolean;
  state: RemoteHostState;
  error?: string;
}

export interface LocalLibraryItem {
  path: string;
  localPath: string;
  name: string;
  size: number;
  modTime: string;
  mimeType: string;
  addedAt: string;
}

export interface LocalLibraryFile {
  version: number;
  files: LocalLibraryItem[];
}

/** The title, year, and poster the art was looked up for, so a stale entry is ignored. */
export interface LibraryCardArt {
  title: string;
  year: string;
  poster: string;
  backdrop: string;
  logo: string;
}

/**
 * Cached, offline-only facts used by the Home shelves. Built from the description cache and the
 * saved IMDb ratings, never from a network lookup, so a title nobody has opened yet has none.
 */
export interface LibraryFacets {
  genres: string[];
  directors: string[];
  /** TMDB runtime in minutes; 0 when unknown. meta.duration (seconds) is preferred when probed. */
  runtimeMin: number;
  imdbRating?: number;
}

export interface LibraryFilePayload {
  progress?: MovieProgress | null;
  path: string;
  /** Matching Drive/folder relative path when this file came from a Remote Host (`remote/<id>`). */
  cloudPath?: string;
  name: string;
  size: number;
  modTime: string;
  isVideo: boolean;
  cacheKey: string;
  meta: MediaMeta | null;
  override: MovieOverride | null;
  archived: boolean;
  favorite: boolean;
  probing: boolean;
  posterKey: string;
  poster: string | null;
  posterPending: boolean;
  originalTitle?: string;
  searchText?: string;
  /** Cached TMDB card art, when the description cache already holds a complete entry. */
  cardArt?: LibraryCardArt;
  facets?: LibraryFacets;
  /** Genres and directors from the cached description, for Up Next suggestions. */
  genres?: string[];
  directors?: string[];
  source?: LibrarySource;
  localPath?: string;
  missingOnDisk?: boolean;
  /** Set when the file is a TV episode (manual classification, else detection); null for movies. */
  episode?: EpisodeInfo | null;
  /** Sidecar subtitle files next to this movie, for the movie page. */
  sidecars?: LibrarySidecarSubtitle[];
}

export interface LibrarySidecarSubtitle {
  name: string;
  title: string;
  lang?: string;
  forced?: boolean;
  hearingImpaired?: boolean;
}

export interface LibraryResponse {
  remote: string;
  streamBase: string;
  streamRunning: boolean;
  hasMpv: boolean;
  hasFfprobe: boolean;
  hasRclone: boolean;
  pendingProbes: number;
  pendingPosters: number;
  totalBytes: number;
  fromCache: boolean;
  syncedAt: string | null;
  seededFromMeta: boolean;
  space: SpaceInfo | null;
  files: LibraryFilePayload[];
  remoteHost?: RemoteHostState;
}

export interface MetaResponse {
  pendingKeys: string[];
  meta: Record<string, MediaMeta>;
  pending: number;
}

export interface PostersResponse {
  posters: Record<string, PosterCacheEntry>;
  pending: number;
}

export interface JobStats {
  bytes: number;
  totalBytes: number | null;
  percentage: number | null;
  percent?: number | null;
  speed: number;
  totalSpeed?: number;
  errors?: number;
  eta: number | null;
  etaEstimated?: boolean;
  elapsed?: number | null;
  exact?: boolean;
  name: string | null;
}

export interface SourceTransferStats {
  speed: number;
  bufferedBytes: number;
  bufferCapacity: number;
  waitingForRclone: boolean;
  complete: boolean;
  /** Source bytes read so far, for an honest percentage of the original. */
  bytesRead?: number;
}

export interface DownloadQuality {
  resolution: "source" | "1080p";
  videoKbps: number;
  prioritizeSpeed?: boolean;
}

export interface TransferJob {
  id: string;
  url: string;
  filename: string;
  status: "queued" | "running" | "paused" | "done" | "error" | "cancelled";
  canPause?: boolean;
  log: string;
  dest?: string;
  startedAt?: number;
  exitCode?: number;
  stats?: JobStats;
  sourceStats?: SourceTransferStats;
  sourceBytes?: number;
  savedBytes?: number;
  /** Selected Windows video decoder for a custom download. Encoding always uses NVENC. */
  downloadDecoder?: "nvdec" | "cpu" | "cpu-fallback";
  /** Fraction of the movie muxed, remaining wall-clock seconds and sample time in ms. */
  conversion?: { fraction: number; eta: number | null; updatedAt: number };
  external?: boolean;
  pid?: number;
  kind?: string;
  localPath?: string;
  /** True for a transfer running on another synced Lumex desktop. */
  remote?: boolean;
  /** Stable identifier of the desktop running a remote transfer. */
  deviceId?: string;
  /** Display name of the desktop running a remote transfer. */
  deviceName?: string;
  /** Epoch ms of the last heartbeat received for a remote transfer. */
  updatedAt?: number;
}

/** Languages kept when a movie is cleaned or converted, as canonical codes. The original language always stays. */
export interface TrackLanguages {
  audio: string[];
  subtitles: string[];
}

export interface TrackLanguagesState extends TrackLanguages {
  /** Every language that can be chosen, by name. */
  available: Array<{ code: string; name: string }>;
}

/** What the user says an unrecognised track is. */
export type TrackDecision = "original" | "en" | "sv" | "da" | "delete";
/** The same for saved subtitles, where "delete" takes effect at once. */
export type SubtitleDecision = Exclude<TrackDecision, "delete">;

export interface MediaAiStatus {
  url: string;
  /** Where the address comes from; the environment variable cannot be changed in the app. */
  source: "environment" | "setting" | "default";
  online: boolean;
  /** Such as "cuda" and "large-v3-turbo". */
  device?: string;
  model?: string;
  /** Local text LLM readiness and model name, when configured on the service. */
  llmReady?: boolean;
  llmModel?: string;
  error?: string;
}

export interface TrackReviewEntry {
  type: "audio" | "sub";
  ordinal: number;
  /** Such as "Audio #4 · AC3 5.1". */
  label: string;
  /** "original": the track's language is known, but not whether it is the movie's original. */
  reason: "language" | "original";
  language?: string;
  guesses: { name: string; prob: number }[];
  speechSeconds?: number;
  /** Labels of the playable clips; getTrackSnippet returns the audio by index. */
  clips: string[];
  sampleLines?: string[];
  decision?: TrackDecision;
}

export interface TrackReviewMovie {
  id: string;
  path: string;
  title: string;
  originalLanguage?: string;
  entries: TrackReviewEntry[];
  otherTracks: string[];
  /** Subtitles that become text files next to the movie, such as "2 ASS → SRT (English, Swedish)". */
  convert: string[];
  cleaning: boolean;
}

export interface TrackReadyMovie {
  path: string;
  title: string;
  keep: string[];
  drop: string[];
  /** Subtitles that become text files next to the movie. */
  convert: string[];
  /** An estimate. */
  savedBytes: number;
  labelsOnly: boolean;
  cleaning: boolean;
}

export interface TrackScanSummary {
  checked: number;
  clean: number;
  ready: number;
  review: number;
  /** Not offered for trimming: their styled subtitles have no language, and the track AI service is offline. */
  held: { title: string; subtitles: string[] }[];
  /** Movies with unknown tracks that were skipped because the service was offline. */
  waiting: number;
  failed: { title: string; error: string }[];
  cancelled: boolean;
}

/** Saved picture or styled subtitles whose language the user has to name. */
export interface TrackSubtitleReview {
  id: string;
  title: string;
  /** Such as "Subtitle #3 · Forced". */
  label: string;
  /** Such as "PGS OCR". */
  badge: string;
  guesses: { name: string; prob: number }[];
  sampleLines?: string[];
  /** Why the last try failed. */
  error?: string;
}

export interface TrackReviewState {
  subtitles: {
    review: TrackSubtitleReview[];
    /** Tracks that Lumex still has to convert. */
    waiting: number;
    /** The movie being worked on now. */
    running?: { title: string; status: string };
  };
  scan: { running: boolean; done: number; total: number; current?: string; summary?: TrackScanSummary };
  review: TrackReviewMovie[];
  ready: TrackReadyMovie[];
}

export interface TitleReviewCandidate {
  kind: "movie" | "tv";
  title: string;
  year: string;
  tmdbId: number;
  posterUrl: string;
  tmdbRuntimeMin?: number;
  /** Standardized target filename (e.g. "Blade Runner (1982) - Final Cut [2160p DV BluRay REMUX].mkv"). */
  proposedFilename?: string;
}

export interface TitleReviewSuggestion extends TitleReviewCandidate {
  edition?: string;
  season?: number;
  episode?: number;
  confidence: number;
  /** How the file's runtime compares to TMDB's runtime (movies only, when both are known). */
  runtimeMatch?: "good" | "close" | "mismatch";
  /** True when LLM confidence + TMDB + runtime checks all passed. */
  verified: boolean;
  reason?: string;
}

export interface TitleReviewItem {
  id: string;
  path: string;
  filename: string;
  currentTitle: string;
  currentYear: string;
  runtimeMin?: number;
  suggestion: TitleReviewSuggestion;
  alternatives: TitleReviewCandidate[];
}

export interface TitleScanSummary {
  checked: number;
  clean: number;
  review: number;
  /** Files that needed the local text LLM, skipped because the service or LLM was offline. */
  waiting: number;
  failed: { title: string; error: string }[];
  cancelled: boolean;
}

export interface TitleReviewState {
  scan: { running: boolean; done: number; total: number; current?: string; summary?: TitleScanSummary };
  apply?: { running: boolean; done: number; total: number; current?: string };
  review: TitleReviewItem[];
}

export interface FranchiseMember {
  path: string;
  tmdbId: number;
  title: string;
  year?: string;
  posterUrl?: string;
}

export interface FranchiseSuggestion {
  id: string;
  /** Stable signature used to remember dismissed suggestions across scans. */
  key: string;
  name: string;
  source: "tmdb" | "llm";
  tmdbCollectionId?: number;
  /** Number of released movies in the TMDB collection when known (for "3 of 4 in library"). */
  totalInCollection?: number;
  order?: "release" | "chronological";
  reason?: string;
  members: FranchiseMember[];
}

export interface FranchiseScanSummary {
  checked: number;
  found: number;
  tmdbGroups: number;
  llmGroups: number;
  llmUsed: boolean;
  /** Set when TMDB grouping succeeded but the local LLM was offline or skipped. */
  llmNote?: string;
  failed: number;
  cancelled: boolean;
}

export interface FranchiseReviewState {
  scan: { running: boolean; done: number; total: number; current?: string; summary?: FranchiseScanSummary };
  review: FranchiseSuggestion[];
}

export interface FolderCollectionPart {
  tmdbId: number;
  title: string;
  originalTitle?: string;
  year: string;
  releaseDate?: string;
  posterUrl?: string;
  backdropUrl?: string;
  overview?: string;
  voteAverage?: number;
}

export interface FolderCollectionDetails {
  tmdbCollectionId: number;
  name: string;
  overview?: string;
  backdropUrl?: string;
  parts: FolderCollectionPart[];
}

export interface PlayMovieOptions {
  /** Start from the saved position without asking (Continue Watching). */
  resume?: boolean;
}

export interface PlayResponse {
  ok: boolean;
  cancelled?: boolean;
  url?: string;
  streamBase?: string;
  file?: LibraryFilePayload;
  probing?: boolean;
  error?: string;
  missing?: boolean;
  path?: string;
}

export interface StreamEnsureResponse {
  ok: boolean;
  streamBase?: string;
  url?: string;
  error?: string;
}

export interface CacheRemoveResponse {
  ok: boolean;
  removed?: boolean;
  path?: string;
  error?: string;
}

export interface ArchiveResponse {
  ok: boolean;
  path?: string;
  archived?: boolean;
  override?: MovieOverride | null;
  error?: string;
}

export interface FavoriteResponse {
  ok: boolean;
  path?: string;
  favorite?: boolean;
  override?: MovieOverride | null;
  error?: string;
}

export interface MediaClassificationEntry {
  path: string;
  /** null clears the manual choice so detection applies again. */
  media: MediaClassification | null;
}

export interface MediaClassificationResponse {
  ok: boolean;
  /** The updated files, with their resolved episode identity and show art. */
  files?: LibraryFilePayload[];
  error?: string;
}

export interface DeleteResponse {
  ok: boolean;
  path?: string;
  permanent?: boolean;
  alreadyMissing?: boolean;
  source?: LibrarySource;
  trashedLocal?: boolean;
  error?: string;
}

/** One file or folder in the encrypted cloud remote, as listed by the Cloud Storage page. */
export interface StorageEntry {
  /** The storage's own file ID, when it has one. */
  id?: string;
  path: string;
  name: string;
  size: number;
  modTime: string;
  isDir: boolean;
  /** An upload or clean-swap working file (`.lumex-ingest-*.partial`, `.lumex-clean-*`). */
  lumexTemp: boolean;
}

export interface StorageListResponse {
  ok: boolean;
  entries?: StorageEntry[];
  error?: string;
}

export interface StorageDeleteResult {
  path: string;
  ok: boolean;
  isDir?: boolean;
  alreadyMissing?: boolean;
  error?: string;
}

export interface StorageDeleteResponse {
  ok: boolean;
  results: StorageDeleteResult[];
  /** Every file path that no longer exists in cloud storage, including files inside deleted folders. */
  removedFiles: string[];
  error?: string;
}

export interface AddLocalMoviesRequest {
  paths: string[];
}

export interface AddLocalMoviesResponse {
  ok: boolean;
  added?: number;
  updated?: number;
  skipped?: number;
  files?: LibraryFilePayload[];
  error?: string;
}

export interface CopyUrlRequest {
  url: string;
  filename?: string;
  dest?: string;
  cookie?: string;
  /** App library folder (sidebar collection) to add the finished movie to. */
  folderId?: string;
  /** Run the direct-URL transfer on the connected Remote Host instead of this computer. */
  onRemoteHost?: boolean;
}

export interface UploadFilesRequest {
  paths: string[];
  dest?: string;
  move?: boolean;
  folderId?: string;
}

export interface SourceRemoteFile {
  path: string;
  name: string;
  size: number;
  modTime: string;
}

export interface ImportCloudRequest {
  sourceRemote: string;
  paths: string[];
  dest?: string;
  removeSource?: boolean;
  folderId?: string;
}

export interface RenameRequest {
  path: string;
  newName?: string;
  clearDisplay?: boolean;
  displayTitle?: string;
  displayYear?: string;
  posterUrl?: string;
  clearPoster?: boolean;
}

export interface RenameResponse {
  ok: boolean;
  path?: string;
  name?: string;
  localPath?: string;
  override?: MovieOverride | null;
  posterKey?: string;
  poster?: string | null;
  posterPending?: boolean;
  originalTitle?: string;
  error?: string;
}

export interface AppInfo {
  version: string;
  platform: NodeJS.Platform;
  isPackaged: boolean;
  dataDir: string;
  remote: string;
  driveRemote: string;
  rcloneBin: string | null;
  mpvBin: string | null;
  ffprobeBin: string | null;
  hasTmdbKey: boolean;
}

export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "error"
  | "unsupported";

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  latestVersion?: string | null;
  percent?: number | null;
  canAutoInstall?: boolean;
  releaseUrl?: string;
  message?: string | null;
  manual?: boolean;
}

export interface HdrPromptOptions {
  type: "info" | "warning";
  title: string;
  message: string;
  detail: string;
  format: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
}

export interface HdrPrompt extends HdrPromptOptions {
  id: string;
}

export interface ActivePlayback {
  id: string;
  path: string;
  title: string;
  status: "opening" | "playing" | "paused";
  positionSec: number;
  durationSec: number | null;
  controllable: boolean;
  /** The intro and credits markers in effect for this movie (manual over detected). */
  markers?: ResolvedPlaybackMarkers;
}

export interface ResolvedPlaybackMarkers extends SkipMarkers {
  introSource?: "manual" | "chapters";
  creditsSource?: "manual" | "chapters";
}

/**
 * finish: stop and mark the movie watched when credits were reached. skip-credits: open the
 * in-player Up Next row now. mark-intro-end / mark-credits-start: set a manual marker at the
 * current position.
 */
export type PlaybackAction = "toggle-pause" | "stop" | "seek" | "focus" | "finish" | "skip-credits"
  | "mark-intro-end" | "mark-credits-start";

export type DlnaShareMode = "all" | "cleaned-only" | "selected" | "single-movie";
export type DlnaStopReason = "user" | "idle" | "network-changed" | "error";
export type DlnaDeviceDecision = "allow-once" | "remember" | "block" | "remove";

export interface DlnaAllowedDevice {
  ip: string;
  /** Hardware address seen when approved (lowercase, colon-separated). Absent for approvals saved before MAC binding. */
  mac?: string;
  label?: string;
  userAgent?: string;
  addedAt: string;
}

export interface DlnaBlockedDevice {
  ip: string;
  mac?: string;
  label?: string;
  userAgent?: string;
  blockedAt: string;
}

export interface DlnaPendingDevice {
  ip: string;
  /** From the host's ARP cache; absent when unknown. */
  mac?: string;
  /** This IP was approved for a different hardware address. */
  macChanged?: boolean;
  userAgent?: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface DlnaSettings {
  name: string;
  requireApproval: boolean;
  cleanedOnly: boolean;
  selectedOnly?: boolean;
  selectedPaths?: string[];
  idleTimeoutMinutes: number;
  maxBitrateMbps?: number;
  maxResolution?: 0 | 720 | 1080;
  startAtSeconds?: number;
  resumeFromProgress?: boolean;
  /** Transcode to burn in a forced/default PGS, VobSub or DVB subtitle when the TV gets no text one. Default on. */
  burnImageSubtitles?: boolean;
  allowedIps: DlnaAllowedDevice[];
  blockedIps: DlnaBlockedDevice[];
}

export interface DlnaStartOptions {
  name?: string;
  cleanedOnly?: boolean;
  selectedOnly?: boolean;
  selectedPaths?: string[];
  singleMoviePath?: string;
  singleMovieTitle?: string;
  idleTimeoutMinutes?: number;
  requireApproval?: boolean;
  maxBitrateMbps?: number;
  maxResolution?: 0 | 720 | 1080;
  startAtSeconds?: number;
  resumeFromProgress?: boolean;
  targetIp?: string;
}

export interface DlnaState {
  status: "stopped" | "starting" | "running" | "stopping";
  name: string;
  error?: string;
  lanIp?: string;
  port?: number;
  mode?: DlnaShareMode;
  singleMoviePath?: string;
  singleMovieTitle?: string;
  requireApproval?: boolean;
  pendingDevices?: DlnaPendingDevice[];
  allowedIps?: DlnaAllowedDevice[];
  sessionAllowedIps?: string[];
  blockedIps?: DlnaBlockedDevice[];
  idleTimeoutMinutes?: number;
  maxBitrateMbps?: number;
  maxResolution?: 0 | 720 | 1080;
  startAtSeconds?: number;
  resumeFromProgress?: boolean;
  targetIp?: string;
  activeStreams?: number;
  stopReason?: DlnaStopReason;
}

export type SharingSource = "dlna";
/** direct = original bytes, remux = repackaged (e.g. MKV to HLS), transcode = re-encoded video. */
export type SharingDelivery = "direct" | "remux" | "transcode";

/** One connected DLNA renderer, keyed by IP. */
export interface SharingActivityClient {
  source: SharingSource;
  key: string;
  ip?: string;
  userAgent?: string;
  /** Streaming now or made a request in the last minute. */
  online: boolean;
  firstSeenAt?: number; // epoch ms, this sharing session
  lastSeenAt?: number;
  activeStreams: number;
  streamingSince?: number;
  bytesSent: number;
  /** Averaged over the last few seconds. */
  bitsPerSecond: number;
  /** Library path of what it is (or last was) streaming. */
  relPath?: string;
  delivery?: SharingDelivery;
}

export interface BrowserViewerStream {
  /** Name of the device watching, when it is on the home network. */
  deviceName?: string;
  playbackId: string;
  sessionId: string;
  movieId: string;
  relPath?: string;
  title?: string;
  /** Loaded ahead by a movie page or Home; nobody has pressed Play. It still holds a stream slot. */
  preloading?: boolean;
  delivery: SharingDelivery;
  quality?: string;
  videoCodec?: string;
  audioFormat?: string;
  resolution?: string;
  startedAt: number;
  lastActivityAt: number;
  openRanges: number;
  requests: number;
  bytesSent: number;
  sourceBytes: number;
  bitsPerSecond: number;
  positionSec?: number;
  durationSec?: number;
  status?: "playing" | "paused" | "ended";
  bufferedBytes?: number;
}

export interface BrowserViewerActivity {
  enabled: boolean;
  publicUrl?: string;
  streams: BrowserViewerStream[];
  limits: { maxStreams: number; maxTranscodes: number };
  totals: {
    activeStreams: number;
    activeTranscodes: number;
    openRanges: number;
    bitsPerSecond: number;
    sourceBitsPerSecond: number;
    bytesSent: number;
    sourceBytes: number;
    requests: number;
    rejectedBusy: number;
  };
}

export interface SharingActivity {
  generatedAt: number;
  dlnaRunning: boolean;
  totals: { activeStreams: number; bitsPerSecond: number; bytesSent: number; clientsOnline: number };
  clients: SharingActivityClient[];
  browser?: BrowserViewerActivity;
  /** Video conversions running now and allowed at once, for browsers and TVs together. Browsers alone get at most browserMax, DLNA dlnaMax. */
  conversions?: { active: number; max: number; browserMax: number; dlnaMax: number };
}

/** Disk budgets offered for the Web Share host cache; 0 (off) is the default. */
export const HOST_CACHE_SIZES_GB = [10, 25, 50, 100] as const;

export interface HostCacheStatus {
  /** Configured budget in GiB; 0 when off. */
  sizeGb: number;
  usedBytes: number;
  /** Shared Drive movies whose seek index and opening are on disk. */
  readyMovies: number;
  totalMovies: number;
  /** False until sharing has opened the cache. */
  active: boolean;
  filling: boolean;
  error?: string;
}

/** Whether the owner's other computers may control sharing on this one. */
export interface RemoteControlStatus {
  /** False until cloud sync is set up, which carries the control. */
  available: boolean;
  allowed: boolean;
  /** Why other computers cannot see this one right now. */
  problem?: string;
}

export type WebShareManagementErrorCode =
  | "key_missing"
  | "key_unreadable"
  | "key_invalid"
  | "gateway_unreachable"
  | "unauthorized"
  | "weak_password"
  | "busy"
  | "bad_request"
  | "not_found"
  | "unavailable";

export interface WebShareGatewaySession {
  sessionId: string;
  deviceId: string | null;
  createdAtMs: number;
  lastActiveAtMs: number;
  expiresAtMs: number;
  absoluteExpiresAtMs: number;
}

export interface WebShareGatewayDevice {
  deviceId: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  /** Null for a Lumex desktop app: it stays remembered until revoked. */
  expiresAtMs: number | null;
  /** "app" for a Lumex desktop app, "browser" (or absent, older gateway) for a browser. */
  kind?: "browser" | "app";
  /** Computer name a desktop app reported when it signed in. */
  name?: string;
}

/** Browser streaming on the home network. It needs only Lumex: no domain, gateway or password. */
export interface HomeShareState {
  /** "waiting": on, but paused until this computer is back on its home network. */
  status: "off" | "starting" | "on" | "waiting";
  error?: string;
  /** What to type on another device, such as "http://lumex.local:47100". */
  url?: string;
  /** The same with this computer's IP address, for devices that can't open `.local` names. */
  ipUrl?: string;
  code?: string;
  codeExpiresInMs?: number;
  /** Too many wrong guesses: a new code must be asked for. */
  codeLocked?: boolean;
  qr?: { size: number; path: string };
  devices: { deviceId: string; name: string; watching: boolean; lastSeenAt?: number }[];
  /** The same movies through Tailscale, for watching away from home. */
  tailscale: {
    on: boolean;
    /** Tailscale is connected on this computer. */
    available: boolean;
    /** Set while it is reachable. A device that connects here is remembered separately from home. */
    url?: string;
    qr?: HomeShareState["qr"];
    error?: string;
  };
}

/** Hosting the owner's own domain from this computer, where Lumex can set it up by itself (Mac). */
export interface DomainSetupState {
  supported: boolean;
  installed: boolean;
  /** This version of Lumex comes with newer service files than the installed ones. */
  outdated: boolean;
  /** What is happening right now, while setting up or removing. */
  step?: string;
  /** Lumex starts sharing when the user signs in to this computer. */
  startsAtLogin: boolean;
}

export interface DomainSetupInput {
  domain?: string;
  /** Cloudflare API token with Zone DNS edit. Left out to keep the saved one. */
  token?: string;
  /** Viewer password. Left out to keep the current one. */
  password?: string;
  /** Who can open it. Left out to keep the current choice; a new domain starts with Tailscale only. */
  accessMode?: BrowserAccessMode;
}

export interface DomainSetupResult {
  ok: boolean;
  /** An error, or on success something the user should still know. */
  message?: string;
  /** A repair that lacks the saved address or token: ask for them. */
  needsDetails?: boolean;
  state: DomainSetupState;
}

/** Who can reach browser streaming: only devices on the owner's Tailscale network, or anyone with the password. */
export type BrowserAccessMode = "tailscale" | "public";

export interface WebShareManagementState {
  viewerEnabled: boolean;
  gateway: {
    reachable: boolean;
    passwordConfigured: boolean;
    sessionCount: number;
    deviceCount: number;
    /** Missing when the gateway is offline or too old to limit access, which means it is open to the internet. */
    accessMode?: BrowserAccessMode;
    /** The web address's hostname. */
    host?: string;
    error?: WebShareManagementErrorCode;
    message?: string;
  };
  sessions: WebShareGatewaySession[];
  devices: WebShareGatewayDevice[];
}

export interface WebShareManagementActionResult {
  ok: boolean;
  revoked?: boolean;
  error?: WebShareManagementErrorCode;
  reason?: string;
  message?: string;
  state?: WebShareManagementState;
}

export interface DriveActivity {
  readPerSecond: number;
  uploadPerSecond: number;
  read24h: number;
  upload24h: number;
}

export type SetupRcloneSource = "bundled" | "system" | "custom";

export interface SetupRcloneInfo {
  found: boolean;
  path: string | null;
  source: SetupRcloneSource | null;
  version: string | null;
  platform: string;
  error?: string;
}

export type SetupRemoteTestKind =
  | "ok" | "no-rclone" | "remote-missing" | "base-missing" | "not-crypt" | "config-encrypted" | "directory-missing"
  | "auth" | "permission" | "rate-limit" | "decrypt" | "network" | "timeout" | "unknown";

export interface SetupRemoteInfo {
  remoteName: string;
  exists: boolean;
  type: string | null;
  isCrypt: boolean;
  /** Every configured remote as `name:` with its backend type; never any config values. */
  remotes: Array<{ name: string; type: string | null }>;
  error?: string;
  errorKind?: SetupRemoteTestKind;
}

export interface SetupRemoteTest {
  ok: boolean;
  kind: SetupRemoteTestKind;
  message: string;
  hint: string;
  commands: string[];
  /** Short, secret-masked tail of rclone's error output. */
  detail: string;
  entries?: number;
  elapsedMs?: number;
}

export interface SetupState {
  shouldShow: boolean;
  completed: boolean;
  completedAt: string | null;
  remoteName: string;
  platform: string;
}

export interface TmdbKeyStatus {
  configured: boolean;
  /** "environment" is TMDB_API_KEY, which wins over a saved key. */
  source: "environment" | "saved" | null;
  /** A key is saved in the app, even if the environment wins or it cannot be read. */
  saved: boolean;
  /** The saved key cannot be decrypted on this computer and has to be entered again. */
  unreadable: boolean;
}
export type TmdbKeyFailure = "invalid" | "wrong-key" | "unreachable" | "environment" | "encryption-unavailable" | "not-saved";
export type TmdbKeyResult =
  | { ok: true; status: TmdbKeyStatus }
  | { ok: false; reason: TmdbKeyFailure; error: string; status: TmdbKeyStatus };

export interface SyncConnectionStatus {
  /** The cloudSync Lab. */
  enabled: boolean;
  configured: boolean;
  /** Environment variables win over the saved connection, which wins over a hand-written file. */
  source: "environment" | "saved" | "file" | null;
  url: string;
  saved: boolean;
  problem: string | null;
}
export type SyncConnectionFailure =
  | "invalid" | "unreachable" | "wrong-token" | "not-lumex" | "server-error"
  | "lab-disabled" | "environment" | "restart-first" | "encryption-unavailable" | "not-saved";
export type SyncTestResult = { ok: true } | { ok: false; reason: SyncConnectionFailure; error: string };
export type SyncConnectionResult =
  | { ok: true; status: SyncConnectionStatus }
  | { ok: false; reason: SyncConnectionFailure; error: string; status: SyncConnectionStatus };

export interface CloudRemoteStatus {
  /** Remote names without the colon. `next` is used from the next start. */
  current: string;
  next: string;
  source: "environment" | "saved" | "default";
  restartRequired: boolean;
}
export interface CloudRemoteList {
  ok: boolean;
  /** Encrypted remotes the user can choose. */
  remotes: string[];
  /** Encrypted remotes whose names Lumex cannot use. */
  unsupported: string[];
  status: CloudRemoteStatus;
  error?: string;
  errorKind?: SetupRemoteTestKind;
}
export type CloudRemoteFailure = "invalid" | "not-found" | "rclone" | "environment" | "sync-connected" | "not-saved";
export type CloudRemoteResult =
  | { ok: true; status: CloudRemoteStatus }
  | { ok: false; reason: CloudRemoteFailure; error: string; status: CloudRemoteStatus };

export interface LumexBridge {
  getDlnaState: () => Promise<DlnaState>;
  setDlnaRunning: (running: boolean, options?: string | DlnaStartOptions) => Promise<void>;
  onDlnaState: (cb: (state: DlnaState) => void) => () => void;
  /** `connecting`: the Sharing page is open and should show a code for a new device. */
  getHomeShare: (connecting: boolean) => Promise<HomeShareState>;
  setHomeShareEnabled: (enabled: boolean) => Promise<HomeShareState>;
  setHomeShareTailscale: (on: boolean) => Promise<HomeShareState>;
  newHomeShareCode: () => Promise<HomeShareState>;
  removeHomeShareDevice: (deviceId: string) => Promise<HomeShareState>;
  getWebShareManagementState: () => Promise<WebShareManagementState>;
  getDomainSetup: () => Promise<DomainSetupState>;
  /** Sets up, repairs or updates the domain's services. The system asks for an administrator password. */
  setUpDomain: (input: DomainSetupInput) => Promise<DomainSetupResult>;
  removeDomain: () => Promise<DomainSetupResult>;
  setDomainStartsAtLogin: (on: boolean) => Promise<DomainSetupResult>;
  setWebShareViewerEnabled: (enabled: boolean) => Promise<WebShareManagementActionResult>;
  onWebShareViewerChanged: (cb: (enabled: boolean) => void) => () => void;
  /** `message` on success is a warning: access changed, but the web address did not follow. */
  setWebShareAccessMode: (mode: BrowserAccessMode) => Promise<WebShareManagementActionResult>;
  setWebSharePassword: (password: string) => Promise<WebShareManagementActionResult>;
  revokeWebShareSession: (sessionId: string) => Promise<WebShareManagementActionResult>;
  revokeWebShareRememberedDevice: (deviceId: string) => Promise<WebShareManagementActionResult>;
  revokeAllWebShareSessions: () => Promise<WebShareManagementActionResult>;
  getWebShareHostCache: () => Promise<HostCacheStatus>;
  setWebShareHostCache: (sizeGb: number) => Promise<HostCacheStatus>;
  /** Limits for this computer. Waits for the encoder check the first time (a few seconds at most). */
  getPerformanceSettings: () => Promise<PerformanceStatus>;
  /** Saves the given fields. Rejects a value of the wrong kind; numbers are moved into range. */
  setPerformanceSettings: (patch: Partial<PerformanceSettings>) => Promise<PerformanceStatus>;
  getRemoteControl: () => Promise<RemoteControlStatus>;
  /** What the owner's other computers that allow it are sharing. */
  getRemoteSharing: () => Promise<RemoteHostSharing[]>;
  setRemoteControlAllowed: (allowed: boolean) => Promise<RemoteControlStatus>;
  stopWebShareBrowserStream: (playbackId: string) => Promise<{ ok: boolean; stopped?: boolean; error?: string; message?: string }>;
  getSharingActivity: () => Promise<SharingActivity>;
  getDlnaSettings: () => Promise<DlnaSettings>;
  updateDlnaSettings: (patch: Partial<DlnaSettings>) => Promise<DlnaSettings>;
  respondDlnaDevice: (ip: string, decision: DlnaDeviceDecision, label?: string) => Promise<DlnaState>;
  onPlaybackOpening: (cb: (path: string) => void) => () => void;
  onNavigateBack: (cb: () => void) => void;
  createFolder: (name: string) => Promise<FolderResponse>;
  renameFolder: (id: string, name: string) => Promise<FolderResponse>;
  deleteFolder: (id: string) => Promise<FolderResponse>;
  restoreFolder: (name: string, paths: string[], kind?: FolderKind) => Promise<FolderResponse>;
  setFolderMembership: (id: string, path: string, included: boolean) => Promise<FolderResponse>;
  getActivePlayback: () => Promise<ActivePlayback[]>;
  controlPlayback: (id: string, action: PlaybackAction, positionSec?: number) => Promise<{ ok: boolean; error?: string }>;
  onHdrPrompt: (cb: (prompt: HdrPrompt) => void) => () => void;
  respondHdrPrompt: (id: string, choice: number) => void;
  setPreferences: (patch: Preferences, seed?: boolean) => Promise<Preferences>;
  getCloudState: () => Promise<{ preferences: Preferences; folders: MovieFolders; folderRemotePaths?: Record<string, string>; progress: Record<string, MovieProgress>; history: WatchHistoryItem[]; sync: SyncStatus; watchlistCount?: number }>;
  setMovieWatched: (path: string, watched: boolean) => Promise<{ ok: boolean; progress?: MovieProgress; error?: string }>;
  resetMovieProgress: (path: string) => Promise<{ ok: boolean; progress?: MovieProgress; error?: string }>;
  syncNow: () => Promise<void>;
  onCloudState: (cb: (change: { reload: boolean; progress?: Record<string, MovieProgress | null>; watchlistChanged?: boolean }) => void) => () => void;
  getAppInfo: () => Promise<AppInfo>;
  getLabsSettings: () => Promise<LabsState>;
  updateLabsSettings: (patch: Partial<LabsSettings>) => Promise<LabsState>;
  setAllLabsEnabled: (enabled: boolean) => Promise<LabsState>;
  onLabsChanged: (cb: (state: LabsState) => void) => () => void;
  onTitlebarHover: (cb: (hovered: boolean) => void) => () => void;
  getRemoteHostState: () => Promise<RemoteHostState>;
  connectRemoteHost: (req: RemoteHostConnectRequest) => Promise<RemoteHostActionResponse>;
  disconnectRemoteHost: () => Promise<RemoteHostActionResponse>;
  testRemoteHost: () => Promise<RemoteHostActionResponse>;
  connectSavedRemoteHost: (url: string) => Promise<RemoteHostActionResponse>;
  forgetRemoteHost: (url: string) => Promise<RemoteHostActionResponse>;
  setRemoteHostAuto: (change: Partial<Pick<RemoteHostAuto, "enabled" | "wake" | "order">>) => Promise<RemoteHostState>;
  onRemoteHostState: (cb: (state: RemoteHostState) => void) => () => void;
  getLibrary: () => Promise<LibraryResponse>;
  syncDrive: () => Promise<LibraryResponse>;
  getMeta: () => Promise<MetaResponse>;
  reprobeMovie: (relPath: string) => Promise<{ ok: boolean; probing?: boolean; cacheKey?: string; error?: string }>;
  getPosters: () => Promise<PostersResponse>;
  searchPosters: (query: string, year?: string) => Promise<{ results: PosterSearchResult[]; error?: string }>;
  searchTmdbMovies: (query: string) => Promise<{ results: TmdbMovieResult[]; error?: string }>;
  searchTmdbShows: (query: string) => Promise<{ results: TmdbShowResult[]; error?: string }>;
  getTmdbImdbId: (tmdbId: number) => Promise<string>;
  getDiscoverSettings: () => Promise<DiscoverSettings>;
  updateDiscoverSettings: (patch: { enabled?: boolean }) => Promise<{ ok: boolean; settings?: DiscoverSettings; error?: string }>;
  getDiscoverSuggestions: (opts?: { refresh?: boolean }) => Promise<DiscoverResponse>;
  getSimilarMovies: (tmdbId: number) => Promise<{ ok: boolean; items: DiscoverSuggestion[]; error?: string }>;
  getDiscoverFeedback: () => Promise<DiscoverFeedbackState>;
  setDiscoverFeedback: (req: DiscoverFeedbackRequest) => Promise<{ ok: boolean; feedback?: DiscoverFeedbackState; error?: string }>;
  clearDiscoverFeedback: (tmdbId: number) => Promise<{ ok: boolean; feedback?: DiscoverFeedbackState; error?: string }>;
  getWatchlist: () => Promise<WatchlistResponse>;
  addToWatchlist: (req: WatchlistAddRequest) => Promise<WatchlistResponse & { item?: WatchlistEntryView }>;
  removeFromWatchlist: (id: string) => Promise<WatchlistResponse>;
  reorderWatchlist: (orderedIds: string[]) => Promise<WatchlistResponse>;
  /** browseOnly: a movie the user does not own; its description is never saved to disk or the shared cache. */
  getMovieDescription: (title: string, year: string, posterUrl?: string, browseOnly?: boolean, moviePath?: string) => Promise<MovieDescription | null>;
  /** TMDB TV description and art for a show page; null when unknown or without a TMDB key. */
  getShowDescription: (show: string, year?: string, browseOnly?: boolean) => Promise<MovieDescription | null>;
  /** Every regular season and episode TMDB lists for a show; null when unknown, offline or without a TMDB key. */
  getShowEpisodes: (show: string, year?: string, browseOnly?: boolean) => Promise<ShowEpisodeGuide | null>;
  /** Shows added from TMDB on this device, with or without episode files. */
  getAddedShows: () => Promise<AddedShow[]>;
  setShowAdded: (show: Pick<AddedShow, "tmdbId" | "title" | "year" | "posterUrl">, added: boolean) => Promise<{ ok: boolean; shows?: AddedShow[]; error?: string }>;
  /** Sets or clears the manual movie/episode classification for up to 2000 files at once. */
  setMediaClassification: (entries: MediaClassificationEntry[]) => Promise<MediaClassificationResponse>;
  getImdbRating: (titleId: string, browseOnly?: boolean) => Promise<number | null>;
  getSpace: (refresh?: boolean) => Promise<SpaceInfo>;
  getJobs: () => Promise<Record<string, TransferJob>>;
  getDriveActivity: () => Promise<DriveActivity>;
  playMovie: (relPath: string, opts?: PlayMovieOptions) => Promise<PlayResponse>;
  ensureStream: (relPath?: string) => Promise<StreamEnsureResponse>;
  /** Starts the local stream server ahead of a likely Drive play. Requests no movie data. */
  prewarmStream: () => Promise<void>;
  /** Proactively prefetches a Drive movie's header, index, and bounded start/resume window into RAM; "peek" leaves out the window at the start. */
  prefetchMovie: (relPath: string, reason?: "page" | "hover" | "peek") => Promise<void>;
  /** Cancels an in-flight speculative prefetch (e.g. when quickly leaving a movie page). */
  cancelMoviePrefetch: (relPath?: string) => Promise<void>;
  /** Schedules sequential one-shot RAM pre-warming for top Continue Watching Drive movies. */
  prefetchContinueWatching: () => Promise<void>;
  /** Passive single-stream Drive speed from recent prefetch fills; null until measured. */
  getDriveThroughput: () => Promise<{ bitsPerSecond: number; samples: number; measuredAt: number } | null>;
  removeFromCache: (relPath: string) => Promise<CacheRemoveResponse>;
  archiveMovie: (relPath: string, archived: boolean) => Promise<ArchiveResponse>;
  setMovieFavorite: (relPath: string, favorite: boolean) => Promise<FavoriteResponse>;
  /** The viewer's saved intro/credits markers for a movie, as stored now (also those set from the player). */
  getMovieMarkers: (relPath: string) => Promise<SkipMarkers | null>;
  /** Saves the viewer's intro/credits markers for a movie (null clears them); they sync with its override. */
  setMovieMarkers: (relPath: string, markers: SkipMarkers | null) => Promise<{ ok: boolean; path?: string; override?: MovieOverride | null; error?: string }>;
  deleteMovie: (relPath: string, permanent?: boolean) => Promise<DeleteResponse>;
  listStorage: () => Promise<StorageListResponse>;
  deleteStorage: (paths: string[], permanent?: boolean) => Promise<StorageDeleteResponse>;
  cleanMovie: (relPath: string) => Promise<{ ok: boolean; jobId?: string; error?: string }>;
  getMediaAiStatus: () => Promise<MediaAiStatus>;
  /** An empty address goes back to the default. */
  setMediaAiUrl: (url: string) => Promise<{ ok: boolean; error?: string }>;
  getTrackLanguages: () => Promise<TrackLanguagesState>;
  setTrackLanguages: (patch: Partial<TrackLanguages>) => Promise<{ ok: boolean; error?: string }>;
  getTrackReview: () => Promise<TrackReviewState>;
  /** Checks one movie, or every cloud movie. */
  scanTracks: (relPath?: string) => Promise<{ ok: boolean; error?: string }>;
  cancelTrackScan: () => Promise<{ ok: boolean }>;
  getTrackSnippet: (id: string, type: "audio" | "sub", ordinal: number, index: number) => Promise<Uint8Array | null>;
  decideTrack: (id: string, type: "audio" | "sub", ordinal: number, decision: TrackDecision | null) => Promise<{ ok: boolean; error?: string }>;
  /** Converts and uploads the saved subtitles in this language, or deletes them. */
  decideSubtitle: (id: string, decision: TrackDecision) => Promise<{ ok: boolean; error?: string }>;
  /** Reads one cloud movie's picture subtitles and saves them as text files next to it. Answers once it has started. */
  convertPictureSubtitles: (relPath: string) => Promise<{ ok: boolean; error?: string }>;
  dismissTrackReview: (id: string) => Promise<{ ok: boolean; error?: string }>;
  applyTrackReview: (id: string) => Promise<{ ok: boolean; error?: string }>;
  /** Cleans one ready movie, or all of them. */
  cleanReadyTracks: (relPath?: string) => Promise<{ ok: boolean; queued: number; error?: string }>;
  getTitleReview: () => Promise<TitleReviewState>;
  /** Scans messy/unmatched filenames using TMDB and the local text LLM. */
  scanMessyTitles: (relPath?: string | string[]) => Promise<{ ok: boolean; error?: string }>;
  cancelTitleScan: () => Promise<{ ok: boolean }>;
  /** Renames a file to the confirmed standardized name and clears redundant overrides. */
  applyTitleReview: (id: string, tmdbId?: number) => Promise<{ ok: boolean; error?: string }>;
  /** Renames all high-confidence verified title suggestions in parallel. */
  applyAllVerifiedTitles: () => Promise<{ ok: boolean; applied: number; failed?: number; error?: string }>;
  dismissTitleReview: (id: string) => Promise<{ ok: boolean; error?: string }>;
  getFranchiseReview: () => Promise<FranchiseReviewState>;
  /** Scans owned movies for TMDB collections and optional local-LLM universes. */
  scanFranchises: () => Promise<{ ok: boolean; error?: string }>;
  cancelFranchiseScan: () => Promise<{ ok: boolean }>;
  /** Creates a real folder in movie-folders.json for a suggested franchise. */
  applyFranchise: (id: string) => Promise<{ ok: boolean; folderId?: string; folders?: MovieFolders; folderRemotePaths?: Record<string, string>; error?: string }>;
  /** Creates folders for all suggested franchises. */
  applyAllFranchises: () => Promise<{ ok: boolean; created: number; failed?: number; folders?: MovieFolders; folderRemotePaths?: Record<string, string>; error?: string }>;
  dismissFranchise: (id: string) => Promise<{ ok: boolean; error?: string }>;
  /** Loads TMDB collection backdrop, overview, and released parts for a folder page. */
  getFolderCollection: (folderId: string) => Promise<FolderCollectionDetails | null>;
  getSubtitleAppearance: () => Promise<{ scale: number; yellow: boolean; background: boolean } | undefined>;
  setSubtitleAppearance: (value: { scale: number; yellow: boolean; background: boolean }) => Promise<{ ok: boolean; error?: string }>;
  getVideoQuality: () => Promise<{ high: boolean }>;
  setVideoQuality: (high: boolean) => Promise<{ ok: boolean; error?: string }>;
  copyUrl: (req: CopyUrlRequest) => Promise<{ ok: boolean; jobId?: string; error?: string }>;
  downloadMovie: (relPath: string, choice?: DownloadQuality) => Promise<{ ok: boolean; cancelled?: boolean; jobId?: string; error?: string }>;
  uploadFiles: (req: UploadFilesRequest) => Promise<{ ok: boolean; jobIds?: string[]; error?: string }>;
  listSourceRemotes: () => Promise<{ ok: boolean; remotes?: string[]; error?: string }>;
  listSourceRemoteVideos: (sourceRemote: string, subpath?: string) => Promise<{ ok: boolean; files?: SourceRemoteFile[]; error?: string }>;
  importFromCloud: (req: ImportCloudRequest) => Promise<{ ok: boolean; jobIds?: string[]; error?: string }>;
  pickFilesToUpload: () => Promise<string[]>;
  addLocalMovies: (req: AddLocalMoviesRequest) => Promise<AddLocalMoviesResponse>;
  pickLocalFiles: () => Promise<string[]>;
  pickLocalFolder: () => Promise<string[]>;
  cancelJob: (jobId: string) => Promise<{ ok: boolean; status?: string; error?: string }>;
  setJobPaused: (jobId: string, paused: boolean) => Promise<{ ok: boolean; error?: string }>;
  dismissJob: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
  renameMovie: (req: RenameRequest) => Promise<RenameResponse>;
  copyText: (text: string) => Promise<{ ok: boolean }>;
  getSetupState: () => Promise<SetupState>;
  setupDetectRclone: () => Promise<SetupRcloneInfo>;
  setupCheckRemote: () => Promise<SetupRemoteInfo>;
  setupTestRemote: () => Promise<SetupRemoteTest>;
  setupFinish: (outcome: "skipped" | "local" | "cloud") => Promise<{ ok: boolean; error?: string }>;
  getTmdbKeyStatus: () => Promise<TmdbKeyStatus>;
  saveTmdbKey: (key: string) => Promise<TmdbKeyResult>;
  removeTmdbKey: () => Promise<TmdbKeyResult>;
  onTmdbKeyChanged: (cb: (status: TmdbKeyStatus) => void) => () => void;
  getSyncConnection: () => Promise<SyncConnectionStatus>;
  /** Without an argument, tests the connection in use. */
  testSyncConnection: (connection?: { url: string; token: string }) => Promise<SyncTestResult>;
  saveSyncConnection: (connection: { url: string; token: string }) => Promise<SyncConnectionResult>;
  removeSyncConnection: () => Promise<SyncConnectionResult>;
  listCloudRemotes: () => Promise<CloudRemoteList>;
  chooseCloudRemote: (name: string) => Promise<CloudRemoteResult>;
  openDataDir: () => Promise<{ ok: boolean }>;
  answerQuitPrompt: (choice: "keep" | "quit" | "background") => Promise<void>;
  onConfirmQuit: (cb: (request: { canBackground: boolean; hasTransfers: boolean; hasBrowserShare: boolean }) => void) => () => void;
  getUpdateState: () => Promise<UpdateState>;
  checkForUpdates: () => Promise<UpdateState>;
  downloadUpdate: () => Promise<{ ok: boolean; error?: string }>;
  installUpdate: () => Promise<{ ok: boolean; error?: string }>;
  openReleasePage: () => Promise<{ ok: boolean }>;
  getPathForFile?: (file: File) => string;
  onMenuAction: (cb: (action: string) => void) => () => void;
  onUpdateState: (cb: (state: UpdateState) => void) => () => void;
}

export interface OverlayTrack {
  id: number;
  type: "audio" | "sub";
  title?: string;
  lang?: string;
  codec?: string;
  channels?: string;
  selected?: boolean;
  default?: boolean;
  forced?: boolean;
  /** The codec profile, which tells Atmos and DTS-HD MA apart. The macOS player does not report it or the flags below. */
  profile?: string;
  commentary?: boolean;
  hearingImpaired?: boolean;
  visualImpaired?: boolean;
  /** Loaded from a separate file, such as a sidecar subtitle. */
  external?: boolean;
}

export type OverlayStats = Record<string, string | number | boolean | null>;
