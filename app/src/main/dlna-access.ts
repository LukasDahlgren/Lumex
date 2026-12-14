// Request filtering for the DLNA proxy: client IPs, allowed methods and UPnP/media paths.
import http from "node:http";
import path from "node:path";
import type { DlnaPendingDevice } from "../shared/types";
import { VIDEO_EXTS } from "./config";

export const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "SUBSCRIBE", "UNSUBSCRIBE"]);
export const ALLOWED_SUBTITLE_EXTS = new Set([".srt"]);
/** Embedded text subtitles of a shared movie, served as SRT: `/dlna-subs/<n>.srt?path=<movie>`. */
export const DLNA_SUBTITLE_RE = /^\/dlna-subs\/(\d{1,3})\.srt$/;

export function dlnaSubtitleTrackUrl(baseUrl: string, relPath: string, ordinal: number): string {
  return `${baseUrl}/dlna-subs/${ordinal}.srt?path=${encodeURIComponent(relPath)}`;
}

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

export function isRangeStartingAtZero(rangeHeader: string | undefined): boolean {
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
