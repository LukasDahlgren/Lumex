/**
 * Web Sharing pass 2: text subtitles as WebVTT. The bundled FFmpeg builds (build-mac-ffmpeg.sh,
 * build-windows-ffmpeg.sh) have no WebVTT muxer, so FFmpeg writes SRT and this module converts it.
 */
import { REMUX_ALLOCATION_ARGS } from "./remux-input";

/** Largest WebVTT kept per track; a feature film is typically 50-150 KiB. */
export const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;
/** Total WebVTT kept in memory across movies. */
export const MAX_SUBTITLE_CACHE_BYTES = 24 * 1024 * 1024;

const SRT_TIME = /(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})/g;

/** SRT (as FFmpeg writes it) to WebVTT. Markup other than <b>/<i>/<u> is dropped. */
export function srtToVtt(srt: string): string {
  const text = srt.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const out: string[] = ["WEBVTT", ""];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l, i, all) => !(i === 0 && /^\d+$/.test(l.trim()) && all.length > 1));
    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx < 0) continue;
    const timing = lines[timingIdx].replace(SRT_TIME, (_m, h, m, s, ms) =>
      `${String(h).padStart(2, "0")}:${m}:${s}.${String(ms).padEnd(3, "0")}`);
    const times = /^\s*(\d{2,3}:\d{2}:\d{2}\.\d{3})\s*-->\s*(\d{2,3}:\d{2}:\d{2}\.\d{3})/.exec(timing);
    if (!times) continue;
    const body = lines.slice(timingIdx + 1)
      .map((l) => sanitizeCueText(l))
      .filter((l) => l.length > 0);
    if (!body.length) continue;
    out.push(`${times[1]} --> ${times[2]}`, ...body, "");
  }
  return out.join("\n");
}

function sanitizeCueText(line: string): string {
  // "-->" inside cue text would end the cue early; tags other than b/i/u are removed.
  return line
    .replace(/-->/g, "->")
    .replace(/<(\/?)(b|i|u)>/gi, "\u0000$1$2\u0001")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?!amp;|lt;|gt;|nbsp;|lrm;|rlm;)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\u0000(\/?)(b|i|u)\u0001/gi, (_m, slash, tag) => `<${slash}${String(tag).toLowerCase()}>`)
    .replace(/[\u0002-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trimEnd();
}

/** FFmpeg arguments: read the movie on stdin, write subtitle stream `ordinal` as SRT to stdout. */
export function buildSubtitleArgs(ordinal: number, formats: string): string[] {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 127) throw new Error("Invalid subtitle track");
  return [
    "-hide_banner", "-nostdin", "-loglevel", "error",
    ...REMUX_ALLOCATION_ARGS,
    "-protocol_whitelist", "pipe",
    "-format_whitelist", formats,
    "-i", "pipe:0",
    "-map", `0:s:${ordinal}`,
    "-vn", "-an", "-dn",
    "-map_metadata", "-1",
    "-map_chapters", "-1",
    "-c:s", "srt",
    "-f", "srt",
    "pipe:1",
  ];
}

/** Small LRU of finished WebVTT documents, bounded by total bytes. */
export class SubtitleCache {
  private readonly entries = new Map<string, string>();
  private bytes = 0;

  constructor(private readonly maxBytes = MAX_SUBTITLE_CACHE_BYTES) {}

  get(key: string): string | undefined {
    const v = this.entries.get(key);
    if (v === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, v);
    return v;
  }

  set(key: string, vtt: string): void {
    const size = Buffer.byteLength(vtt);
    if (size > this.maxBytes) return;
    this.delete(key);
    this.entries.set(key, vtt);
    this.bytes += size;
    for (const [k, v] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.entries.delete(k);
      this.bytes -= Buffer.byteLength(v);
    }
  }

  delete(key: string): void {
    const v = this.entries.get(key);
    if (v === undefined) return;
    this.entries.delete(key);
    this.bytes -= Buffer.byteLength(v);
  }

  deletePrefix(prefix: string): void {
    for (const k of Array.from(this.entries.keys())) if (k.startsWith(prefix)) this.delete(k);
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  get size(): number {
    return this.bytes;
  }
}
