import { watchMacWorkerMemory, MAC_WORKER_MEMORY_MIB, MAC_WORKER_CPU_PERCENT } from "./mac-worker-limits";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { pipeline } from "node:stream/promises";
import type { DlnaPendingDevice } from "../shared/types";
import { VIDEO_EXTS, utcNowIso } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import {
  buildDlnaRemuxSeekArgs,
  buildDlnaTranscodeArgs,
  canDecodeDlnaWithVideoToolbox,
  chooseDlnaBurnInSubtitle,
  detectDlnaVideoEncoder,
  dlnaBurnInCodecs,
  dlnaPassthroughReason,
  parseDlnaTimeSeekSeconds,
  probeDlnaMedia,
  selectDlnaTranscodeEncoder,
  shouldTranscodeForBitrate,
  shouldScaleDlnaVideo,
  type DlnaHwDecode,
  type DlnaMediaProbe,
  type DlnaSubtitleStream,
  dlnaAudioNeedsConversion,
} from "./dlna-transcode";
import {
  matroskaAppendedCues,
  matroskaCueForTime,
  matroskaCuesOffset,
  matroskaElementTotalSize,
  matroskaHeaderFeed,
  matroskaIndexLayout,
} from "./matroska";
import { liveGpuVideoPlan, liveVideoFromDlnaProbe, LiveGpuTranscode, prewarmLiveGpu, startDlnaGpuTranscode, type LiveGpuVideoPlan } from "./gpu-live";
import { HEADER_BYTES, assertVideoHeader } from "./media-safety";
import { isNvdecStartupError, launchNvdecWorker, reportNvdecStartupFailure, selectNvdecDecode, type NvdecSource } from "./nvdec";
import { sharingActivity, type SharingStreamHandle } from "./sharing-activity";
import { isLoopbackHttpUrl } from "./sandbox";
import { extractMatroskaSubtitle, indexedTextOrdinals, readMatroskaSubtitleIndex, type MatroskaSubtitleIndex, type RangeReader } from "./matroska-subtitles";
import { fetchPublicHttpsBuffer } from "./url-pipe";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "SUBSCRIBE", "UNSUBSCRIBE"]);
const ALLOWED_SUBTITLE_EXTS = new Set([".srt"]);
/** Embedded text subtitles of a shared movie, served as SRT: `/dlna-subs/<n>.srt?path=<movie>`. */
const DLNA_SUBTITLE_RE = /^\/dlna-subs\/(\d{1,3})\.srt$/;

export function dlnaSubtitleTrackUrl(baseUrl: string, relPath: string, ordinal: number): string {
  return `${baseUrl}/dlna-subs/${ordinal}.srt?path=${encodeURIComponent(relPath)}`;
}
const MAX_PENDING_DEVICES = 20;
const MAX_XML_REWRITE_BYTES = 10 * 1024 * 1024;
const SSDP_MULTICAST_ADDR = "239.255.255.250";
const SSDP_PORT = 1900;

const UPNP_CONTROL_PATHS = new Set([
  "/",
  "/rootDesc.xml",
  "/ctl",
  "/evt",
  "/ContentDirectory.xml",
  "/ConnectionManager.xml",
  "/AVTransport.xml",
]);

export function isRfc1918Ipv4(address: string): boolean {
  const parts = address.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

/**
 * Normalize a socket remoteAddress (including IPv4-mapped IPv6 ::ffff:192.168.x.x).
 * Returns the IPv4 string if it is RFC 1918 private or 127.0.0.1, otherwise null.
 */
export function normalizeClientIp(raw: string | undefined): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let ip = raw.trim();
  if (/^::ffff:/i.test(ip)) {
    ip = ip.slice(7);
  }
  if (ip === "127.0.0.1") return ip;
  if (isRfc1918Ipv4(ip)) return ip;
  return null;
}

/**
 * Validate and normalize a relative Drive media path.
 * Rejects traversal, control chars, dotfiles, and empty segments.
 */
export function sanitizeMediaRelPath(raw: string): string | null {
  if (typeof raw !== "string" || !raw || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(raw)) {
    return null;
  }
  const normalized = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return null;
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      return null;
    }
  }
  return normalized;
}

export function isAllowedDlnaMediaPath(relPath: string): { allowed: boolean; isVideo: boolean; isSubtitle: boolean } {
  const clean = sanitizeMediaRelPath(relPath);
  if (!clean) return { allowed: false, isVideo: false, isSubtitle: false };
  const ext = path.extname(clean).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return { allowed: true, isVideo: true, isSubtitle: false };
  if (ALLOWED_SUBTITLE_EXTS.has(ext)) return { allowed: true, isVideo: false, isSubtitle: true };
  return { allowed: false, isVideo: false, isSubtitle: false };
}

function isUpnpControlPath(pathname: string): boolean {
  if (UPNP_CONTROL_PATHS.has(pathname)) return true;
  if (pathname.startsWith("/static/")) {
    const clean = sanitizeMediaRelPath(pathname.slice("/static/".length));
    if (!clean) return false;
    const ext = path.extname(clean).toLowerCase();
    return ext === ".xml" || ext === ".png" || ext === ".jpg" || ext === ".jpeg";
  }
  return false;
}

/**
 * Extract the target media relative path from a DLNA HTTP request URL, if it is a media request.
 * Returns:
 * - { kind: "control" } for UPnP description/control/event/static endpoints
 * - { kind: "media", relPath } for media resource requests (/res?path=..., /res/<path>, or direct file path)
 * - { kind: "invalid" } for malformed URLs, traversal, dotfiles, or disallowed paths
 */
export function classifyDlnaRequest(rawUrl: string):
  | { kind: "control" }
  | { kind: "poster"; relPath: string }
  | { kind: "subtitle-track"; relPath: string; ordinal: number }
  | { kind: "media"; relPath: string; isVideo: boolean; isSubtitle: boolean }
  | { kind: "invalid"; reason: string } {
  if (typeof rawUrl !== "string" || !rawUrl) {
    return { kind: "invalid", reason: "Empty request URL" };
  }
  const rawPathPart = rawUrl.split("?")[0] || "";
  if (rawPathPart.includes("..") || /%2e%2e/i.test(rawPathPart) || rawPathPart.includes("\\")) {
    return { kind: "invalid", reason: "Path traversal rejected" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "http://localhost");
  } catch {
    return { kind: "invalid", reason: "Malformed request URL" };
  }

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { kind: "invalid", reason: "Malformed URL encoding" };
  }

  if (decodedPathname.includes("\0") || decodedPathname.includes("..")) {
    return { kind: "invalid", reason: "Path traversal rejected" };
  }

  if (isUpnpControlPath(decodedPathname)) {
    return { kind: "control" };
  }

  if (decodedPathname === "/dlna-poster") {
    const qPath = parsed.searchParams.get("path");
    if (!qPath) return { kind: "invalid", reason: "Missing poster path parameter" };
    const clean = sanitizeMediaRelPath(qPath);
    if (!clean) return { kind: "invalid", reason: "Disallowed or hidden poster path" };
    const check = isAllowedDlnaMediaPath(clean);
    if (!check.allowed || !check.isVideo) {
      return { kind: "invalid", reason: "Disallowed poster target" };
    }
    return { kind: "poster", relPath: clean };
  }

  const subtitleMatch = DLNA_SUBTITLE_RE.exec(decodedPathname);
  if (subtitleMatch) {
    const qPath = parsed.searchParams.get("path");
    const track = subtitleMatch[1];
    if (!qPath || Number(track) > 127) return { kind: "invalid", reason: "Invalid subtitle request" };
    const clean = sanitizeMediaRelPath(qPath);
    const check = clean ? isAllowedDlnaMediaPath(clean) : null;
    if (!clean || !check?.allowed || !check.isVideo) return { kind: "invalid", reason: "Disallowed subtitle target" };
    return { kind: "subtitle-track", relPath: clean, ordinal: Number(track) };
  }

  // rclone serves media at /r/<escaped path>. Keep legacy /res forms supported.
  let candidatePath: string | null = null;
  if (decodedPathname.startsWith("/r/")) {
    candidatePath = decodedPathname.slice("/r/".length);
  } else if (decodedPathname === "/res") {
    const qPath = parsed.searchParams.get("path");
    if (!qPath) return { kind: "invalid", reason: "Missing media path parameter" };
    candidatePath = qPath;
  } else if (decodedPathname.startsWith("/res/")) {
    candidatePath = decodedPathname.slice("/res/".length);
  } else {
    candidatePath = decodedPathname.replace(/^\/+/, "");
  }

  const clean = sanitizeMediaRelPath(candidatePath);
  if (!clean) {
    return { kind: "invalid", reason: "Disallowed or hidden media path" };
  }
  const check = isAllowedDlnaMediaPath(clean);
  if (!check.allowed) {
    return { kind: "invalid", reason: "Disallowed file extension" };
  }
  return { kind: "media", relPath: clean, isVideo: check.isVideo, isSubtitle: check.isSubtitle };
}

function isRangeStartingAtZero(rangeHeader: string | undefined): boolean {
  if (!rangeHeader) return true;
  const m = /^bytes\s*=\s*(\d+)\s*-/i.exec(rangeHeader.trim());
  if (!m) return true;
  return Number(m[1]) === 0;
}

export interface DlnaAccessPolicy {
  isRequireApproval: () => boolean;
  /**
   * `mac` is the client's hardware address from the ARP cache when `resolveMac` is set, or null when
   * it is unknown. An approval stored with a MAC only matches that MAC.
   */
  isAllowedIp: (ip: string, mac?: string | null) => boolean;
  isBlockedIp: (ip: string, mac?: string | null) => boolean;
  /** True when this IP was approved for a different MAC (the UI says the device changed). */
  isMacChanged?: (ip: string, mac: string | null) => boolean;
  /** Look up the client's MAC (cached ARP). Omit to decide on IP alone. */
  resolveMac?: (ip: string) => Promise<string | null>;
  onPendingDevice: (device: DlnaPendingDevice) => void;
  onActivity?: () => void;
  onActiveStreamsChange?: (count: number) => void;
}

export interface DlnaMediaDisplay {
  title: string;
  posterUrl?: string | null;
  /** Library metadata used to predict a transcode before the file is probed. */
  durationSec?: number | null;
  width?: number | null;
  height?: number | null;
  /** Library audio codec (ffprobe codec_name), used to predict an audio-only conversion at Browse time. */
  audioCodec?: string | null;
}

/** A Browse item served as a live MP4 stream (transcode or timepoint remux). */
export interface DlnaLiveStreamInfo {
  durationSec?: number;
}

/** Longest runtime assumed when a file's duration is unknown, giving a lower-bound bitrate. */
const MAX_ASSUMED_RUNTIME_SEC = 4 * 3600;

/** Bitrate from size and duration, or a lower bound (size over 4 hours) when the duration is unknown. */
export function estimateDlnaBitrateMbps(sizeBytes: number, durationSec: number): number {
  if (!(sizeBytes > 0)) return 0;
  return (sizeBytes * 8) / (durationSec > 0 ? durationSec : MAX_ASSUMED_RUNTIME_SEC) / 1_000_000;
}

function formatDidlDuration(totalSec: number): string {
  const ms = Math.max(0, Math.round(totalSec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const sec = Math.floor((ms % 60_000) / 1000);
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}

const MAX_POSTER_CACHE_ENTRIES = 256;
const MAX_POSTER_BYTES = 5 * 1024 * 1024;
const MAX_PROBE_CACHE_ENTRIES = 256;
const MAX_CONCURRENT_TRANSCODES = 2;
const TRANSCODE_FIRST_BYTE_TIMEOUT_MS = 30_000;

function escapeXmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

const XML_ENTITY_MAP: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#34;": '"',
  "&#x22;": '"',
  "&apos;": "'",
  "&#39;": "'",
  "&#x27;": "'",
  "&amp;": "&",
};

function unescapeXmlText(value: string): string {
  return value.replace(/&(?:lt|gt|quot|apos|amp|#34|#x22|#39|#x27);/gi, (entity) => {
    return XML_ENTITY_MAP[entity.toLowerCase()] ?? entity;
  });
}

function extractVideoRelPathFromRes(itemXml: string): string | null {
  const resRegex = /<res\b[^>]*>([\s\S]*?)<\/res>/gi;
  let match: RegExpExecArray | null;
  while ((match = resRegex.exec(itemXml)) !== null) {
    const rawHref = unescapeXmlText(match[1].trim());
    if (!rawHref) continue;
    try {
      const u = new URL(rawHref, "http://localhost");
      const classified = classifyDlnaRequest(`${u.pathname}${u.search}`);
      if (classified.kind === "media" && classified.isVideo) {
        return classified.relPath;
      }
    } catch {
      // Ignore malformed <res> URL
    }
  }
  return null;
}

const CAPTION_INDEX_WAIT_MS = 8_000;
const MAX_SUBTITLE_DOCUMENTS = 16;

/** rclone's URL path for a shared file (`/r/<escaped path>`). */
export function dlnaMediaUrlPath(relPath: string): string {
  return `/r/${relPath.split("/").map(encodeURIComponent).join("/")}`;
}

export type DlnaCaptionChoice = { kind: "embedded"; ordinal: number } | { kind: "sidecar"; url: string };

/**
 * The subtitle a TV shows by default (it gets only one): the movie's default text track, then a
 * sidecar .srt, then any full text track, then a forced one. Image tracks are never sent as SRT.
 */
export function chooseDlnaCaption(index: MatroskaSubtitleIndex | null, sidecarUrls: string[]): DlnaCaptionChoice | null {
  const readable = index ? indexedTextOrdinals(index) : new Set<number>();
  const text = index ? index.tracks.filter((t) => readable.has(t.ordinal)) : [];
  const preferred = text.find((t) => t.default && !t.forced);
  if (preferred) return { kind: "embedded", ordinal: preferred.ordinal };
  if (sidecarUrls.length) return { kind: "sidecar", url: sidecarUrls[0] };
  const full = text.find((t) => !t.forced) ?? text[0];
  return full ? { kind: "embedded", ordinal: full.ordinal } : null;
}

const LIVE_STREAM_DLNA_FEATURES = "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000";
const SRT_PROTOCOL_INFO = "http-get:*:text/srt:*";
const SEC_NAMESPACE = "http://www.sec.co.kr/";

/** Whether a DIDL-Lite `<res>` URL is a subtitle file rather than the movie. */
function isSubtitleResUrl(rawHref: string): boolean {
  try {
    const u = new URL(unescapeXmlText(rawHref.trim()), "http://localhost");
    if (DLNA_SUBTITLE_RE.test(u.pathname)) return true;
    const classified = classifyDlnaRequest(`${u.pathname}${u.search}`);
    return classified.kind === "media" && classified.isSubtitle;
  } catch {
    return false;
  }
}

/** Subtitles for one movie in a Browse result: extra resources and the one TVs show (CaptionInfo). */
export interface DlnaItemCaptions {
  /** Embedded tracks served as SRT by the proxy, added as `<res>` entries. */
  extraUrls: string[];
  /** The subtitle Samsung/LG TVs load (`sec:CaptionInfoEx`), if any. */
  captionUrl?: string;
}

export function rewriteDidlLiteXml(
  didlXml: string,
  baseUrl: string,
  resolveMediaDisplay?: (relPath: string) => DlnaMediaDisplay | null,
  isLiveStream?: (relPath: string, sizeBytes: number) => boolean | DlnaLiveStreamInfo,
  resolveCaptions?: (relPath: string, sidecarUrls: string[]) => DlnaItemCaptions | null,
): string {
  if (!resolveMediaDisplay && !isLiveStream && !resolveCaptions) return didlXml;
  let usesSecNamespace = false;
  const result = didlXml.replace(/<item\b[^>]*>[\s\S]*?<\/item>/gi, (itemXml) => {
    const relPath = extractVideoRelPathFromRes(itemXml);
    if (!relPath) return itemXml;
    const display = resolveMediaDisplay ? resolveMediaDisplay(relPath) : null;
    const sizeBytes = Number(/<res\b[^>]*\ssize="(\d+)"/i.exec(itemXml)?.[1] ?? 0);
    const liveResult = isLiveStream ? isLiveStream(relPath, sizeBytes) : false;
    const live = Boolean(liveResult);
    const liveDurationSec = typeof liveResult === "object" ? liveResult.durationSec : undefined;
    // rclone lists sidecar .srt files as extra resources of the movie (with an x-subrip MIME type).
    const sidecarUrls: string[] = [];
    for (const m of itemXml.matchAll(/<res\b[^>]*>([\s\S]*?)<\/res>/gi)) {
      if (isSubtitleResUrl(m[1])) sidecarUrls.push(unescapeXmlText(m[1].trim()));
    }
    const captions = resolveCaptions ? resolveCaptions(relPath, sidecarUrls) : null;
    if (!display && !live && !sidecarUrls.length && !captions?.extraUrls.length && !captions?.captionUrl) return itemXml;

    let updated = itemXml;
    if (display?.title) {
      const escapedTitle = escapeXmlText(display.title);
      if (/<dc:title\b[^>]*>[\s\S]*?<\/dc:title>/i.test(updated)) {
        updated = updated.replace(
          /<dc:title\b[^>]*>[\s\S]*?<\/dc:title>/i,
          `<dc:title>${escapedTitle}</dc:title>`,
        );
      }
    }

    if (display?.posterUrl && /^https:\/\//i.test(display.posterUrl.trim())) {
      const posterProxyUrl = `${baseUrl}/dlna-poster?path=${encodeURIComponent(relPath)}`;
      const artTag = `<upnp:albumArtURI>${escapeXmlText(posterProxyUrl)}</upnp:albumArtURI>`;
      updated = updated.replace(/<upnp:albumArtURI\b[^>]*>[\s\S]*?<\/upnp:albumArtURI>/gi, "");
      updated = updated.replace(/<\/item>$/i, `${artTag}</item>`);
    }

    // Subtitle resources keep their URL; TVs match them by a text/srt protocolInfo.
    updated = updated.replace(/<res\b([^>]*)>([\s\S]*?)<\/res>/gi, (whole, attrs: string, href: string) => {
      if (!isSubtitleResUrl(href)) return whole;
      const cleanAttrs = attrs.replace(/\s+protocolInfo="[^"]*"/gi, "");
      return `<res${cleanAttrs} protocolInfo="${SRT_PROTOCOL_INFO}">${href}</res>`;
    });

    if (live) {
      updated = updated.replace(/<res\b([^>]*)>([\s\S]*?)<\/res>/gi, (whole, attrs: string, href: string) => {
        if (isSubtitleResUrl(href)) return whole;
        const withoutSize = attrs.replace(/\s+size="[^"]*"/gi, "");
        const withProtocol = /\sprotocolInfo="[^"]*"/i.test(withoutSize)
          ? withoutSize.replace(
              /protocolInfo="[^"]*"/i,
              `protocolInfo="http-get:*:video/mpeg:${LIVE_STREAM_DLNA_FEATURES}"`,
            )
          : `${withoutSize} protocolInfo="http-get:*:video/mpeg:${LIVE_STREAM_DLNA_FEATURES}"`;
        // MPEG-TS has no container duration header; TVs read the movie length from DIDL-Lite.
        const withDuration = liveDurationSec && liveDurationSec > 0
          ? `${withProtocol.replace(/\s+duration="[^"]*"/gi, "")} duration="${formatDidlDuration(liveDurationSec)}"`
          : withProtocol;
        return `<res${withDuration}>${href}</res>`;
      });
    }

    const extra = (captions?.extraUrls ?? [])
      .map((url) => `<res protocolInfo="${SRT_PROTOCOL_INFO}">${escapeXmlText(url)}</res>`)
      .join("");
    const captionUrl = captions?.captionUrl ?? sidecarUrls[0];
    const secTags = captionUrl
      ? `<sec:CaptionInfoEx sec:type="srt">${escapeXmlText(captionUrl)}</sec:CaptionInfoEx><sec:CaptionInfo sec:type="srt">${escapeXmlText(captionUrl)}</sec:CaptionInfo>`
      : "";
    if (secTags) usesSecNamespace = true;
    if (extra || secTags) {
      updated = updated.replace(/<sec:CaptionInfo(?:Ex)?\b[^>]*>[\s\S]*?<\/sec:CaptionInfo(?:Ex)?>/gi, "");
      updated = updated.replace(/<\/item>$/i, `${extra}${secTags}</item>`);
    }
    return updated;
  });
  if (!usesSecNamespace || /xmlns:sec=/i.test(result)) return result;
  return result.replace(/<DIDL-Lite\b/i, `<DIDL-Lite xmlns:sec="${SEC_NAMESPACE}"`);
}

const DEVICE_ICON_PATH = "/static/lumex-120.png";

/** Stable UUID for the proxy's device, derived from rclone's so TVs keep recognising it across sessions. */
export function deriveProxyDeviceUuid(upstreamUuid: string): string {
  const hex = crypto.createHash("md5").update(`lumex-dlna-proxy:${upstreamUuid}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface DlnaProxyOptions {
  deviceIcon?: Buffer;
  bindHost: string;
  preferredPort: number;
  upstreamHost?: string;
  upstreamPort: number;
  singleMoviePath?: string;
  allowedPaths?: Set<string>;
  policy: DlnaAccessPolicy;
  disableSsdp?: boolean;
  /**
   * Announce and describe the device under a UUID derived from (not equal to) rclone's. Set when
   * rclone's own SSDP cannot be confined to loopback (Windows), so its unreachable announcements
   * use a different UUID from the device LAN clients should open.
   */
  distinctUuid?: boolean;
  deviceName?: string;
  maxBitrateMbps?: number;
  maxResolution?: 0 | 720 | 1080;
  startAtSeconds?: number;
  ffmpegBin?: string | null;
  ffprobeBin?: string | null;
  resolveMediaDisplay?: (relPath: string) => DlnaMediaDisplay | null;
  resolveMediaStartSeconds?: (relPath: string) => number;
  /** TV Sharing setting (on by default): transcode just to burn in a PGS/VobSub/DVB subtitle. */
  shouldBurnImageSubtitles?: () => boolean;
}

export class DlnaProxy {
  private readonly bindHost: string;
  private readonly preferredPort: number;
  private readonly upstreamHost: string;
  private readonly upstreamPort: number;
  private readonly singleMoviePath?: string;
  private readonly allowedPaths?: Set<string>;
  private readonly policy: DlnaAccessPolicy;
  private readonly disableSsdp: boolean;
  private readonly distinctUuid: boolean;
  /** rclone's UDN and the proxy's replacement when `distinctUuid` is set. */
  private udnRewrite: { from: string; to: string } | null = null;
  private readonly deviceName: string;
  private maxBitrateMbps = 0;
  private maxResolution = 0;
  private startAtSeconds: number;
  private readonly ffmpegBin: string | null;
  private readonly ffprobeBin: string | null;
  private readonly resolveMediaDisplay?: (relPath: string) => DlnaMediaDisplay | null;
  private readonly resolveMediaStartSeconds?: (relPath: string) => number;
  private readonly shouldBurnImageSubtitles: () => boolean;
  private burnCodecs: Set<string> | null = null;

  private server: http.Server | null = null;
  private ssdp: DlnaSsdpResponder | null = null;
  private boundPort = 0;
  private activeStreams = 0;
  private readonly pendingMap = new Map<string, DlnaPendingDevice>();
  private readonly verifiedMediaPaths = new Set<string>();
  private readonly mediaSizes = new Map<string, number>();
  private readonly inFlightPreflight = new Map<string, Promise<boolean>>();
  private readonly probeCache = new Map<string, DlnaMediaProbe | null>();
  private readonly inFlightProbes = new Map<string, Promise<DlnaMediaProbe | null>>();
  private readonly posterCache = new Map<string, { contentType: string; data: Buffer }>();
  private readonly activeTranscodes = new Set<ChildProcess | LiveGpuTranscode>();
  private readonly loggedPassthrough = new Set<string>();
  /** Paths whose Browse entry promised a live MPEG-TS stream, so GET must answer through FFmpeg. */
  private readonly advertisedLive = new Set<string>();
  private readonly loggedAudioConversion = new Set<string>();
  /** Paths whose VideoToolbox hardware decode failed at startup; subsequent attempts decode on CPU. */
  private readonly vtSoftwareDecode = new Set<string>();
  /** Bounded cache of Matroska header + Cues for fast range-based seeking on DLNA streams. */
  private readonly mkvSeekCache = new Map<string, { head: Buffer; headerFeed: Buffer; cues: Buffer } | null>();
  /** Matroska subtitle tracks and indexed blocks per movie (null: none, or not Matroska). */
  private readonly subtitleIndexes = new Map<string, Promise<MatroskaSubtitleIndex | null>>();
  private readonly subtitleIndexReady = new Map<string, MatroskaSubtitleIndex | null>();
  /** Finished SRT documents, keyed by movie and track. */
  private readonly subtitleSrt = new Map<string, Promise<string>>();
  /** Sidecar subtitle URLs rclone listed for each movie in Browse results. */
  private readonly sidecarUrls = new Map<string, string[]>();

  private readonly deviceIcon?: Buffer;

  constructor(opts: DlnaProxyOptions) {
    this.deviceIcon = opts.deviceIcon;
    this.bindHost = opts.bindHost;
    this.preferredPort = opts.preferredPort;
    this.upstreamHost = opts.upstreamHost || "127.0.0.1";
    this.upstreamPort = opts.upstreamPort;
    this.singleMoviePath = opts.singleMoviePath;
    this.allowedPaths = opts.allowedPaths;
    this.policy = opts.policy;
    this.disableSsdp = Boolean(opts.disableSsdp || process.env.LUMEX_DLNA_DISABLE_SSDP === "1");
    this.distinctUuid = Boolean(opts.distinctUuid);
    this.deviceName = opts.deviceName || "Lumex";
    this.setTranscodeLimits(opts.maxBitrateMbps, opts.maxResolution);
    this.startAtSeconds =
      typeof opts.startAtSeconds === "number" && Number.isFinite(opts.startAtSeconds) && opts.startAtSeconds > 0
        ? opts.startAtSeconds
        : 0;
    this.ffmpegBin = opts.ffmpegBin || null;
    this.ffprobeBin = opts.ffprobeBin || null;
    this.resolveMediaDisplay = opts.resolveMediaDisplay;
    this.resolveMediaStartSeconds = opts.resolveMediaStartSeconds;
    this.shouldBurnImageSubtitles = opts.shouldBurnImageSubtitles ?? (() => true);
    // Which image subtitle codecs this FFmpeg build can burn in (decoders + overlay), known before Browse.
    if (this.ffmpegBin) void dlnaBurnInCodecs(this.ffmpegBin).then((codecs) => { this.burnCodecs = codecs; });
  }

  private getEffectiveStartSeconds(relPath: string): number {
    if (this.startAtSeconds > 0) return this.startAtSeconds;
    const resolved = this.resolveMediaStartSeconds?.(relPath) ?? 0;
    return typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0 ? resolved : 0;
  }

  /** Apply new bitrate/resolution caps; streams that start afterwards use them. */
  setTranscodeLimits(maxBitrateMbps: number | undefined, maxResolution: number | undefined): void {
    this.maxResolution = maxResolution === 720 || maxResolution === 1080 ? maxResolution : 0;
    this.maxBitrateMbps =
      typeof maxBitrateMbps === "number" && Number.isFinite(maxBitrateMbps) && maxBitrateMbps > 0
        ? maxBitrateMbps
        : 0;
    this.loggedPassthrough.clear();
  }

  setStartAtSeconds(seconds: number): void {
    this.startAtSeconds =
      typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  }

  getPort(): number {
    return this.boundPort;
  }

  getActiveStreams(): number {
    return this.activeStreams;
  }

  getPendingDevices(): DlnaPendingDevice[] {
    return Array.from(this.pendingMap.values()).map((d) => ({ ...d }));
  }

  removePendingDevice(ip: string): void {
    this.pendingMap.delete(ip);
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort;
    prewarmLiveGpu(this.ffmpegBin);

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = srv;

    const listenOn = (port: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          srv.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          srv.removeListener("error", onError);
          const addr = srv.address() as AddressInfo | null;
          resolve(addr ? addr.port : port);
        };
        srv.once("error", onError);
        srv.once("listening", onListening);
        srv.listen(port, this.bindHost);
      });

    try {
      this.boundPort = await listenOn(this.preferredPort);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE" && this.preferredPort !== 0) {
        this.boundPort = await listenOn(0);
      } else {
        this.server = null;
        throw err;
      }
    }

    if (this.distinctUuid || !this.disableSsdp) {
      const upstreamUuid = await this.discoverUpstreamUuid();
      const uuid = this.distinctUuid ? deriveProxyDeviceUuid(upstreamUuid) : upstreamUuid;
      this.udnRewrite = this.distinctUuid ? { from: `uuid:${upstreamUuid}`, to: `uuid:${uuid}` } : null;
      if (!this.disableSsdp) {
        this.ssdp = new DlnaSsdpResponder({
          lanIp: this.bindHost,
          proxyPort: this.boundPort,
          uuid,
          serverLabel: `Lumex/1.0 UPnP/1.0 ${this.deviceName}`,
        });
        this.ssdp.start();
      }
    }

    return this.boundPort;
  }

  async stop(): Promise<void> {
    if (this.ssdp) {
      this.ssdp.stop();
      this.ssdp = null;
    }
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    this.udnRewrite = null;
    this.verifiedMediaPaths.clear();
    this.inFlightPreflight.clear();
    this.probeCache.clear();
    this.inFlightProbes.clear();
    for (const proc of this.activeTranscodes) {
      try {
        proc.kill();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.activeTranscodes.clear();
    this.pendingMap.clear();
    if (this.activeStreams !== 0) {
      this.activeStreams = 0;
      this.policy.onActiveStreamsChange?.(0);
    }
    if (srv) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private async discoverUpstreamUuid(): Promise<string> {
    try {
      const xml = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            hostname: this.upstreamHost,
            port: this.upstreamPort,
            path: "/rootDesc.xml",
            method: "GET",
            timeout: 2_000,
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size <= 256 * 1024) chunks.push(chunk);
            });
            res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy(new Error("timeout"));
        });
        req.end();
      });
      const match = /<UDN>\s*uuid:([^<\s]+)\s*<\/UDN>/i.exec(xml);
      if (match?.[1]) return match[1];
    } catch {
      // Fallback to a consistent session UUID
    }
    return crypto.randomUUID();
  }

  private recordPendingDevice(ip: string, userAgent?: string, mac?: string | null, macChanged = false): void {
    const now = utcNowIso();
    const existing = this.pendingMap.get(ip);
    if (existing) {
      existing.lastSeenAt = now;
      if (userAgent && !existing.userAgent) existing.userAgent = userAgent.slice(0, 200);
      // The approval applies to the MAC seen most recently for this IP.
      if (mac) existing.mac = mac;
      else delete existing.mac;
      if (macChanged) existing.macChanged = true;
      else delete existing.macChanged;
      this.policy.onPendingDevice({ ...existing });
      return;
    }
    if (this.pendingMap.size >= MAX_PENDING_DEVICES) {
      // Evict oldest lastSeenAt so a LAN flood cannot OOM
      let oldestKey: string | null = null;
      let oldestTime = "";
      for (const [k, v] of this.pendingMap.entries()) {
        if (!oldestKey || v.lastSeenAt < oldestTime) {
          oldestKey = k;
          oldestTime = v.lastSeenAt;
        }
      }
      if (oldestKey) this.pendingMap.delete(oldestKey);
    }
    const entry: DlnaPendingDevice = {
      ip,
      ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {}),
      ...(mac ? { mac } : {}),
      ...(macChanged ? { macChanged: true } : {}),
      firstSeenAt: now,
      lastSeenAt: now,
    };
    this.pendingMap.set(ip, entry);
    this.policy.onPendingDevice({ ...entry });
  }

  private isHostAllowed(hostHeader: string | undefined): boolean {
    if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
    const h = hostHeader.trim().toLowerCase();
    const expectedLan = `${this.bindHost.toLowerCase()}:${this.boundPort}`;
    const expectedLoopback = `127.0.0.1:${this.boundPort}`;
    return h === expectedLan || h === expectedLoopback;
  }

  private async verifyMediaHeaderPreflight(reqUrl: string, relPath: string): Promise<boolean> {
    if (this.verifiedMediaPaths.has(relPath)) return true;
    const inflight = this.inFlightPreflight.get(relPath);
    if (inflight) return inflight;

    const promise = (async (): Promise<boolean> => {
      try {
        const prefix = await new Promise<Buffer>((resolve, reject) => {
          const upstreamReq = http.request(
            {
              hostname: this.upstreamHost,
              port: this.upstreamPort,
              path: reqUrl,
              method: "GET",
              headers: {
                Host: `${this.bindHost}:${this.boundPort}`,
                Range: `bytes=0-${HEADER_BYTES - 1}`,
                "Accept-Encoding": "identity",
              },
              timeout: 15_000,
            },
            (upstreamRes) => {
              const status = upstreamRes.statusCode || 500;
              if (status < 200 || status >= 300) {
                upstreamRes.resume();
                reject(new Error(`Upstream returned ${status}`));
                return;
              }
              const contentRange = String(upstreamRes.headers["content-range"] || "");
              const totalMatch = /\/\s*(\d+)\s*$/.exec(contentRange);
              const parsedTotal = totalMatch ? Number(totalMatch[1]) : Number(upstreamRes.headers["content-length"] || 0);
              if (Number.isSafeInteger(parsedTotal) && parsedTotal > 0) {
                if (this.mediaSizes.size >= MAX_PROBE_CACHE_ENTRIES) {
                  const oldest = this.mediaSizes.keys().next().value;
                  if (oldest) this.mediaSizes.delete(oldest);
                }
                this.mediaSizes.set(relPath, parsedTotal);
              }
              const chunks: Buffer[] = [];
              let len = 0;
              upstreamRes.on("data", (chunk: Buffer) => {
                if (len < HEADER_BYTES) {
                  const needed = HEADER_BYTES - len;
                  chunks.push(chunk.length <= needed ? chunk : chunk.subarray(0, needed));
                  len += Math.min(chunk.length, needed);
                }
                if (len >= HEADER_BYTES) {
                  upstreamRes.destroy();
                  resolve(Buffer.concat(chunks, len));
                }
              });
              upstreamRes.on("end", () => resolve(Buffer.concat(chunks, len)));
              upstreamRes.on("error", reject);
            },
          );
          upstreamReq.on("error", reject);
          upstreamReq.on("timeout", () => upstreamReq.destroy(new Error("Preflight timed out")));
          upstreamReq.end();
        });

        assertVideoHeader(prefix, relPath);
        this.verifiedMediaPaths.add(relPath);
        return true;
      } catch (err) {
        diagnosticLog("app", `[DLNA] Blocked media header for ${relPath}: ${(err as Error).message}`);
        return false;
      } finally {
        this.inFlightPreflight.delete(relPath);
      }
    })();

    this.inFlightPreflight.set(relPath, promise);
    return promise;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || "").toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method Not Allowed");
      return;
    }

    if (!this.isHostAllowed(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: invalid Host header");
      return;
    }

    const clientIp = normalizeClientIp(req.socket.remoteAddress);
    if (!clientIp) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: non-private client address");
      return;
    }

    // 127.0.0.1 is always permitted for local self-checks; LAN IPs go through approval policy.
    if (clientIp !== "127.0.0.1") {
      let mac: string | null = null;
      if (this.policy.resolveMac) {
        try {
          mac = await this.policy.resolveMac(clientIp);
        } catch {
          mac = null;
        }
      }
      if (this.policy.isBlockedIp(clientIp, mac)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: device is blocked");
        return;
      }
      if (this.policy.isRequireApproval() && !this.policy.isAllowedIp(clientIp, mac)) {
        const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
        this.recordPendingDevice(clientIp, ua, mac, this.policy.isMacChanged?.(clientIp, mac) ?? false);
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: device pending approval in Lumex");
        return;
      }
      const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
      sharingActivity.touch("dlna", clientIp, { ip: clientIp, ...(ua ? { userAgent: ua } : {}) });
    }

    const rawUrl = req.url || "/";
    const classified = classifyDlnaRequest(rawUrl);
    if (classified.kind === "invalid") {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end(`Forbidden: ${classified.reason}`);
      return;
    }

    if (classified.kind === "poster") {
      if (!this.checkMediaPathScope(classified.relPath, res)) return;
      this.policy.onActivity?.();
      await this.servePosterImage(req, res, classified.relPath);
      return;
    }

    if (classified.kind === "subtitle-track") {
      if (!this.checkMediaPathScope(classified.relPath, res)) return;
      this.policy.onActivity?.();
      await this.serveSubtitleTrack(req, res, classified.relPath, classified.ordinal);
      return;
    }

    if (classified.kind === "media") {
      if (!this.checkMediaPathScope(classified.relPath, res)) return;

      // Samsung TVs ask for the subtitle with `getCaptionInfo.sec: 1` and load the URL in
      // `CaptionInfo.sec` alongside the movie (sidecar .srt, or an embedded text track as SRT).
      if (classified.isVideo && (method === "GET" || method === "HEAD") && req.headers["getcaptioninfo.sec"] !== undefined) {
        const captionUrl = await this.captionUrlFor(classified.relPath);
        if (captionUrl && !res.headersSent) res.setHeader("CaptionInfo.sec", captionUrl);
      }

      // For mid-file Range seeks on video files, ensure byte-0 header is verified first.
      if (method === "GET" && classified.isVideo && !isRangeStartingAtZero(req.headers.range)) {
        const ok = await this.verifyMediaHeaderPreflight(rawUrl, classified.relPath);
        if (!ok) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Forbidden: invalid video container header");
          return;
        }
      }

      const timeSeekSec = parseDlnaTimeSeekSeconds(req.headers["timeseekrange.dlna.org"]);
      const effectiveStartSec = this.getEffectiveStartSeconds(classified.relPath);
      // Probe every video: besides the bitrate/resolution caps, DTS or TrueHD audio plays silently on
      // most TVs and has to be converted to AC3 even when the video can go out untouched.
      const needsProbe = Boolean(this.ffprobeBin);
      const advertisedLive = this.advertisedLive.has(classified.relPath);
      if (
        (method === "GET" || method === "HEAD") &&
        classified.isVideo &&
        this.ffmpegBin &&
        (timeSeekSec > 0 || effectiveStartSec > 0 || needsProbe || advertisedLive)
      ) {
        if (!this.verifiedMediaPaths.has(classified.relPath)) {
          const ok = await this.verifyMediaHeaderPreflight(rawUrl, classified.relPath);
          if (!ok) {
            res.writeHead(403, { "Content-Type": "text/plain" });
            res.end("Forbidden: invalid video container header");
            return;
          }
        }
        const probe =
          needsProbe
            ? await this.getOrProbeMedia(rawUrl, classified.relPath)
            : null;
        // Whether the TV gets a text subtitle decides if an image subtitle must be burned in.
        if (probe && this.imageBurnCandidate(classified.relPath, probe)) await this.captionUrlFor(classified.relPath);
        const burnOnly = probe !== null && !this.probeExceedsLimits(probe) && Boolean(this.burnInFor(classified.relPath, probe));
        // Like audio-only conversion: a mid-file byte Range on a path Browse described as the original
        // file cannot be answered by a live stream, so that one still goes to the original.
        if (burnOnly && !advertisedLive && !isRangeStartingAtZero(req.headers.range)) {
          this.logPassthroughOnce(`${classified.relPath}\u0000range`, "byte-range request for a file Browse listed as the original; subtitles are not burned in");
        } else if (probe && this.probeNeedsTranscode(probe, classified.relPath)) {
          const passthroughReason = dlnaPassthroughReason(probe);
          if (!passthroughReason) {
            this.policy.onActivity?.();
            await this.serveFfmpegMedia(req, res, rawUrl, classified.relPath, { kind: "transcode", probe });
            return;
          }
          this.logPassthroughOnce(classified.relPath, `${passthroughReason}; sending the original video (${probe.bitrateMbps.toFixed(1)} Mbps, ${probe.width}x${probe.height})`);
        } else if (probe) {
          this.logPassthroughOnce(classified.relPath, `within limits (${probe.bitrateMbps.toFixed(1)} Mbps, ${probe.width}x${probe.height}); sending the original video`);
        }
        // A path advertised as a live MP4 must stay one even when the probe decided against
        // transcoding, so the TV never receives a different container than Browse described.
        // TV-incompatible audio: copy the video and convert only the audio. A mid-file byte Range on a
        // path Browse described as the original file cannot be answered by a live stream, so that one
        // still goes to the original (the TV is seeking in a byte-addressed file).
        const audioRemux =
          probe !== null &&
          dlnaAudioNeedsConversion(probe.audioCodec) &&
          (advertisedLive || isRangeStartingAtZero(req.headers.range));
        if (audioRemux) {
          this.logAudioConversionOnce(classified.relPath, probe.audioCodec, probe.audioChannels);
        }
        if (timeSeekSec > 0 || effectiveStartSec > 0 || advertisedLive || audioRemux) {
          this.policy.onActivity?.();
          await this.serveFfmpegMedia(req, res, rawUrl, classified.relPath, { kind: "remux", probe });
          return;
        }
      }
    }

    this.policy.onActivity?.();
    this.forwardToUpstream(req, res, classified);
  }

  private probeExceedsLimits(probe: DlnaMediaProbe): boolean {
    return shouldTranscodeForBitrate(probe, this.maxBitrateMbps) || shouldScaleDlnaVideo(probe, this.maxResolution);
  }

  /** Over the TV limits, or (with `relPath`) carrying an image subtitle that must be burned in. */
  private probeNeedsTranscode(probe: DlnaMediaProbe, relPath?: string): boolean {
    return this.probeExceedsLimits(probe) || (relPath !== undefined && Boolean(this.burnInFor(relPath, probe)));
  }

  /** A forced/default image subtitle this build could burn in, before knowing about text tracks. */
  private imageBurnCandidate(relPath: string, probe: DlnaMediaProbe): boolean {
    if (!this.burnCodecs?.size || !this.shouldBurnImageSubtitles()) return false;
    const candidate = chooseDlnaBurnInSubtitle(probe, false);
    return Boolean(candidate && this.burnCodecs.has(candidate.codec) && relPath);
  }

  /**
   * The image subtitle to burn into this movie's TV stream: only when the setting is on, this FFmpeg
   * can decode it, and the TV gets no text subtitle (known sidecar or indexed embedded track).
   */
  private burnInFor(relPath: string, probe: DlnaMediaProbe): DlnaSubtitleStream | undefined {
    if (!this.imageBurnCandidate(relPath, probe)) return undefined;
    const index = this.subtitleIndexReady.get(relPath) ?? null;
    const hasText = chooseDlnaCaption(index, this.sidecarUrls.get(relPath) ?? []) !== null;
    const candidate = chooseDlnaBurnInSubtitle(probe, hasText);
    return candidate && this.burnCodecs!.has(candidate.codec) ? candidate : undefined;
  }

  private rememberMediaSize(relPath: string, sizeBytes: number): void {
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || this.mediaSizes.has(relPath)) return;
    if (this.mediaSizes.size >= MAX_PROBE_CACHE_ENTRIES) {
      const oldest = this.mediaSizes.keys().next().value;
      if (oldest) this.mediaSizes.delete(oldest);
    }
    this.mediaSizes.set(relPath, sizeBytes);
  }

  /** Predict, at Browse time, whether GET will go through FFmpeg, and advertise it as live. */
  private liveStreamFor(relPath: string, sizeBytes: number): false | DlnaLiveStreamInfo {
    this.rememberMediaSize(relPath, sizeBytes);
    const startSec = this.getEffectiveStartSeconds(relPath);
    const hint = this.resolveMediaDisplay?.(relPath) ?? null;
    let transcode = false;
    const probe = this.probeCache.get(relPath);
    if (probe) {
      transcode = this.probeNeedsTranscode(probe, relPath);
    } else if (this.maxBitrateMbps > 0 || this.maxResolution > 0) {
      const durationSec = Number(hint?.durationSec) || 0;
      const size = sizeBytes || this.mediaSizes.get(relPath) || 0;
      transcode = this.probeNeedsTranscode({
        durationSec,
        bitrateMbps: estimateDlnaBitrateMbps(size, durationSec),
        videoCodec: "",
        is10Bit: false,
        isHdr: false,
        hasDynamicHdr: false,
        width: Number(hint?.width) || 0,
        height: Number(hint?.height) || 0,
        audioCodec: "",
        audioChannels: 2,
      });
    }
    // Audio TVs cannot decode (DTS, TrueHD) goes out as a live stream with only the audio converted.
    const audioConversion = dlnaAudioNeedsConversion(probe ? probe.audioCodec : hint?.audioCodec);
    if (!(startSec > 0) && !transcode && !audioConversion) {
      this.advertisedLive.delete(relPath);
      return false;
    }
    if (this.advertisedLive.size >= MAX_PROBE_CACHE_ENTRIES) {
      const oldest = this.advertisedLive.values().next().value;
      if (oldest) this.advertisedLive.delete(oldest);
    }
    this.advertisedLive.add(relPath);
    const fullSec = probe?.durationSec || Number(hint?.durationSec) || 0;
    return fullSec > startSec ? { durationSec: fullSec - startSec } : {};
  }

  private logAudioConversionOnce(relPath: string, audioCodec: string, channels: number): void {
    if (this.loggedAudioConversion.has(relPath)) return;
    if (this.loggedAudioConversion.size >= MAX_PROBE_CACHE_ENTRIES) this.loggedAudioConversion.clear();
    this.loggedAudioConversion.add(relPath);
    diagnosticLog("app", `[DLNA] ${relPath}: ${audioCodec} audio (${channels} ch) is not TV-compatible; converting the audio to AC3 and copying the video`);
  }

  private logPassthroughOnce(relPath: string, detail: string): void {
    if (this.loggedPassthrough.has(relPath)) return;
    this.loggedPassthrough.add(relPath);
    diagnosticLog("app", `[DLNA] Not transcoding ${relPath}: ${detail}`);
  }

  // ----- subtitles -----

  private baseUrl(): string {
    return `http://${this.bindHost}:${this.boundPort}`;
  }

  /** The subtitle index of a Matroska movie, read once with a few small upstream range reads. */
  private subtitleIndexFor(relPath: string): Promise<MatroskaSubtitleIndex | null> {
    if (!/\.(mkv|webm)$/i.test(relPath)) return Promise.resolve(null);
    const cached = this.subtitleIndexes.get(relPath);
    if (cached) return cached;
    const rawUrl = dlnaMediaUrlPath(relPath);
    const read: RangeReader = async (start, end) => {
      const got = await this.fetchUpstreamRange(rawUrl, start, end);
      if (!got) throw new Error("Upstream read failed");
      return got.data;
    };
    const task = (async () => {
      let size = this.mediaSizes.get(relPath);
      if (!size) {
        const probe = await this.fetchUpstreamRange(rawUrl, 0, 15);
        size = probe?.totalSize;
        if (!size) return null;
        this.rememberMediaSize(relPath, size);
      }
      return readMatroskaSubtitleIndex(read, size);
    })().catch((err) => {
      diagnosticLog("app", `[DLNA] Subtitle index unavailable for ${relPath}: ${(err as Error).message}`);
      return null;
    }).then((index) => {
      this.subtitleIndexReady.set(relPath, index);
      if (this.subtitleIndexReady.size > MAX_PROBE_CACHE_ENTRIES) this.subtitleIndexReady.delete(this.subtitleIndexReady.keys().next().value!);
      return index;
    });
    this.subtitleIndexes.set(relPath, task);
    if (this.subtitleIndexes.size > MAX_PROBE_CACHE_ENTRIES) this.subtitleIndexes.delete(this.subtitleIndexes.keys().next().value!);
    // A failed read (null) may succeed later; drop it so the next request retries.
    void task.then((index) => { if (!index && this.subtitleIndexes.get(relPath) === task) this.subtitleIndexes.delete(relPath); });
    return task;
  }

  /** Browse: remember rclone's sidecars and add embedded tracks once their index is known. */
  private browseCaptions(baseUrl: string, relPath: string, sidecars: string[]): DlnaItemCaptions | null {
    if (sidecars.length) {
      this.sidecarUrls.set(relPath, sidecars);
      if (this.sidecarUrls.size > MAX_PROBE_CACHE_ENTRIES) this.sidecarUrls.delete(this.sidecarUrls.keys().next().value!);
    }
    const index = this.subtitleIndexReady.get(relPath);
    const choice = chooseDlnaCaption(index ?? null, sidecars);
    const extraUrls = index ? [...indexedTextOrdinals(index)].map((n) => dlnaSubtitleTrackUrl(baseUrl, relPath, n)) : [];
    const captionUrl = choice?.kind === "embedded" ? dlnaSubtitleTrackUrl(baseUrl, relPath, choice.ordinal) : choice?.url;
    return { extraUrls, ...(captionUrl ? { captionUrl } : {}) };
  }

  /** The one subtitle a TV gets in `CaptionInfo.sec`, waiting briefly for the movie's index. */
  private async captionUrlFor(relPath: string): Promise<string | undefined> {
    const index = await Promise.race([
      this.subtitleIndexFor(relPath),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), CAPTION_INDEX_WAIT_MS).unref()),
    ]);
    const choice = chooseDlnaCaption(index, this.sidecarUrls.get(relPath) ?? []);
    if (!choice) return undefined;
    return choice.kind === "embedded" ? dlnaSubtitleTrackUrl(this.baseUrl(), relPath, choice.ordinal) : choice.url;
  }

  private async serveSubtitleTrack(req: http.IncomingMessage, res: http.ServerResponse, relPath: string, ordinal: number): Promise<void> {
    const index = await this.subtitleIndexFor(relPath);
    if (!index || !indexedTextOrdinals(index).has(ordinal)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Subtitle track not available");
      return;
    }
    const key = `${relPath}\u0000${ordinal}`;
    let job = this.subtitleSrt.get(key);
    if (!job) {
      const rawUrl = dlnaMediaUrlPath(relPath);
      job = extractMatroskaSubtitle(async (start, end) => {
        const got = await this.fetchUpstreamRange(rawUrl, start, end);
        if (!got) throw new Error("Upstream read failed");
        return got.data;
      }, index, ordinal);
      this.subtitleSrt.set(key, job);
      job.catch(() => { if (this.subtitleSrt.get(key) === job) this.subtitleSrt.delete(key); });
      while (this.subtitleSrt.size > MAX_SUBTITLE_DOCUMENTS) this.subtitleSrt.delete(this.subtitleSrt.keys().next().value!);
    }
    let body: Buffer;
    try {
      // A BOM helps TVs that otherwise read SRT as Latin-1.
      body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(await job, "utf8")]);
    } catch (err) {
      diagnosticLog("app", `[DLNA] Subtitle extraction failed for ${relPath}: ${(err as Error).message}`);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Subtitle extraction failed");
      }
      return;
    }
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, {
      "Content-Type": "text/srt; charset=utf-8",
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
      "transferMode.dlna.org": "Interactive",
    });
    res.end((req.method || "GET").toUpperCase() === "HEAD" ? undefined : body);
  }

  private checkMediaPathScope(relPath: string, res: http.ServerResponse): boolean {
    // The shared set also lists the movies' sidecar .srt files (dlna.ts).
    const sharedSidecar = Boolean(this.allowedPaths?.has(relPath)) && ALLOWED_SUBTITLE_EXTS.has(path.posix.extname(relPath).toLowerCase());
    if (this.singleMoviePath && relPath !== this.singleMoviePath && !sharedSidecar) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: only the selected movie is shared");
      return false;
    }
    if (this.allowedPaths && !this.allowedPaths.has(relPath)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden: movie is not in the shared set");
      return false;
    }
    return true;
  }

  private async servePosterImage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    relPath: string,
  ): Promise<void> {
    const method = (req.method || "GET").toUpperCase();
    const display = this.resolveMediaDisplay?.(relPath);
    const posterUrl = display?.posterUrl?.trim() || "";
    if (!posterUrl || !/^https:\/\//i.test(posterUrl)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Poster not found");
      return;
    }

    let cached = this.posterCache.get(posterUrl);
    if (!cached) {
      try {
        const upstream = await fetchPublicHttpsBuffer(posterUrl, {
          maxBytes: MAX_POSTER_BYTES,
          timeoutMs: 6_000,
          headers: { Accept: "image/*" },
        });
        if (!upstream.ok) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Poster unavailable");
          return;
        }
        const rawType = (upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (!rawType.startsWith("image/")) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Invalid poster content type");
          return;
        }
        if (upstream.data.byteLength === 0 || upstream.data.byteLength > MAX_POSTER_BYTES) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Poster size out of bounds");
          return;
        }
        cached = { contentType: rawType, data: upstream.data };
        if (this.posterCache.size >= MAX_POSTER_CACHE_ENTRIES) {
          const oldest = this.posterCache.keys().next().value;
          if (oldest) this.posterCache.delete(oldest);
        }
        this.posterCache.set(posterUrl, cached);
      } catch (err) {
        const message = err instanceof Error ? err.message : "";
        if (message.includes("public IP") || message.includes("HTTPS URL") || message.includes("redirects")) {
          diagnosticLog("app", `[DLNA] Blocked unsafe poster URL for ${relPath}: ${message}`);
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Forbidden: unsafe poster URL");
          return;
        }
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Poster fetch failed");
        return;
      }
    }

    const headers: http.OutgoingHttpHeaders = {
      "Content-Type": cached.contentType,
      "Content-Length": String(cached.data.length),
      "Cache-Control": "public, max-age=3600",
    };
    if (method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    res.end(cached.data);
  }

  /** Feeds the host Sharing dashboard; local self-checks (loopback) are not client activity. */
  private startActivity(
    req: http.IncomingMessage,
    relPath: string,
    delivery: "direct" | "remux" | "transcode",
  ): SharingStreamHandle | null {
    const ip = normalizeClientIp(req.socket.remoteAddress);
    if (!ip || ip === "127.0.0.1") return null;
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
    return sharingActivity.startStream({
      source: "dlna",
      clientKey: ip,
      ip,
      relPath,
      delivery,
      ...(ua ? { userAgent: ua } : {}),
    });
  }

  private getOrProbeMedia(rawUrl: string, relPath: string): Promise<DlnaMediaProbe | null> {
    if (this.probeCache.has(relPath)) {
      return Promise.resolve(this.probeCache.get(relPath) ?? null);
    }
    const existing = this.inFlightProbes.get(relPath);
    if (existing) return existing;

    const ffprobe = this.ffprobeBin;
    if (!ffprobe) return Promise.resolve(null);

    const upstreamUrl = `http://${this.upstreamHost}:${this.upstreamPort}${rawUrl}`;
    const task = probeDlnaMedia(ffprobe, upstreamUrl, 15_000, {
      filename: relPath,
      fileSizeBytes: this.mediaSizes.get(relPath),
    })
      .then((probe) => {
        // Probed bitrates can be missing or come from a single small stream tag (e.g. subtitles),
        // so never report less than size over duration (or the 4-hour lower bound).
        const size = this.mediaSizes.get(relPath) ?? 0;
        if (probe && size > 0) {
          const durationSec = probe.durationSec || Number(this.resolveMediaDisplay?.(relPath)?.durationSec) || 0;
          const estimate = estimateDlnaBitrateMbps(size, durationSec);
          if (!(probe.bitrateMbps >= estimate)) probe = { ...probe, bitrateMbps: estimate };
        }
        if (this.probeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
          const oldest = this.probeCache.keys().next().value;
          if (oldest) this.probeCache.delete(oldest);
        }
        this.probeCache.set(relPath, probe);
        return probe;
      })
      .finally(() => {
        this.inFlightProbes.delete(relPath);
      });
    this.inFlightProbes.set(relPath, task);
    return task;
  }

  private fetchUpstreamRange(
    rawUrl: string,
    start: number,
    end: number,
  ): Promise<{ data: Buffer; totalSize?: number } | null> {
    if (!isLoopbackHttpUrl(`http://${this.upstreamHost}:${this.upstreamPort}`)) return Promise.resolve(null);
    const maxBytes = Math.max(1, end - start + 1);
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: { data: Buffer; totalSize?: number } | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const req = http.request({
        hostname: this.upstreamHost,
        port: this.upstreamPort,
        path: rawUrl,
        method: "GET",
        headers: { Range: `bytes=${start}-${end}`, "Accept-Encoding": "identity" },
        timeout: 10_000,
      }, (res) => {
        const status = res.statusCode ?? 0;
        if ((status !== 206 && !(status === 200 && start === 0)) || (res.headers["content-encoding"] ?? "identity") !== "identity") {
          res.resume();
          done(null);
          return;
        }
        const cr = String(res.headers["content-range"] || "");
        const totalMatch = /\/(\d+)$/.exec(cr);
        const totalSize = totalMatch
          ? Number(totalMatch[1])
          : status === 200
            ? Number(res.headers["content-length"] || 0) || undefined
            : undefined;
        const chunks: Buffer[] = [];
        let got = 0;
        res.on("data", (c: Buffer) => {
          const remaining = maxBytes - got;
          if (remaining <= 0) {
            req.destroy();
            return;
          }
          chunks.push(c.length > remaining ? c.subarray(0, remaining) : c);
          got += Math.min(c.length, remaining);
          if (got >= maxBytes) req.destroy();
        });
        res.on("end", () => done({ data: Buffer.concat(chunks), totalSize }));
        res.on("close", () => done(chunks.length ? { data: Buffer.concat(chunks), totalSize } : null));
        res.on("error", () => done(null));
      });
      req.on("timeout", () => { req.destroy(); done(null); });
      req.on("error", () => done(null));
      req.end();
    });
  }

  private async resolveMkvSeekIndex(
    rawUrl: string,
    relPath: string,
  ): Promise<{ head: Buffer; headerFeed: Buffer; cues: Buffer } | null> {
    if (!/\.(mkv|webm)$/i.test(relPath)) return null;
    if (this.mkvSeekCache.has(relPath)) return this.mkvSeekCache.get(relPath) ?? null;

    const cacheSet = (val: { head: Buffer; headerFeed: Buffer; cues: Buffer } | null) => {
      if (this.mkvSeekCache.size >= 16) {
        const oldest = this.mkvSeekCache.keys().next().value;
        if (oldest) this.mkvSeekCache.delete(oldest);
      }
      this.mkvSeekCache.set(relPath, val);
      return val;
    };

    const headRes = await this.fetchUpstreamRange(rawUrl, 0, 1024 * 1024 - 1);
    if (!headRes || headRes.data.length < 16) return null;
    const head = headRes.data;
    if (head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) {
      return cacheSet(null);
    }
    const headerFeed = matroskaHeaderFeed(head);
    if (!headerFeed) return cacheSet(null);

    const totalSize = headRes.totalSize || this.mediaSizes.get(relPath) || 0;
    let cuesOffset = matroskaCuesOffset(head);
    if (cuesOffset === undefined && totalSize > 128 * 1024) {
      const layout = matroskaIndexLayout(head, true);
      if (layout) {
        const tailStart = totalSize - 128 * 1024;
        const tailRes = await this.fetchUpstreamRange(rawUrl, tailStart, totalSize - 1);
        if (tailRes) {
          const rel = matroskaAppendedCues(tailRes.data, tailStart, layout.segmentData);
          if (rel !== undefined) cuesOffset = layout.segmentData + rel;
        }
      }
    }
    if (cuesOffset === undefined || (totalSize > 0 && cuesOffset >= totalSize)) {
      return cacheSet(null);
    }

    const cuesHead = await this.fetchUpstreamRange(rawUrl, cuesOffset, cuesOffset + 15);
    if (!cuesHead || cuesHead.data.length < 4) return null;
    const cuesTotal = matroskaElementTotalSize(cuesHead.data, 0x1c53bb6b);
    if (!cuesTotal || cuesTotal > 4 * 1024 * 1024 || (totalSize > 0 && cuesOffset + cuesTotal > totalSize)) {
      return cacheSet(null);
    }
    const cuesRes = await this.fetchUpstreamRange(rawUrl, cuesOffset, cuesOffset + cuesTotal - 1);
    if (!cuesRes || cuesRes.data.length < cuesTotal) return null;
    return cacheSet({ head, headerFeed, cues: cuesRes.data });
  }

  private async serveFfmpegMedia(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawUrl: string,
    relPath: string,
    mode: { kind: "transcode"; probe: DlnaMediaProbe } | { kind: "remux"; probe?: DlnaMediaProbe | null },
  ): Promise<void> {
    if (res.destroyed || res.writableEnded) return;
    const method = (req.method || "GET").toUpperCase();
    const headerStartSec = parseDlnaTimeSeekSeconds(req.headers["timeseekrange.dlna.org"]);
    const startSec = Math.min(86_400, headerStartSec || this.getEffectiveStartSeconds(relPath));
    const fullDurationSec = mode.probe?.durationSec || Number(this.resolveMediaDisplay?.(relPath)?.durationSec) || 0;
    const dlnaHeaders: http.OutgoingHttpHeaders = {
      "Content-Type": "video/mpeg",
      "Accept-Ranges": "none",
      "transferMode.dlna.org": "Streaming",
      "contentFeatures.dlna.org": LIVE_STREAM_DLNA_FEATURES,
      ...(fullDurationSec > 0
        ? {
            "TimeSeekRange.dlna.org": `npt=${Math.min(startSec, fullDurationSec).toFixed(3)}-${fullDurationSec.toFixed(3)}/${fullDurationSec.toFixed(3)}`,
          }
        : {}),
    };

    if (method === "HEAD") {
      res.writeHead(200, dlnaHeaders);
      res.end();
      return;
    }

    const ffmpeg = this.ffmpegBin;
    if (!ffmpeg) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("ffmpeg unavailable");
      return;
    }

    if (this.activeTranscodes.size >= MAX_CONCURRENT_TRANSCODES) {
      res.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "5" });
      res.end("Too many active DLNA transcode streams");
      return;
    }

    if (!isLoopbackHttpUrl(`http://${this.upstreamHost}:${this.upstreamPort}`)) {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end("DLNA media upstream must be on loopback");
      return;
    }

    let inputByteOffset = 0;
    let inputPrefix: Buffer | undefined;
    let ffmpegSeekSec = startSec;
    if (startSec > 0) {
      const mkvIndex = await this.resolveMkvSeekIndex(rawUrl, relPath);
      if (res.destroyed || res.writableEnded) return;
      if (mkvIndex) {
        const cue = matroskaCueForTime(mkvIndex.head, mkvIndex.cues, startSec);
        if (cue && cue.offset > 0 && cue.timeSec <= startSec) {
          inputByteOffset = cue.offset;
          inputPrefix = mkvIndex.headerFeed;
          ffmpegSeekSec = Math.max(0, startSec - cue.timeSec);
        }
      }
    }

    let args: string[];
    let nvdecSource: NvdecSource | undefined;
    let hwDecode: DlnaHwDecode | undefined;
    // Windows NVENC: split GPU worker set (strict demux/decode, --nvdec, raw-frame --encode-raw, strict mux).
    let gpuVideo: LiveGpuVideoPlan | null = null;
    let gpuEncoder = false;
    const seekTag = inputByteOffset > 0 ? `, seek=cues@${inputByteOffset}` : "";
    // PGS/VobSub/DVB cannot travel to a TV as text, so the forced (or default) image track is drawn
    // into the picture when the TV gets no text subtitle.
    let burn: DlnaSubtitleStream | undefined;
    let rateMbps = this.maxBitrateMbps;
    if (mode.kind === "transcode") {
      if (this.burnCodecs === null) this.burnCodecs = await dlnaBurnInCodecs(ffmpeg);
      await this.captionUrlFor(relPath);
      if (res.destroyed || res.writableEnded) return;
      burn = this.burnInFor(relPath, mode.probe);
      const wanted = this.shouldBurnImageSubtitles() ? chooseDlnaBurnInSubtitle(mode.probe, false) : undefined;
      if (wanted && !this.burnCodecs.has(wanted.codec)) {
        this.logPassthroughOnce(`${relPath}\u0000burn`, `subtitles: this FFmpeg build cannot burn in ${wanted.codec}`);
      }
      // A burn-in without TV limits keeps about the source's quality. VideoToolbox and Windows NVENC
      // have a constant-quality mode; other hardware encoders need a bitrate to stay off libx265.
      if (burn && rateMbps <= 0) {
        const hw = await detectDlnaVideoEncoder(ffmpeg);
        if (hw === "hevc_qsv" || hw === "hevc_amf" || (hw === "hevc_nvenc" && process.platform !== "win32")) {
          rateMbps = Math.max(8, Math.min(100, Math.round(mode.probe.bitrateMbps || 20)));
        }
      }
    }
    if (mode.kind === "transcode") {
      let encoder = await selectDlnaTranscodeEncoder(ffmpeg, mode.probe, rateMbps);
      if (encoder === "hevc_nvenc" && process.platform === "win32") {
        // The strict worker cannot load the NVIDIA driver, so NVENC runs only on validated raw frames.
        gpuVideo = liveGpuVideoPlan(liveVideoFromDlnaProbe(mode.probe), this.maxResolution, "lanczos");
        gpuEncoder = Boolean(gpuVideo);
        if (!gpuVideo) {
          encoder = "libx265";
          diagnosticLog("app", `[DLNA] ${relPath}: frame size, pixel aspect or frame rate not supported by the GPU broker; using libx265`);
        }
      }
      if (burn) {
        // The overlay needs decoded frames in memory: no GPU-surface decoding while burning in.
      } else if (encoder === "hevc_videotoolbox") {
        if (!this.vtSoftwareDecode.has(relPath) && canDecodeDlnaWithVideoToolbox(mode.probe)) {
          hwDecode = "videotoolbox";
        }
      } else {
        const source: NvdecSource = {
          codec: mode.probe.videoCodec,
          is10Bit: mode.probe.is10Bit,
          pixelFormat: mode.probe.pixelFormat,
          width: mode.probe.width,
          height: mode.probe.height,
        };
        // Decided (and trial-tested once per codec/bit depth) before the TV gets any bytes.
        hwDecode = await selectNvdecDecode(ffmpeg, encoder, source);
        if (hwDecode === "nvdec") nvdecSource = source;
      }
      if (res.destroyed || res.writableEnded) return;
      args = buildDlnaTranscodeArgs({
        maxBitrateMbps: rateMbps,
        maxResolution: this.maxResolution,
        encoder,
        probe: mode.probe,
        startSec: ffmpegSeekSec,
        outputTsOffsetSec: startSec,
        hwDecode,
        ...(burn ? { burnSubtitle: burn } : {}),
      });
      diagnosticLog(
        "app",
        `[DLNA] Transcoding ${relPath} (via ${encoder}${gpuEncoder ? " GPU workers" : ""}, decode=${hwDecode ?? "cpu"}, bitrate limit=${rateMbps || "off"}, max resolution=${this.maxResolution || "original"}, start=${startSec.toFixed(1)}s${seekTag}${burn ? `, burning in ${burn.codec} subtitle ${burn.ordinal}` : ""})`,
      );
    } else {
      args = buildDlnaRemuxSeekArgs({ startSec: ffmpegSeekSec, outputTsOffsetSec: startSec, probe: mode.probe });
      diagnosticLog(
        "app",
        `[DLNA] Remuxing ${relPath} from timepoint start=${startSec.toFixed(1)}s${seekTag}`,
      );
    }

    if (this.activeTranscodes.size >= MAX_CONCURRENT_TRANSCODES) {
      res.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "5" });
      res.end("Too many active DLNA transcode streams");
      return;
    }

    const fail = () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
      } else {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("TV Sharing media conversion failed");
      }
    };
    const proc = (() => {
      try {
        if (gpuVideo && mode.kind === "transcode") {
          return startDlnaGpuTranscode({
            bin: ffmpeg,
            probe: mode.probe,
            video: gpuVideo,
            decoder: hwDecode === "nvdec" ? "nvdec" : "cpu",
            maxBitrateMbps: rateMbps,
            startSec: ffmpegSeekSec,
            outputTsOffsetSec: startSec,
            ...(burn ? { burnSubtitle: { ordinal: burn.ordinal, width: mode.probe.width, height: mode.probe.height } } : {}),
          });
        }
        // NVDEC transcodes need the --nvdec worker; everything else stays in strict --remux.
        const launch = launchNvdecWorker(ffmpeg, args, hwDecode);
        try {
          const child = spawn(launch.command, launch.args, {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: launch.env,
          });
          watchMacWorkerMemory(child, MAC_WORKER_MEMORY_MIB.remux, MAC_WORKER_CPU_PERCENT.remux);
          child.once("close", launch.cleanup);
          return child;
        } catch (error) {
          launch.cleanup();
          throw error;
        }
      } catch (error) {
        diagnosticLog("app", `[DLNA] Could not launch isolated FFmpeg: ${(error as Error).message}`);
        fail();
        return null;
      }
    })();
    if (!proc) return;
    this.activeTranscodes.add(proc);

    let stopped = false;
    const stop = () => {
      stopped = true;
      upstreamReq.destroy();
      if (!proc.killed && proc.exitCode == null) proc.kill("SIGKILL");
    };
    const firstByteTimer = setTimeout(() => {
      diagnosticLog("app", `[DLNA] Transcode startup timed out for ${relPath}`);
      stop();
    }, TRANSCODE_FIRST_BYTE_TIMEOUT_MS);
    firstByteTimer.unref();

    let streamTracked = false;
    let activity: SharingStreamHandle | null = null;
    const markStart = () => {
      if (streamTracked) return;
      streamTracked = true;
      this.activeStreams += 1;
      activity = this.startActivity(req, relPath, mode.kind === "transcode" ? "transcode" : "remux");
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };
    const markEnd = () => {
      clearTimeout(firstByteTimer);
      this.activeTranscodes.delete(proc);
      if (!streamTracked) return;
      streamTracked = false;
      activity?.end();
      activity = null;
      this.activeStreams = Math.max(0, this.activeStreams - 1);
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };

    let stderrTail = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
    });

    let headersSent = false;
    const ensureHeaders = () => {
      if (headersSent) return;
      headersSent = true;
      clearTimeout(firstByteTimer);
      markStart();
      if (!res.headersSent) {
        res.writeHead(200, dlnaHeaders);
      }
    };

    const writeOut = (chunk: Buffer) => {
      ensureHeaders();
      activity?.addBytes(chunk.length);
      if (!res.writableEnded && !res.destroyed) {
        const ok = res.write(chunk);
        if (!ok) {
          proc.stdout?.pause();
          res.once("drain", () => proc.stdout?.resume());
        }
      }
    };
    proc.stdout?.on("data", writeOut);

    proc.once("error", (err) => {
      diagnosticLog("app", `[DLNA] Transcode spawn error for ${relPath}: ${err.message}`);
      stop();
      fail();
    });

    proc.once("close", (code) => {
      markEnd();
      upstreamReq.destroy();
      res.off("close", stop);
      const diagnostics = proc instanceof LiveGpuTranscode ? proc.diagnostics() : stderrTail.trim();
      if (code !== 0 && !res.destroyed) {
        diagnosticLog("app", `[DLNA] Transcode exited with code ${code} for ${relPath}: ${diagnostics}`);
      }
      const nvdecFailed = proc instanceof LiveGpuTranscode ? proc.nvdecStartupFailed() : isNvdecStartupError(stderrTail);
      // FFmpeg exits before any output when the CUDA device cannot be opened.
      if (nvdecSource && code !== 0 && code !== null && !headersSent && !stopped && nvdecFailed) {
        reportNvdecStartupFailure(ffmpeg, nvdecSource);
      } else if (hwDecode === "videotoolbox" && code !== 0 && code !== null && !headersSent && !stopped) {
        if (this.vtSoftwareDecode.size >= MAX_PROBE_CACHE_ENTRIES) {
          const oldest = this.vtSoftwareDecode.values().next().value;
          if (oldest) this.vtSoftwareDecode.delete(oldest);
        }
        this.vtSoftwareDecode.add(relPath);
        diagnosticLog("app", `[DLNA] VideoToolbox hardware decode failed at startup for ${relPath}; retrying on CPU next`);
      }
      if (code !== 0 || !headersSent) {
        fail();
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    });

    // Only the main process can access rclone. Never forward a TV-supplied
    // Range, credentials or encoding header to the FFmpeg input broker.
    const upstreamHeaders: http.OutgoingHttpHeaders = { "Accept-Encoding": "identity" };
    if (inputByteOffset > 0) upstreamHeaders.Range = `bytes=${inputByteOffset}-`;
    const upstreamReq = http.request({
      hostname: this.upstreamHost,
      port: this.upstreamPort,
      path: rawUrl,
      method: "GET",
      headers: upstreamHeaders,
      timeout: TRANSCODE_FIRST_BYTE_TIMEOUT_MS,
    }, (upstreamRes) => {
      upstreamReq.setTimeout(0);
      const expectedStatus = inputByteOffset > 0 ? 206 : 200;
      if (upstreamRes.statusCode !== expectedStatus || (upstreamRes.headers["content-encoding"] ?? "identity") !== "identity") {
        stop();
        return;
      }
      if (startSec > 0) {
        upstreamRes.on("data", () => {
          if (!headersSent) firstByteTimer.refresh();
        });
      }
      if (inputPrefix && !proc.stdin!.destroyed) {
        proc.stdin!.write(inputPrefix);
      }
      void pipeline(upstreamRes, proc.stdin!).catch(() => {
        if (this.activeTranscodes.has(proc)) stop();
      });
    });
    proc.stdin!.on("error", () => stop());
    upstreamReq.on("error", stop);
    upstreamReq.on("timeout", stop);
    res.once("close", stop);
    upstreamReq.end();
  }

  private forwardToUpstream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    classified: { kind: "control" } | { kind: "media"; relPath: string; isVideo: boolean; isSubtitle: boolean },
  ): void {
    const route = req.url?.split("?", 1)[0];
    if (this.deviceIcon && route === DEVICE_ICON_PATH && (req.method === "GET" || req.method === "HEAD")) {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": this.deviceIcon.length });
      res.end(req.method === "HEAD" ? undefined : this.deviceIcon);
      return;
    }
    const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers };
    forwardHeaders.host = `${this.bindHost}:${this.boundPort}`;
    // Avoid compressed XML/media so rewriting & 4 KiB header inspection operate on raw bytes.
    if (classified.kind === "control" || (classified.kind === "media" && classified.isVideo)) {
      forwardHeaders["accept-encoding"] = "identity";
    }

    const method = (req.method || "GET").toUpperCase();
    const isMediaGet = classified.kind === "media" && method === "GET";
    const needsInlineHeaderCheck =
      isMediaGet &&
      classified.isVideo &&
      isRangeStartingAtZero(req.headers.range) &&
      !this.verifiedMediaPaths.has(classified.relPath);

    let streamTracked = false;
    let activity: SharingStreamHandle | null = null;
    const markStreamStart = () => {
      if (streamTracked || !isMediaGet) return;
      streamTracked = true;
      this.activeStreams += 1;
      if (classified.kind === "media") activity = this.startActivity(req, classified.relPath, "direct");
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };
    const markStreamEnd = () => {
      if (!streamTracked) return;
      streamTracked = false;
      activity?.end();
      activity = null;
      this.activeStreams = Math.max(0, this.activeStreams - 1);
      this.policy.onActiveStreamsChange?.(this.activeStreams);
    };

    const upstreamReq = http.request(
      {
        hostname: this.upstreamHost,
        port: this.upstreamPort,
        path: req.url || "/",
        method,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode || 502;
        const contentType = String(upstreamRes.headers["content-type"] || "").toLowerCase();
        const isXmlOrSoap =
          classified.kind === "control" &&
          (contentType.includes("xml") || contentType.includes("text/"));

        if (isXmlOrSoap) {
          const chunks: Buffer[] = [];
          let total = 0;
          upstreamRes.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total <= MAX_XML_REWRITE_BYTES) {
              chunks.push(chunk);
            }
          });
          upstreamRes.on("end", () => {
            const rawBody = Buffer.concat(chunks).toString("utf8");
            let rewritten = rawBody
              .replaceAll(`${this.upstreamHost}:${this.upstreamPort}`, `${this.bindHost}:${this.boundPort}`)
              .replaceAll(`127.0.0.1:${this.upstreamPort}`, `${this.bindHost}:${this.boundPort}`)
              .replaceAll(`localhost:${this.upstreamPort}`, `${this.bindHost}:${this.boundPort}`);
            if (this.udnRewrite && route === "/rootDesc.xml") {
              rewritten = rewritten.replaceAll(this.udnRewrite.from, this.udnRewrite.to);
            }
            if (this.deviceIcon && route === "/rootDesc.xml" && statusCode === 200) {
              const icons = `<iconList><icon><mimetype>image/png</mimetype><width>120</width><height>120</height><depth>32</depth><url>${DEVICE_ICON_PATH}</url></icon></iconList>`;
              rewritten = rewritten.replace(/<iconList\s*\/>|<iconList>[\s\S]*?<\/iconList>/, "");
              rewritten = rewritten.replace("<serviceList>", icons + "<serviceList>");
            }
            if (rewritten.includes("&lt;DIDL-Lite")) {
              const baseUrl = `http://${this.bindHost}:${this.boundPort}`;
              const isLiveStream = this.ffmpegBin
                ? (relPath: string, sizeBytes: number) => this.liveStreamFor(relPath, sizeBytes)
                : undefined;
              const captions = (relPath: string, sidecars: string[]) => this.browseCaptions(baseUrl, relPath, sidecars);
              rewritten = rewritten.replace(/<Result>([\s\S]*?)<\/Result>/gi, (_m, inner: string) => {
                const unescaped = unescapeXmlText(inner);
                const updatedDidl = rewriteDidlLiteXml(unescaped, baseUrl, this.resolveMediaDisplay, isLiveStream, captions);
                return `<Result>${escapeXmlText(updatedDidl)}</Result>`;
              });
            }
            const outBuf = Buffer.from(rewritten, "utf8");
            const outHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers };
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = String(outBuf.length);
            if (!res.headersSent) {
              res.writeHead(statusCode, outHeaders);
            }
            res.end(outBuf);
          });
          upstreamRes.on("error", () => {
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain" });
              res.end("Bad Gateway");
            } else {
              res.destroy();
            }
          });
          return;
        }

        if (isMediaGet) upstreamRes.on("data", (chunk: Buffer) => activity?.addBytes(chunk.length));

        if (needsInlineHeaderCheck && statusCode >= 200 && statusCode < 300 && classified.kind === "media") {
          const buffered: Buffer[] = [];
          let bufferedLen = 0;
          let inspected = false;

          const finishInspection = () => {
            if (inspected) return;
            inspected = true;
            const prefix = Buffer.concat(buffered, Math.min(bufferedLen, HEADER_BYTES));
            try {
              assertVideoHeader(prefix, classified.relPath);
              this.verifiedMediaPaths.add(classified.relPath);
            } catch (err) {
              diagnosticLog("app", `[DLNA] Blocked media header for ${classified.relPath}: ${(err as Error).message}`);
              upstreamRes.destroy();
              if (!res.headersSent) {
                res.writeHead(403, { "Content-Type": "text/plain" });
                res.end("Forbidden: invalid video container header");
              }
              return;
            }

            markStreamStart();
            if (!res.headersSent) {
              res.writeHead(statusCode, upstreamRes.headers);
            }
            for (const chunk of buffered) {
              res.write(chunk);
            }
            buffered.length = 0;
            upstreamRes.pipe(res);
          };

          upstreamRes.on("data", (chunk: Buffer) => {
            if (inspected) return;
            buffered.push(chunk);
            bufferedLen += chunk.length;
            if (bufferedLen >= HEADER_BYTES) {
              upstreamRes.pause();
              finishInspection();
              upstreamRes.resume();
            }
          });
          upstreamRes.on("end", () => {
            if (!inspected) {
              finishInspection();
              if (!res.writableEnded) res.end();
            }
            markStreamEnd();
          });
          upstreamRes.on("close", markStreamEnd);
          upstreamRes.on("error", () => {
            markStreamEnd();
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain" });
              res.end("Bad Gateway");
            } else {
              res.destroy();
            }
          });
          res.on("close", () => {
            upstreamRes.destroy();
            markStreamEnd();
          });
          return;
        }

        // Standard streaming pass-through
        markStreamStart();
        if (!res.headersSent) {
          res.writeHead(statusCode, upstreamRes.headers);
        }
        upstreamRes.pipe(res);
        upstreamRes.on("end", markStreamEnd);
        upstreamRes.on("close", markStreamEnd);
        upstreamRes.on("error", () => {
          markStreamEnd();
          res.destroy();
        });
        res.on("close", () => {
          upstreamRes.destroy();
          markStreamEnd();
        });
      },
    );

    upstreamReq.on("error", () => {
      markStreamEnd();
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway");
      } else {
        res.destroy();
      }
    });

    req.on("close", () => {
      if (!req.complete) {
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  }
}

interface SsdpOptions {
  lanIp: string;
  proxyPort: number;
  uuid: string;
  serverLabel: string;
}

const SSDP_SEARCH_TARGETS = [
  "upnp:rootdevice",
  "urn:schemas-upnp-org:device:MediaServer:1",
  "urn:schemas-upnp-org:service:ContentDirectory:1",
  "urn:schemas-upnp-org:service:ConnectionManager:1",
];

class DlnaSsdpResponder {
  private readonly opts: SsdpOptions;
  private socket: dgram.Socket | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(opts: SsdpOptions) {
    this.opts = opts;
  }

  start(): void {
    if (this.socket || this.stopped) return;
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.socket = sock;

      sock.on("error", (err) => {
        diagnosticLog("app", `[DLNA][SSDP] UDP socket error (continuing without SSDP): ${err.message}`);
        this.closeSocket();
      });

      sock.on("message", (msg, rinfo) => {
        this.handleMessage(msg.toString("utf8"), rinfo);
      });

      sock.bind(SSDP_PORT, () => {
        if (this.stopped || !this.socket) return;
        try {
          sock.setMulticastInterface(this.opts.lanIp);
          sock.addMembership(SSDP_MULTICAST_ADDR, this.opts.lanIp);
          sock.setMulticastTTL(4);
        } catch (err) {
          diagnosticLog("app", `[DLNA][SSDP] Multicast setup warning: ${(err as Error).message}`);
        }
        this.sendNotify("ssdp:alive");
        this.announceTimer = setInterval(() => this.sendNotify("ssdp:alive"), 60_000);
        this.announceTimer.unref();
      });
    } catch (err) {
      diagnosticLog("app", `[DLNA][SSDP] Failed to start SSDP responder: ${(err as Error).message}`);
      this.closeSocket();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.announceTimer) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.socket) {
      try {
        this.sendNotify("ssdp:byebye");
      } catch {
        // Best-effort byebye
      }
      this.closeSocket();
    }
  }

  private closeSocket(): void {
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try {
        sock.close();
      } catch {
        // Ignore close error
      }
    }
  }

  private locationUrl(): string {
    return `http://${this.opts.lanIp}:${this.opts.proxyPort}/rootDesc.xml`;
  }

  private usnFor(target: string): string {
    if (target === `uuid:${this.opts.uuid}`) return target;
    return `uuid:${this.opts.uuid}::${target}`;
  }

  private sendNotify(nts: "ssdp:alive" | "ssdp:byebye"): void {
    if (!this.socket) return;
    const targets = [`uuid:${this.opts.uuid}`, ...SSDP_SEARCH_TARGETS];
    for (const nt of targets) {
      const lines = [
        "NOTIFY * HTTP/1.1",
        `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
        `NT: ${nt}`,
        `NTS: ${nts}`,
        `USN: ${this.usnFor(nt)}`,
        ...(nts === "ssdp:alive"
          ? [
              `LOCATION: ${this.locationUrl()}`,
              "CACHE-CONTROL: max-age=1800",
              `SERVER: ${this.opts.serverLabel}`,
            ]
          : []),
        "",
        "",
      ];
      const payload = Buffer.from(lines.join("\r\n"), "utf8");
      try {
        this.socket.send(payload, 0, payload.length, SSDP_PORT, SSDP_MULTICAST_ADDR);
      } catch {
        // Ignore transient UDP send errors
      }
    }
  }

  private handleMessage(raw: string, rinfo: dgram.RemoteInfo): void {
    if (!this.socket || !raw.startsWith("M-SEARCH ")) return;
    if (!normalizeClientIp(rinfo.address)) return;
    const stMatch = /^ST:\s*(.+)$/im.exec(raw);
    if (!stMatch) return;
    const st = stMatch[1].trim();
    const uuidTarget = `uuid:${this.opts.uuid}`;
    const matchedTargets =
      st === "ssdp:all"
        ? [uuidTarget, ...SSDP_SEARCH_TARGETS]
        : st === uuidTarget || SSDP_SEARCH_TARGETS.includes(st)
          ? [st]
          : [];

    for (const target of matchedTargets) {
      const lines = [
        "HTTP/1.1 200 OK",
        "CACHE-CONTROL: max-age=1800",
        `DATE: ${new Date().toUTCString()}`,
        "EXT:",
        `LOCATION: ${this.locationUrl()}`,
        `SERVER: ${this.opts.serverLabel}`,
        `ST: ${target}`,
        `USN: ${this.usnFor(target)}`,
        "",
        "",
      ];
      const payload = Buffer.from(lines.join("\r\n"), "utf8");
      try {
        this.socket.send(payload, 0, payload.length, rinfo.port, rinfo.address);
      } catch {
        // Ignore transient UDP send errors
      }
    }
  }
}
