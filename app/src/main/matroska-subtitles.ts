import zlib from "node:zlib";
import { matroskaAppendedCues, matroskaIndexLayout, readMatroskaCues } from "./matroska";
import { decodePgsBlocks, type PgsRawBlock, type PgsSubtitlePage } from "./pgs-decoder";
import { assDialogueLines, trimTrailingNuls } from "./subtitle-text";

/**
 * Embedded text subtitles from a Matroska file without reading the whole movie.
 *
 * FFmpeg (when it can seek) and mkvmerge index every subtitle block in the Cues with its cluster,
 * its position inside the cluster (CueRelativePosition) and its duration (CueDuration). With the
 * header and the Cues, each subtitle line is one small range read, so a cloud movie's subtitles
 * cost a few hundred KiB of reads instead of the whole file. Lumex's streaming uploads index
 * subtitle blocks the same way (matroska-index.ts).
 *
 * Output is SRT, which TVs accept directly (DLNA CaptionInfo.sec) and web-share-subs.ts turns
 * into WebVTT for browsers.
 */

export type RangeReader = (start: number, end: number, signal?: AbortSignal) => Promise<Buffer>;

export interface MatroskaSubtitleTrack {
  /** Index among the file's subtitle tracks, in Tracks order (FFmpeg `0:s:N`). */
  ordinal: number;
  number: number;
  codecId: string;
  /** "text" tracks can be turned into SRT here; "image" ones (PGS, VobSub) only burned in. */
  kind: "text" | "image" | "other";
  language?: string;
  name?: string;
  default: boolean;
  forced: boolean;
  /** Content compression applied to every block (mkvmerge header stripping, zlib). */
  compression?: { algo: number; settings?: Buffer };
  /** Encrypted content cannot be read. */
  encrypted: boolean;
}

export interface MatroskaSubtitleCue {
  track: number;
  /** Absolute file offset of the cluster element. */
  clusterOffset: number;
  /** Offset of the block element from the start of the cluster's data. */
  relativePosition: number;
  /** Segment ticks (TimestampScale units). */
  time: number;
  duration?: number;
}

export interface MatroskaSubtitleIndex {
  segmentData: number;
  timestampScale: number;
  tracks: MatroskaSubtitleTrack[];
  /** Cue points of subtitle blocks that carry a relative position, by track number. */
  cues: Map<number, MatroskaSubtitleCue[]>;
}

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  Language: 0x22b59c,
  LanguageBCP47: 0x22b59d,
  Name: 0x536e,
  FlagDefault: 0x88,
  FlagForced: 0x55aa,
  ContentEncodings: 0x6d80,
  ContentEncoding: 0x6240,
  ContentCompression: 0x5034,
  ContentCompAlgo: 0x4254,
  ContentCompSettings: 0x4255,
  ContentEncryption: 0x5035,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  CueRelativePosition: 0xf0,
  CueDuration: 0xb2,
  Cluster: 0x1f43b675,
  BlockGroup: 0xa0,
  Block: 0xa1,
  SimpleBlock: 0xa3,
  BlockDuration: 0x9b,
} as const;

const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 16 * 1024;
const MAX_HEADER_ELEMENT_BYTES = 8 * 1024 * 1024;
const MAX_CUES_BYTES = 16 * 1024 * 1024;
const MAX_LEVEL1_HOPS = 24;
/** A text subtitle line is a few hundred bytes; PGS bitmaps are typically a few KiB. */
const BLOCK_WINDOW_BYTES = 4096;
const PGS_BLOCK_WINDOW_BYTES = 16 * 1024;
const MAX_BLOCK_BYTES = 512 * 1024;
/** Lookbehind/lookahead margin around a PGS page window so epoch state and clear-screen blocks are included. */
const PGS_WINDOW_MARGIN_SEC = 15;
/** Reads closer than this are merged into one range request. */
const MERGE_GAP_BYTES = 128 * 1024;
const MAX_MERGED_READ_BYTES = 1024 * 1024;
export const MAX_SUBTITLE_CUES = 50_000;
/**
 * Raw and decompressed block bytes held for one request. A film's text track is well under 1 MiB
 * and a PGS page a few MiB; a crafted index can point thousands of cues at large blocks.
 */
const MAX_TEXT_TRACK_BYTES = 16 * 1024 * 1024;
const MAX_PGS_PAGE_BYTES = 32 * 1024 * 1024;
const READ_CONCURRENCY = 4;
const DEFAULT_BLOCK_CACHE_ENTRIES = 2000;
const DEFAULT_BLOCK_CACHE_BYTES = 16 * 1024 * 1024;
/** Lines without a duration stay up this long (ticks are converted with the file's scale). */
const DEFAULT_LINE_SEC = 3;
const MAX_LINE_SEC = 30;
export const MAX_SRT_BYTES = 4 * 1024 * 1024;

const TEXT_CODECS = new Set(["S_TEXT/UTF8", "S_TEXT/ASCII", "S_TEXT/ASS", "S_TEXT/SSA", "S_ASS", "S_SSA", "S_TEXT/WEBVTT"]);
const IMAGE_CODECS = new Set(["S_HDMV/PGS", "S_VOBSUB", "S_DVBSUB", "S_IMAGE/BMP"]);

// ---------- EBML ----------

interface Element { id: number; offset: number; data: number; size?: number; end?: number }

function vint(buf: Buffer, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | undefined {
  if (offset >= buf.length) return undefined;
  const first = buf[offset];
  if (!first) return undefined;
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) { mask >>= 1; length += 1; }
  if (length > 8 || offset + length > buf.length) return undefined;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + buf[offset + i];
    allOnes &&= buf[offset + i] === 0xff;
  }
  const unknown = !keepMarker && allOnes;
  if (!unknown && !Number.isSafeInteger(value)) return undefined;
  return { value, length, unknown };
}

/** Element header at `offset` in `buf`, whose first byte is at absolute position `base`. */
function elementAt(buf: Buffer, offset: number, base = 0): Element | undefined {
  const id = vint(buf, offset, true);
  if (!id || id.length > 4) return undefined;
  const size = vint(buf, offset + id.length, false);
  if (!size) return undefined;
  const data = base + offset + id.length + size.length;
  return size.unknown
    ? { id: id.value, offset: base + offset, data }
    : { id: id.value, offset: base + offset, data, size: size.value, end: data + size.value };
}

function uint(buf: Buffer, start: number, end: number): number | undefined {
  if (end <= start || end - start > 8 || end > buf.length) return undefined;
  let v = 0;
  for (let i = start; i < end; i += 1) v = v * 256 + buf[i];
  return Number.isSafeInteger(v) ? v : undefined;
}

/** Child elements of buf[start, end) (relative offsets). */
function* children(buf: Buffer, start: number, end: number): Generator<Element> {
  for (let o = start; o < end;) {
    const el = elementAt(buf, o);
    if (!el || el.end === undefined || el.end > end) return;
    yield el;
    o = el.end;
  }
}

function text(buf: Buffer, el: Element): string {
  return trimTrailingNuls(buf.subarray(el.data, el.end).toString("utf8"));
}

// ---------- header ----------

/** Subtitle tracks of a Tracks element (header included). */
export function parseSubtitleTracks(tracks: Buffer): MatroskaSubtitleTrack[] {
  const head = elementAt(tracks, 0);
  if (!head || head.id !== ID.Tracks || head.end === undefined) return [];
  const out: MatroskaSubtitleTrack[] = [];
  let ordinal = 0;
  for (const entry of children(tracks, head.data, Math.min(head.end, tracks.length))) {
    if (entry.id !== ID.TrackEntry) continue;
    let number: number | undefined;
    let type: number | undefined;
    let codecId = "";
    let language: string | undefined;
    let bcp47: string | undefined;
    let name: string | undefined;
    let isDefault = true;
    let forced = false;
    let compression: MatroskaSubtitleTrack["compression"];
    let encrypted = false;
    for (const f of children(tracks, entry.data, entry.end!)) {
      if (f.id === ID.TrackNumber) number = uint(tracks, f.data, f.end!);
      else if (f.id === ID.TrackType) type = uint(tracks, f.data, f.end!);
      else if (f.id === ID.CodecID) codecId = text(tracks, f);
      else if (f.id === ID.Language) language = text(tracks, f);
      else if (f.id === ID.LanguageBCP47) bcp47 = text(tracks, f);
      else if (f.id === ID.Name) name = text(tracks, f).slice(0, 120);
      else if (f.id === ID.FlagDefault) isDefault = uint(tracks, f.data, f.end!) !== 0;
      else if (f.id === ID.FlagForced) forced = uint(tracks, f.data, f.end!) === 1;
      else if (f.id === ID.ContentEncodings) {
        for (const enc of children(tracks, f.data, f.end!)) {
          if (enc.id !== ID.ContentEncoding) continue;
          for (const part of children(tracks, enc.data, enc.end!)) {
            if (part.id === ID.ContentEncryption) encrypted = true;
            if (part.id !== ID.ContentCompression) continue;
            let algo = 0;
            let settings: Buffer | undefined;
            for (const c of children(tracks, part.data, part.end!)) {
              if (c.id === ID.ContentCompAlgo) algo = uint(tracks, c.data, c.end!) ?? 0;
              if (c.id === ID.ContentCompSettings) settings = Buffer.from(tracks.subarray(c.data, c.end));
            }
            compression = { algo, ...(settings ? { settings } : {}) };
          }
        }
      }
    }
    if (type !== 0x11 || number === undefined) continue;
    const lang = (bcp47 || language || "eng").toLowerCase().split(/[-_]/)[0];
    out.push({
      ordinal: ordinal++,
      number,
      codecId,
      kind: TEXT_CODECS.has(codecId) ? "text" : IMAGE_CODECS.has(codecId) ? "image" : "other",
      ...(lang && /^[a-z]{2,3}$/.test(lang) && lang !== "und" ? { language: lang } : {}),
      ...(name ? { name } : {}),
      // Matroska's FlagDefault defaults to 1, but nearly every muxer writes it; absent means "on".
      default: isDefault,
      forced,
      ...(compression ? { compression } : {}),
      encrypted,
    });
  }
  return out;
}

/** Subtitle cue points (with relative positions) of a Cues element (header included). */
export function parseSubtitleCues(cues: Buffer, segmentData: number, tracks: Set<number>): Map<number, MatroskaSubtitleCue[]> {
  const out = new Map<number, MatroskaSubtitleCue[]>();
  const head = elementAt(cues, 0);
  if (!head || head.id !== ID.Cues) return out;
  let count = 0;
  const end = head.end === undefined ? cues.length : Math.min(head.end, cues.length);
  for (const point of children(cues, head.data, end)) {
    if (point.id !== ID.CuePoint) continue;
    let time: number | undefined;
    const positions: Array<Omit<MatroskaSubtitleCue, "time">> = [];
    for (const field of children(cues, point.data, point.end!)) {
      if (field.id === ID.CueTime) time = uint(cues, field.data, field.end!);
      else if (field.id === ID.CueTrackPositions) {
        let track: number | undefined;
        let cluster: number | undefined;
        let rel: number | undefined;
        let duration: number | undefined;
        for (const sub of children(cues, field.data, field.end!)) {
          if (sub.id === ID.CueTrack) track = uint(cues, sub.data, sub.end!);
          else if (sub.id === ID.CueClusterPosition) cluster = uint(cues, sub.data, sub.end!);
          else if (sub.id === ID.CueRelativePosition) rel = uint(cues, sub.data, sub.end!);
          else if (sub.id === ID.CueDuration) duration = uint(cues, sub.data, sub.end!);
        }
        if (track === undefined || cluster === undefined || rel === undefined || !tracks.has(track) || positions.length >= MAX_SUBTITLE_CUES) continue;
        positions.push({ track, clusterOffset: segmentData + cluster, relativePosition: rel, ...(duration !== undefined ? { duration } : {}) });
      }
    }
    if (time === undefined) continue;
    for (const p of positions) {
      let list = out.get(p.track);
      if (!list) out.set(p.track, list = []);
      list.push({ ...p, time });
      if (++count >= MAX_SUBTITLE_CUES) return out;
    }
  }
  return out;
}

function seekPositions(seekHead: Buffer, segmentData: number, wanted: number): number[] {
  const el = elementAt(seekHead, 0);
  if (!el || el.end === undefined) return [];
  const out: number[] = [];
  for (const seek of children(seekHead, el.data, Math.min(el.end, seekHead.length))) {
    if (seek.id !== ID.Seek) continue;
    let id: number | undefined;
    let pos: number | undefined;
    for (const f of children(seekHead, seek.data, seek.end!)) {
      if (f.id === ID.SeekID) id = uint(seekHead, f.data, f.end!);
      if (f.id === ID.SeekPosition) pos = uint(seekHead, f.data, f.end!);
    }
    if (id === wanted && pos !== undefined) out.push(segmentData + pos);
  }
  return out;
}

/**
 * Reads the header and Cues of a Matroska file with a few bounded range reads and returns its
 * subtitle tracks and their indexed blocks. Throws when the file is not Matroska or has no Cues.
 */
export async function readMatroskaSubtitleIndex(read: RangeReader, size: number, signal?: AbortSignal): Promise<MatroskaSubtitleIndex> {
  if (!(size > 0)) throw new Error("Empty file");
  const head = await read(0, Math.min(size, HEAD_BYTES) - 1, signal);
  const ebml = elementAt(head, 0);
  if (!ebml || ebml.id !== ID.EBML || ebml.end === undefined) throw new Error("Not a Matroska file");
  const segment = elementAt(head, ebml.end);
  if (!segment || segment.id !== ID.Segment) throw new Error("No Matroska segment");
  const segmentData = segment.data;
  const at = async (offset: number, length: number): Promise<Buffer> => {
    if (offset + length <= head.length) return head.subarray(offset, offset + length);
    return read(offset, Math.min(size, offset + length) - 1, signal);
  };

  let timestampScale = 1_000_000;
  let tracks: MatroskaSubtitleTrack[] | undefined;
  let cuesOffset: number | undefined;
  const seekHeads: number[] = [];
  let offset = segmentData;
  for (let hop = 0; hop < MAX_LEVEL1_HOPS && offset < size; hop += 1) {
    const el = elementAt(await at(offset, 16), 0, offset);
    if (!el || el.id === ID.Cluster || el.end === undefined) break;
    const total = el.end - el.offset;
    if (el.id === ID.Cues && cuesOffset === undefined) cuesOffset = el.offset;
    else if (el.id === ID.Info || el.id === ID.Tracks || el.id === ID.SeekHead) {
      if (total > MAX_HEADER_ELEMENT_BYTES) throw new Error("Matroska header too large");
      const bytes = Buffer.from(await at(el.offset, total));
      if (el.id === ID.Info) {
        const info = elementAt(bytes, 0)!;
        for (const f of children(bytes, info.data - el.offset, bytes.length)) {
          if (f.id === ID.TimestampScale) timestampScale = uint(bytes, f.data, f.end!) || timestampScale;
        }
      } else if (el.id === ID.Tracks) {
        tracks = parseSubtitleTracks(bytes);
      } else {
        cuesOffset ??= seekPositions(bytes, segmentData, ID.Cues)[0];
        seekHeads.push(...seekPositions(bytes, segmentData, ID.SeekHead).filter((p) => p !== el.offset));
      }
    }
    offset = el.end;
  }
  if (!tracks) throw new Error("No Matroska tracks");
  // mkvmerge may name the Cues only in a second SeekHead at the end of the file.
  for (const pos of seekHeads.slice(0, 2)) {
    if (cuesOffset !== undefined || pos <= 0 || pos >= size) break;
    const buf = await at(pos, 64 * 1024);
    cuesOffset = seekPositions(buf, segmentData, ID.Cues)[0];
  }
  // Lumex streaming uploads append the Cues after the last cluster.
  if (cuesOffset === undefined) {
    const layout = matroskaIndexLayout(head, true);
    if (layout) {
      const tailStart = Math.max(0, size - TAIL_BYTES);
      const rel = matroskaAppendedCues(await read(tailStart, size - 1, signal), tailStart, layout.segmentData);
      if (rel !== undefined) cuesOffset = segmentData + rel;
    }
  }
  const index: MatroskaSubtitleIndex = { segmentData, timestampScale, tracks, cues: new Map() };
  const wanted = new Set(
    tracks.filter((t) => (t.kind === "text" || t.codecId === "S_HDMV/PGS") && !t.encrypted).map((t) => t.number),
  );
  if (cuesOffset === undefined || cuesOffset >= size || !wanted.size) return index;
  const cues = await readMatroskaCues((start, end) => read(start, end, signal), head, cuesOffset, size, MAX_CUES_BYTES);
  if (typeof cues !== "string") index.cues = parseSubtitleCues(cues, segmentData, wanted);
  return index;
}

/** Ordinals of text tracks whose blocks the Cues index, i.e. that `extractMatroskaSubtitle` can read. */
export function indexedTextOrdinals(index: MatroskaSubtitleIndex): Set<number> {
  return new Set(index.tracks.filter((t) => t.kind === "text" && !t.encrypted && (index.cues.get(t.number)?.length ?? 0) > 0).map((t) => t.ordinal));
}

/** Ordinals of PGS tracks whose blocks the Cues index, i.e. that `extractMatroskaPgsSubtitle` can read. */
export function indexedPgsOrdinals(index: MatroskaSubtitleIndex): Set<number> {
  return new Set(index.tracks.filter((t) => t.codecId === "S_HDMV/PGS" && !t.encrypted && (index.cues.get(t.number)?.length ?? 0) > 0).map((t) => t.ordinal));
}

// ---------- blocks ----------

interface SubtitleLine { start: number; end: number; text: string }

/**
 * The block for `cue` in `buf` (which starts at absolute `base`). The cluster header's length is
 * not known without reading it, so each possible size length is tried and the block must belong
 * to the cue's track.
 */
export function findCueBlock(buf: Buffer, base: number, cue: MatroskaSubtitleCue): { payload: Buffer; duration?: number; complete: boolean; needed?: number } | undefined {
  for (let sizeLength = 1; sizeLength <= 8; sizeLength += 1) {
    const start = cue.clusterOffset + 4 + sizeLength + cue.relativePosition - base;
    if (start < 0 || start >= buf.length) continue;
    const el = elementAt(buf, start);
    if (!el || el.end === undefined || (el.id !== ID.BlockGroup && el.id !== ID.SimpleBlock)) continue;
    if (el.size! > MAX_BLOCK_BYTES) continue;
    if (el.end > buf.length) {
      // The element is ours if its block header names the track; ask for the whole element.
      const trackAt = el.id === ID.SimpleBlock ? el.data : (() => {
        const inner = elementAt(buf, el.data);
        return inner && inner.id === ID.Block ? inner.data : -1;
      })();
      const track = trackAt >= 0 ? vint(buf, trackAt, false) : undefined;
      if (track?.value === cue.track) return { payload: Buffer.alloc(0), complete: false, needed: base + el.end };
      continue;
    }
    let block: Buffer | undefined;
    let duration: number | undefined;
    if (el.id === ID.SimpleBlock) block = buf.subarray(el.data, el.end);
    else {
      for (const f of children(buf, el.data, el.end)) {
        if (f.id === ID.Block) block = buf.subarray(f.data, f.end);
        if (f.id === ID.BlockDuration) duration = uint(buf, f.data, f.end!);
      }
    }
    if (!block) continue;
    const track = vint(block, 0, false);
    if (!track || track.value !== cue.track || block.length < track.length + 3) continue;
    const flags = block[track.length + 2];
    if (flags & 0x06) return undefined; // laced subtitle blocks do not occur in practice
    return { payload: Buffer.from(block.subarray(track.length + 3)), ...(duration !== undefined ? { duration } : {}), complete: true };
  }
  return undefined;
}

function decompressPayload(payload: Buffer, track: MatroskaSubtitleTrack): Buffer | undefined {
  let data = payload;
  if (track.compression) {
    if (track.compression.algo === 3) {
      const prefix = track.compression.settings ?? Buffer.alloc(0);
      if (prefix.length + data.length > MAX_BLOCK_BYTES) return undefined;
      data = Buffer.concat([prefix, data]);
    } else if (track.compression.algo === 0) {
      try { data = zlib.inflateSync(data, { maxOutputLength: MAX_BLOCK_BYTES }); } catch { return undefined; }
    } else return undefined;
  }
  return data;
}

/** Decompresses blocks one at a time and stops with an error once they exceed `maxBytes` in total. */
function* decodeBlocks(blocks: ReadTrackBlock[], track: MatroskaSubtitleTrack, maxBytes: number): Generator<{ block: ReadTrackBlock; data?: Buffer }> {
  let total = 0;
  for (const block of blocks) {
    const data = decompressPayload(block.payload, track);
    // A failed inflate may have done the full amount of work first.
    total += data ? data.length : MAX_BLOCK_BYTES;
    if (total > maxBytes) throw new Error("Subtitle track is too large");
    yield { block, data };
  }
}

/** The dialogue text of an ASS/SSA block (`ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text`). */
export function assBlockText(raw: string): string | undefined {
  let commas = 0;
  let i = 0;
  for (; i < raw.length && commas < 8; i += 1) if (raw[i] === ",") commas += 1;
  if (commas < 8) return undefined;
  return assDialogueLines(raw.slice(i)).join("\n") || undefined;
}

function lineText(raw: string, track: MatroskaSubtitleTrack): string | undefined {
  if (/^S_(TEXT\/)?(ASS|SSA)$/.test(track.codecId)) return assBlockText(raw);
  const clean = raw.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim()).join("\n");
  return clean || undefined;
}

function srtTime(sec: number): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
}

export function buildSrt(lines: SubtitleLine[]): string {
  const sorted = [...lines].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: string[] = [];
  let n = 0;
  let bytes = 0;
  for (const line of sorted) {
    // A blank line would end the SRT entry early.
    const body = line.text.replace(/\n{2,}/g, "\n").replace(/-->/g, "->");
    const entry = `${++n}\n${srtTime(line.start)} --> ${srtTime(line.end)}\n${body}\n`;
    bytes += Buffer.byteLength(entry) + 1;
    if (bytes > MAX_SRT_BYTES) break;
    out.push(entry);
  }
  return out.join("\n");
}

export interface CachedSubtitleBlock {
  payload: Buffer;
  duration?: number;
}

/**
 * Bounded per-movie LRU cache of raw Matroska subtitle blocks, shared across adjacent paged
 * subtitle requests so PGS margin overlaps and retries avoid re-reading the same Drive ranges.
 */
export class MatroskaSubtitleBlockCache {
  private readonly map = new Map<string, CachedSubtitleBlock>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = DEFAULT_BLOCK_CACHE_ENTRIES,
    private readonly maxBytes = DEFAULT_BLOCK_CACHE_BYTES,
  ) {}

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): CachedSubtitleBlock | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  set(key: string, entry: CachedSubtitleBlock): void {
    const entryBytes = entry.payload.length;
    if (this.maxEntries <= 0 || this.maxBytes <= 0 || entryBytes > this.maxBytes) return;
    const prev = this.map.get(key);
    if (prev) {
      this.totalBytes -= prev.payload.length;
      this.map.delete(key);
    }
    this.map.set(key, entry);
    this.totalBytes += entryBytes;
    while (this.map.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.map.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.map.delete(oldestKey);
      this.totalBytes -= oldest.payload.length;
    }
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

function blockCacheKey(cue: MatroskaSubtitleCue): string {
  return `${cue.clusterOffset}:${cue.relativePosition}:${cue.track}`;
}

/** Keeps the first cue for each block: a crafted index can list one block thousands of times. */
function distinctBlockCues(cues: MatroskaSubtitleCue[]): MatroskaSubtitleCue[] {
  const seen = new Set<number>();
  return cues.filter((cue) => {
    const position = cue.clusterOffset + cue.relativePosition;
    return !seen.has(position) && Boolean(seen.add(position));
  });
}

interface ReadTrackBlock {
  cue: MatroskaSubtitleCue;
  payload: Buffer;
  duration?: number;
}

async function readTrackBlocks(
  read: RangeReader,
  cues: MatroskaSubtitleCue[],
  blockWindowBytes: number,
  maxBytes: number,
  signal?: AbortSignal,
  blockCache?: MatroskaSubtitleBlockCache,
  options: { concurrency?: number; onProgress?: (fraction: number) => void; onBlocks?: (blocks: ReadTrackBlock[]) => void } = {},
): Promise<{ blocks: ReadTrackBlock[]; failed: number }> {
  const blocks: ReadTrackBlock[] = [];
  const uncached: MatroskaSubtitleCue[] = [];
  let total = 0;
  const add = (cue: MatroskaSubtitleCue, block: CachedSubtitleBlock) => {
    total += block.payload.length;
    if (total > maxBytes) throw new Error("Subtitle track is too large");
    blocks.push({ cue, payload: block.payload, ...(block.duration !== undefined ? { duration: block.duration } : {}) });
  };
  if (blockCache) {
    for (const cue of cues) {
      const hit = blockCache.get(blockCacheKey(cue));
      if (hit) {
        add(cue, hit);
      } else {
        uncached.push(cue);
      }
    }
  } else {
    uncached.push(...cues);
  }
  if (!uncached.length) return { blocks, failed: 0 };

  // Group nearby blocks into one read: subtitle blocks often sit close together.
  const ordered = [...uncached].sort((a, b) => a.clusterOffset + a.relativePosition - (b.clusterOffset + b.relativePosition));
  const groups: Array<{ start: number; end: number; cues: MatroskaSubtitleCue[] }> = [];
  for (const cue of ordered) {
    const start = cue.clusterOffset + 5 + cue.relativePosition;
    const end = cue.clusterOffset + 12 + cue.relativePosition + blockWindowBytes;
    const last = groups[groups.length - 1];
    if (last && start - last.end <= MERGE_GAP_BYTES && end - last.start <= MAX_MERGED_READ_BYTES) {
      last.end = Math.max(last.end, end);
      last.cues.push(cue);
    } else groups.push({ start, end, cues: [cue] });
  }
  let failed = 0;
  let next = 0;
  let finished = 0;
  // Groups finish in any order, and are passed on in the order of the file.
  const waiting = new Map<number, ReadTrackBlock[]>();
  let passedOn = 0;
  const passOn = (at: number, groupBlocks: ReadTrackBlock[]) => {
    if (!options.onBlocks) return;
    waiting.set(at, groupBlocks);
    for (let ready = waiting.get(passedOn); ready; ready = waiting.get(passedOn)) {
      waiting.delete(passedOn);
      passedOn += 1;
      options.onBlocks(ready);
    }
  };
  const worker = async () => {
    while (next < groups.length) {
      signal?.throwIfAborted();
      if (next) options.onProgress?.(finished / groups.length);
      const at = next++;
      const group = groups[at];
      const groupBlocks: ReadTrackBlock[] = [];
      let buf: Buffer;
      try {
        buf = await read(group.start, group.end - 1, signal);
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        failed += group.cues.length;
        finished += 1;
        continue;
      }
      for (const cue of group.cues) {
        let block = findCueBlock(buf, group.start, cue);
        if (block && !block.complete && block.needed) {
          const blockStart = cue.clusterOffset + 5 + cue.relativePosition;
          try {
            block = findCueBlock(await read(blockStart, block.needed - 1, signal), blockStart, cue);
          } catch (err) {
            if ((err as Error).name === "AbortError") throw err;
            block = undefined;
          }
        }
        if (!block?.complete) { failed += 1; continue; }
        const cached: CachedSubtitleBlock = { payload: block.payload, ...(block.duration !== undefined ? { duration: block.duration } : {}) };
        blockCache?.set(blockCacheKey(cue), cached);
        add(cue, cached);
        groupBlocks.push(blocks[blocks.length - 1]);
      }
      finished += 1;
      passOn(at, groupBlocks);
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? READ_CONCURRENCY, groups.length) }, worker));
  return { blocks, failed };
}

/**
 * SRT for one indexed text track, from small range reads of only its blocks. Throws when the
 * track is not indexed or fewer than half of its blocks can be read.
 */
export async function extractMatroskaSubtitle(
  read: RangeReader,
  index: MatroskaSubtitleIndex,
  ordinal: number,
  signal?: AbortSignal,
  window?: { start: number; end: number },
  blockCache?: MatroskaSubtitleBlockCache,
): Promise<string> {
  const track = index.tracks.find((t) => t.ordinal === ordinal);
  if (!track || track.kind !== "text" || track.encrypted) throw new Error("Subtitle track cannot be read");
  let cues = index.cues.get(track.number);
  if (!cues?.length) throw new Error("Subtitle track is not indexed");
  const scale = index.timestampScale / 1e9;
  if (window) {
    // Keep lines crossing the page boundary, including cues with no indexed duration.
    cues = cues.filter(cue => cue.time * scale < window.end &&
      cue.time * scale + (cue.duration ? Math.min(MAX_LINE_SEC, cue.duration * scale) : MAX_LINE_SEC) > window.start);
    if (!cues.length) return "";
  }
  cues = distinctBlockCues(cues);
  const { blocks, failed: readFailed } = await readTrackBlocks(read, cues, BLOCK_WINDOW_BYTES, MAX_TEXT_TRACK_BYTES, signal, blockCache);
  const lines: SubtitleLine[] = [];
  let failed = readFailed;
  for (const { block: b, data } of decodeBlocks(blocks, track, MAX_TEXT_TRACK_BYTES)) {
    if (!data) { failed += 1; continue; }
    const t = lineText(trimTrailingNuls(data.toString("utf8")), track);
    if (!t) continue;
    const start = b.cue.time * scale;
    const ticks = b.duration ?? b.cue.duration;
    const length = ticks !== undefined && ticks > 0 ? Math.min(ticks * scale, MAX_LINE_SEC) : DEFAULT_LINE_SEC;
    lines.push({ start, end: start + length, text: t });
  }
  if (failed > cues.length / 2) throw new Error("Could not read the subtitle track");
  return buildSrt(lines);
}

/**
 * Every picture of one indexed PGS track, still encoded, from small range reads of only its blocks. Throws
 * when any of them cannot be read, so a text version never misses lines silently.
 */
export async function readMatroskaPgsBlocks(
  read: RangeReader,
  index: MatroskaSubtitleIndex,
  ordinal: number,
  maxBytes: number,
  signal?: AbortSignal,
  { onBlocks, ...options }: {
    concurrency?: number;
    onProgress?: (fraction: number) => void;
    /** Blocks as they arrive, in the order of the file. Incomplete when some cannot be read. */
    onBlocks?: (blocks: PgsRawBlock[]) => void;
  } = {},
): Promise<PgsRawBlock[]> {
  const track = index.tracks.find((t) => t.ordinal === ordinal);
  if (!track || track.codecId !== "S_HDMV/PGS" || track.encrypted) throw new Error("PGS track cannot be read");
  const cues = distinctBlockCues(index.cues.get(track.number) ?? []);
  if (!cues.length) throw new Error("The subtitles are not in the movie's seek index. Clean the movie, then try again.");
  const decode = (encoded: ReadTrackBlock[]): PgsRawBlock[] => {
    const decoded: PgsRawBlock[] = [];
    for (const { block, data } of decodeBlocks(encoded, track, maxBytes)) {
      if (data) decoded.push({ timeSec: block.cue.time * index.timestampScale / 1e9, payload: data });
    }
    return decoded;
  };
  const { blocks, failed } = await readTrackBlocks(read, cues, PGS_BLOCK_WINDOW_BYTES, maxBytes, signal, undefined, {
    ...options, ...(onBlocks ? { onBlocks: (encoded) => onBlocks(decode(encoded)) } : {}),
  });
  const out = decode(blocks);
  signal?.throwIfAborted();
  if (failed || out.length !== cues.length) throw new Error("Some of the subtitle pictures could not be read.");
  return out.sort((a, b) => a.timeSec - b.timeSec);
}

/**
 * Decoded transparent PNG overlay cues for one indexed PGS (`S_HDMV/PGS`) track within a time
 * window, read directly via bounded Matroska range requests without touching video frames.
 */
export async function extractMatroskaPgsSubtitle(
  read: RangeReader,
  index: MatroskaSubtitleIndex,
  ordinal: number,
  window: { start: number; end: number },
  signal?: AbortSignal,
  blockCache?: MatroskaSubtitleBlockCache,
): Promise<PgsSubtitlePage> {
  const track = index.tracks.find((t) => t.ordinal === ordinal);
  if (!track || track.codecId !== "S_HDMV/PGS" || track.encrypted) throw new Error("PGS track cannot be read");
  const allCues = index.cues.get(track.number);
  if (!allCues?.length) throw new Error("PGS track is not indexed");
  const scale = index.timestampScale / 1e9;
  const readStart = Math.max(0, window.start - PGS_WINDOW_MARGIN_SEC);
  const readEnd = window.end + PGS_WINDOW_MARGIN_SEC;
  const cues = distinctBlockCues(allCues.filter((cue) => {
    const t = cue.time * scale;
    return t >= readStart && t < readEnd;
  }));
  if (!cues.length) return { cues: [] };
  const { blocks, failed: readFailed } = await readTrackBlocks(read, cues, PGS_BLOCK_WINDOW_BYTES, MAX_PGS_PAGE_BYTES, signal, blockCache);
  const rawBlocks: PgsRawBlock[] = [];
  let failed = readFailed;
  for (const { block: b, data } of decodeBlocks(blocks, track, MAX_PGS_PAGE_BYTES)) {
    if (!data) { failed += 1; continue; }
    rawBlocks.push({ timeSec: b.cue.time * scale, payload: data });
  }
  if (failed > cues.length / 2) throw new Error("Could not read the PGS subtitle track");
  return decodePgsBlocks(rawBlocks, window);
}
