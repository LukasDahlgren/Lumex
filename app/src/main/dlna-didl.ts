// DIDL-Lite rewriting for the DLNA proxy: media URLs, durations, bitrates and subtitle resources.
import http from "node:http";
import path from "node:path";
import { indexedTextOrdinals, type MatroskaSubtitleIndex } from "./matroska-subtitles";
import { DLNA_SUBTITLE_RE, classifyDlnaRequest } from "./dlna-access";

export const MAX_XML_REWRITE_BYTES = 10 * 1024 * 1024;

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

export function escapeXmlText(value: string): string {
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

export function unescapeXmlText(value: string): string {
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

export const LIVE_STREAM_DLNA_FEATURES = "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000";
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
