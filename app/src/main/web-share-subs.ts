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
const VTT_SHORT_TIME = /(^|\s)(\d{2}):(\d{2})[,.](\d{1,3})(?=\s|$)/g;

/** SRT or WebVTT to sanitized WebVTT. Markup other than <b>/<i>/<u> is dropped. */
export function srtToVtt(srt: string): string {
  const text = srt.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const out: string[] = ["WEBVTT", ""];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l, i, all) => !(i === 0 && /^\d+$/.test(l.trim()) && all.length > 1));
    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx < 0) continue;
    const timing = lines[timingIdx]
      .replace(SRT_TIME, (_m, h, m, s, ms) => `${String(h).padStart(2, "0")}:${m}:${s}.${String(ms).padEnd(3, "0")}`)
      .replace(VTT_SHORT_TIME, (_m, lead, m, s, ms) => `${lead}00:${m}:${s}.${String(ms).padEnd(3, "0")}`);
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

function assTimeToVtt(raw: string): string | null {
  const m = /^(\d{1,3}):(\d{2}):(\d{2})[.:](\d{1,3})$/.exec(raw.trim());
  if (!m) return null;
  const frac = m[4].length === 2 ? `${m[4]}0` : m[4].padEnd(3, "0").slice(0, 3);
  return `${String(m[1]).padStart(2, "0")}:${m[2]}:${m[3]}.${frac}`;
}

function assDialogueToLines(dialogue: string): string[] {
  if (/\{[^}]*\\p[1-9]/.test(dialogue)) return [];
  let open = { i: false, b: false, u: false };
  const styled = dialogue.replace(/\{([^}]*)\}/g, (_m, tags: string) => {
    let html = "";
    for (const m of tags.matchAll(/\\([ibu])(\d)/g)) {
      const tag = m[1] as "i" | "b" | "u";
      const on = m[2] !== "0";
      if (on && !open[tag]) html += `<${tag}>`;
      if (!on && open[tag]) html += `</${tag}>`;
      open = { ...open, [tag]: on };
    }
    if (/\\r(?![a-z])/.test(tags)) {
      for (const tag of ["u", "b", "i"] as const) if (open[tag]) html += `</${tag}>`;
      open = { i: false, b: false, u: false };
    }
    return html;
  }).replace(/\\N|\\n/g, "\n").replace(/\\h/g, " ");
  const closing = (["u", "b", "i"] as const).filter((t) => open[t]).map((t) => `</${t}>`).join("");
  return (styled + closing)
    .split("\n")
    .map((l) => sanitizeCueText(l.trim()))
    .filter((l) => l.length > 0);
}

/** ASS/SSA script to sanitized WebVTT. */
export function assToVtt(ass: string): string {
  const text = ass.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const out: string[] = ["WEBVTT", ""];
  let startIdx = 1;
  let endIdx = 2;
  let textIdx = 9;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (/^Format:/i.test(line)) {
      const cols = line.slice(line.indexOf(":") + 1).split(",").map((c) => c.trim().toLowerCase());
      const s = cols.indexOf("start");
      const e = cols.indexOf("end");
      const t = cols.indexOf("text");
      if (s >= 0 && e >= 0 && t >= 0) {
        startIdx = s;
        endIdx = e;
        textIdx = t;
      }
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;
    const payload = line.slice(line.indexOf(":") + 1);
    const fields: string[] = [];
    let pos = 0;
    for (let i = 0; i < textIdx; i += 1) {
      const comma = payload.indexOf(",", pos);
      if (comma < 0) { pos = -1; break; }
      fields.push(payload.slice(pos, comma));
      pos = comma + 1;
    }
    if (pos < 0) continue;
    fields.push(payload.slice(pos));
    const start = assTimeToVtt(fields[startIdx] ?? "");
    const end = assTimeToVtt(fields[endIdx] ?? "");
    if (!start || !end) continue;
    const body = assDialogueToLines(fields[textIdx] ?? "");
    if (!body.length) continue;
    out.push(`${start} --> ${end}`, ...body, "");
  }
  return out.join("\n");
}

/** Convert SRT, WebVTT, or ASS/SSA text to sanitized WebVTT. */
export function subtitleToVtt(raw: string): string {
  const trimmed = raw.replace(/^\uFEFF/, "");
  if (!trimmed.includes("-->") && /(?:^|\r?\n)\s*(?:\[Events\]|Dialogue:)/i.test(trimmed)) {
    return assToVtt(trimmed);
  }
  return srtToVtt(trimmed);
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
