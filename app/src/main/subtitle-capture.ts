/**
 * Saves the picture (PGS) and styled (ASS) subtitles that a cleaned movie leaves out, while the movie
 * passes through once. The sandboxed FFmpeg worker that writes the clean movie also copies these tracks
 * into a second, subtitle-only Matroska stream on an inherited pipe. This module splits that stream into
 * `.sup` files and plain SRT. Everything is bounded, and no problem here ever stops the movie itself.
 */
import { children, readUint, readVint } from "./matroska-index";
import { assBlockText, buildSrt, MAX_SRT_BYTES } from "./matroska-subtitles";
import { trimTrailingNuls } from "./subtitle-text";
import type { RemuxTrack } from "./track-policy";

/** A full-length Blu-ray track is 20-60 MiB. */
export const MAX_SUP_BYTES = 64 * 1024 * 1024;
export const MAX_CAPTURE_BYTES = 512 * 1024 * 1024;
const MAX_ELEMENT_BYTES = 4 * 1024 * 1024;
const MAX_ASS_LINES = 50_000;
const DEFAULT_LINE_MS = 3000;
const WRITE_BYTES = 1024 * 1024;

const ID = {
  Segment: 0x18538067, Info: 0x1549a966, TimestampScale: 0x2ad7b1, Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7,
  Cluster: 0x1f43b675, Timestamp: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1, BlockDuration: 0x9b,
} as const;
const COLLECTED: ReadonlySet<number> = new Set([ID.Info, ID.Tracks, ID.Timestamp, ID.SimpleBlock, ID.BlockGroup]);
const PGS_SEGMENTS: ReadonlySet<number> = new Set([0x14, 0x15, 0x16, 0x17, 0x80]);

export const isPgs = (track: RemuxTrack): boolean => track.codec === "hdmv_pgs_subtitle";

/** Where one track's data is written. Methods may throw; the track then counts as failed. */
export interface CaptureFile { filename: string; write(data: Buffer): void; close(): void; remove(): void }

export interface CapturedSubtitle { track: RemuxTrack; filename: string }
export interface CaptureResult {
  saved: CapturedSubtitle[];
  /** Tracks whose subtitles could not be saved completely. */
  failed: Array<{ track: RemuxTrack; error: string }>;
}

interface TrackState {
  track: RemuxTrack;
  file?: CaptureFile;
  chunks: Buffer[];
  buffered: number;
  bytes: number;
  lines: Array<{ start: number; end: number; text: string }>;
  seen: Set<string>;
  error?: string;
}

/** PGS segments as they are stored in Matroska, with the `.sup` header each one needs outside of it. */
export function supSegments(payload: Buffer, timeMs: number): Buffer {
  const parts: Buffer[] = [];
  for (let at = 0; at + 3 <= payload.length;) {
    const end = at + 3 + payload.readUInt16BE(at + 1);
    // The rest of a damaged block says nothing reliable.
    if (!PGS_SEGMENTS.has(payload[at]) || end > payload.length) break;
    const header = Buffer.alloc(10);
    header.write("PG", 0, "latin1");
    header.writeUInt32BE(Math.min(0xffffffff, Math.max(0, Math.round(timeMs * 90))), 2);
    parts.push(header, payload.subarray(at, end));
    at = end;
  }
  return Buffer.concat(parts);
}

export class SubtitleCapture {
  private readonly tracks: TrackState[];
  private pending: Buffer = Buffer.alloc(0);
  private skip = 0;
  private total = 0;
  private scaleMs = 1;
  private clusterTime = 0;
  /** FFmpeg's track numbers, in the order the tracks were mapped. */
  private numbers: number[] = [];
  private broken?: string;
  private result?: CaptureResult;

  /** `tracks` in the order FFmpeg maps them. */
  constructor(tracks: readonly RemuxTrack[], private readonly open: (extension: "sup" | "srt") => CaptureFile,
    private readonly maxBytes = MAX_CAPTURE_BYTES) {
    this.tracks = tracks.map((track) => ({ track, chunks: [], buffered: 0, bytes: 0, lines: [], seen: new Set() }));
  }

  /** Never throws: the caller keeps reading the pipe whatever happens to the subtitles. */
  push(chunk: Uint8Array): void {
    if (this.broken || this.result) return;
    try {
      this.parse(chunk);
    } catch (error) {
      this.broken = error instanceof Error ? error.message : String(error);
      this.pending = Buffer.alloc(0);
    }
  }

  /** `complete` is false when the worker did not finish; nothing is kept then. Safe to repeat. */
  end(complete: boolean): CaptureResult {
    if (this.result) return this.result;
    if (complete && !this.broken && (this.skip || this.pending.length || this.numbers.length !== this.tracks.length)) this.broken = "The subtitles were cut off.";
    const result: CaptureResult = this.result = { saved: [], failed: [] };
    for (const state of this.tracks) {
      let kept = false;
      try {
        state.error ??= complete ? this.broken : "The movie was not finished.";
        if (!state.error && !isPgs(state.track) && state.lines.length) {
          const srt = Buffer.from(buildSrt(state.lines), "utf8");
          state.file = this.open("srt");
          state.file.write(srt);
        } else if (!state.error) this.flush(state);
        state.file?.close();
        kept = !state.error && state.file !== undefined;
        // A track without any subtitles has nothing to save, which is not a failure.
        if (kept) result.saved.push({ track: state.track, filename: state.file!.filename });
      } catch (error) {
        kept = false;
        state.error = error instanceof Error ? error.message : String(error);
      }
      if (state.error) result.failed.push({ track: state.track, error: state.error });
      if (!kept) this.drop(state);
      state.lines = [];
      state.seen.clear();
    }
    return result;
  }

  private drop(state: TrackState): void {
    state.chunks = [];
    state.buffered = 0;
    try { state.file?.close(); } catch { /* Already closed. */ }
    try { state.file?.remove(); } catch { /* Swept on the next launch. */ }
    state.file = undefined;
  }

  /** The stream comes from Lumex's own muxer, so only the elements it writes are understood. */
  private parse(chunk: Uint8Array): void {
    const data = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let at = 0;
    while (at < data.length) {
      if (this.skip) {
        const count = Math.min(this.skip, data.length - at);
        this.skip -= count;
        at += count;
        continue;
      }
      const id = readVint(data, at, true, 4);
      const size = id && readVint(data, at + id.length, false, 8);
      if (id === null || size === null) throw new Error("The subtitle stream is damaged.");
      if (!id || !size) break;
      const body = at + id.length + size.length;
      // Their children are read like any other element.
      if (id.value === ID.Segment || id.value === ID.Cluster) { at = body; continue; }
      if (size.unknown) throw new Error("The subtitle stream is damaged.");
      if (!COLLECTED.has(id.value)) { at = body; this.skip = size.value; continue; }
      if (size.value > MAX_ELEMENT_BYTES) throw new Error("A subtitle picture is too large.");
      if (body + size.value > data.length) break;
      this.element(id.value, data.subarray(body, body + size.value));
      at = body + size.value;
    }
    this.pending = Buffer.from(data.subarray(at));
  }

  private element(id: number, body: Buffer): void {
    if (id === ID.Info) {
      for (const field of children(body)) if (field.id === ID.TimestampScale) this.scaleMs = readUint(field.body) / 1e6;
    } else if (id === ID.Tracks) {
      for (const entry of children(body)) {
        if (entry.id !== ID.TrackEntry) continue;
        for (const field of children(entry.body)) if (field.id === ID.TrackNumber) this.numbers.push(readUint(field.body));
      }
    } else if (id === ID.Timestamp) this.clusterTime = readUint(body);
    else if (id === ID.SimpleBlock) this.block(body);
    else {
      let block: Uint8Array | undefined;
      let duration: number | undefined;
      for (const field of children(body)) {
        if (field.id === ID.Block) block = field.body;
        if (field.id === ID.BlockDuration) duration = readUint(field.body);
      }
      if (block) this.block(block, duration);
    }
  }

  private block(body: Uint8Array, duration?: number): void {
    const data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const number = readVint(data, 0, false, 8);
    if (!number || data.length < number.length + 3) throw new Error("The subtitle stream is damaged.");
    const state = this.tracks[this.numbers.indexOf(number.value)];
    if (!state || state.error) return;
    const timeMs = (this.clusterTime + data.readInt16BE(number.length)) * this.scaleMs;
    const payload = data.subarray(number.length + 3);
    try {
      if (isPgs(state.track)) this.addPgs(state, supSegments(payload, timeMs));
      else this.addAss(state, payload, timeMs, duration === undefined ? DEFAULT_LINE_MS : duration * this.scaleMs);
    } catch (error) {
      // One track's problem, such as a full disk, leaves the others alone.
      state.error = error instanceof Error ? error.message : String(error);
      this.drop(state);
    }
  }

  private addPgs(state: TrackState, segments: Buffer): void {
    if (!segments.length) return;
    state.bytes += segments.length;
    this.total += segments.length;
    if (state.bytes > MAX_SUP_BYTES || this.total > this.maxBytes) throw new Error("The subtitle track is too large.");
    state.chunks.push(segments);
    state.buffered += segments.length;
    if (state.buffered >= WRITE_BYTES) this.flush(state);
  }

  private flush(state: TrackState): void {
    if (!state.buffered) return;
    state.file ??= this.open("sup");
    state.file.write(Buffer.concat(state.chunks));
    state.chunks = [];
    state.buffered = 0;
  }

  private addAss(state: TrackState, payload: Buffer, timeMs: number, durationMs: number): void {
    // SRT players show basic HTML tags, but these sidecars are meant to be plain text.
    const text = assBlockText(trimTrailingNuls(payload.toString("utf8")))?.replace(/<\/?[biu]>/g, "").trim();
    if (!text) return;
    const line = { start: timeMs / 1000, end: (timeMs + durationMs) / 1000, text };
    // Layered effects repeat the same words at the same time.
    const key = `${line.start}|${line.end}|${text}`;
    if (state.seen.has(key)) return;
    state.seen.add(key);
    state.bytes += Buffer.byteLength(text) + 48;
    if (state.bytes > MAX_SRT_BYTES || state.lines.length >= MAX_ASS_LINES) throw new Error("The subtitle track is too large.");
    state.lines.push(line);
  }
}
