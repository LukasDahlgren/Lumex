// Matroska (EBML) parsing for Web Sharing HLS: Cues, layout checks and the cluster BlockSlicer.
import { Transform, type TransformCallback } from "node:stream";
import { diagnosticLog } from "./diagnostic-log";
import { matroskaAppendedCues, matroskaCuesOffset, matroskaIndexLayout, matroskaSegmentInfo } from "./matroska";
import { type WebShareSource } from "./web-share-hls";
import { type HlsSegment, MAX_SEGMENT_SEC_WARN, buildSegmentPlan, segmentTargetSec } from "./web-share-hls-playlist";
import { readRange } from "./web-share-hls-workers";

const HEAD_BYTES = 1024 * 1024;
const MAX_LEVEL1_HOPS = 24;
const MAX_HEADER_ELEMENT_BYTES = 8 * 1024 * 1024;
const MAX_CUES_BYTES = 16 * 1024 * 1024;
const TAIL_BYTES = 16 * 1024;

/** How far past the next boundary cluster a segment may read to reach the next keyframe block. */
const BOUNDARY_SLACK_BYTES = 16 * 1024 * 1024;
/** Largest single Matroska block (one frame) the slicer buffers. */
const MAX_BLOCK_BYTES = 64 * 1024 * 1024;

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

/** Element header at `offset` within `buf`, whose first byte is at absolute file position `base`. */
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

function uintBE(buf: Buffer, start: number, end: number): number | undefined {
  if (end <= start || end - start > 8 || end > buf.length) return undefined;
  let v = 0;
  for (let i = start; i < end; i += 1) v = v * 256 + buf[i];
  return Number.isSafeInteger(v) ? v : undefined;
}

function* childElements(buf: Buffer, start: number, end: number): Generator<Element> {
  for (let o = start; o < end;) {
    const el = elementAt(buf, o);
    if (!el || el.end === undefined || el.end > end) return;
    yield el;
    o = el.end;
  }
}

const EBML_ID = 0x1a45dfa3;
const SEGMENT_ID = 0x18538067;
const SEEKHEAD_ID = 0x114d9b74;
const INFO_ID = 0x1549a966;
const TRACKS_ID = 0x1654ae6b;
const CUES_ID = 0x1c53bb6b;
const CLUSTER_ID = 0x1f43b675;

export interface CuePoint {
  /** Seconds. */
  time: number;
  /** CueTime in Segment ticks (TimestampScale units); equals the keyframe block's timestamp. */
  ticks: number;
  track?: number;
  /** Cluster position relative to the Segment data. */
  clusterPosition: number;
  /** Keyframe block offset inside its cluster's data, when the muxer wrote it. */
  relativePosition?: number;
}

/** Every CuePoint of a Cues element (header included). */
export function parseMatroskaCues(cues: Buffer, timestampScale: number): CuePoint[] {
  const head = elementAt(cues, 0);
  if (!head || head.id !== CUES_ID) return [];
  const end = head.end === undefined ? cues.length : Math.min(head.end, cues.length);
  const out: CuePoint[] = [];
  for (const point of childElements(cues, head.data, end)) {
    if (point.id !== 0xbb) continue;
    let time: number | undefined;
    const positions: Array<{ track?: number; cluster?: number; rel?: number }> = [];
    for (const field of childElements(cues, point.data, point.end!)) {
      if (field.id === 0xb3) time = uintBE(cues, field.data, field.end!);
      else if (field.id === 0xb7) {
        const p: { track?: number; cluster?: number; rel?: number } = {};
        for (const sub of childElements(cues, field.data, field.end!)) {
          if (sub.id === 0xf7) p.track = uintBE(cues, sub.data, sub.end!);
          else if (sub.id === 0xf1) p.cluster = uintBE(cues, sub.data, sub.end!);
          else if (sub.id === 0xf0) p.rel = uintBE(cues, sub.data, sub.end!);
        }
        positions.push(p);
      }
    }
    if (time === undefined) continue;
    for (const p of positions) {
      if (p.cluster === undefined) continue;
      out.push({
        time: (time * timestampScale) / 1e9,
        ticks: time,
        ...(p.track !== undefined ? { track: p.track } : {}),
        clusterPosition: p.cluster,
        ...(p.rel !== undefined ? { relativePosition: p.rel } : {}),
      });
    }
    if (out.length > 2_000_000) break;
  }
  return out;
}

export interface MatroskaLayout {
  headerFeed: Buffer;
  segments: HlsSegment[];
  videoTracks: Set<number>;
  size: number;
}

/**
 * Reads what on-demand HLS needs from a Matroska file with a few bounded range reads: the EBML
 * header, Info and Tracks (fed to every segment worker in front of its clusters, with the Segment
 * size set to unknown), the first Cluster offset, and the Cues, wherever they are: named by the
 * SeekHead (possibly via a second SeekHead), before the first cluster, or appended by Lumex's
 * streaming upload (see matroska-index.ts).
 */
export async function readMatroskaLayout(
  source: WebShareSource,
  durationSec: number | undefined,
  read: (start: number, end: number) => Promise<Buffer> = (start, end) => readRange(source, start, end),
): Promise<MatroskaLayout> {
  const size = source.size;
  const head = await read(0, Math.min(size, HEAD_BYTES) - 1);
  const ebml = elementAt(head, 0);
  if (!ebml || ebml.id !== EBML_ID || ebml.end === undefined) throw new Error("Not a Matroska file");
  const segment = elementAt(head, ebml.end);
  if (!segment || segment.id !== SEGMENT_ID) throw new Error("No Matroska segment");
  const segmentData = segment.data;

  const at = async (offset: number, length: number): Promise<{ buf: Buffer; base: number }> => {
    if (offset + length <= head.length) return { buf: head, base: 0 };
    return { buf: await read(offset, Math.min(size, offset + length) - 1), base: offset };
  };

  let info: Buffer | undefined;
  let tracks: Buffer | undefined;
  let firstCluster: number | undefined;
  let cuesOffset = matroskaCuesOffset(head);
  const seekHeads: number[] = [];
  let offset = segmentData;
  for (let hop = 0; hop < MAX_LEVEL1_HOPS && offset < size; hop += 1) {
    const { buf, base } = await at(offset, 16);
    const el = elementAt(buf, offset - base, base);
    if (!el) throw new Error("Unreadable Matroska header");
    if (el.id === CLUSTER_ID) { firstCluster = el.offset; break; }
    if (el.end === undefined) throw new Error("Unsupported Matroska layout");
    const total = el.end - el.offset;
    if (el.id === INFO_ID || el.id === TRACKS_ID || el.id === SEEKHEAD_ID || (el.id === CUES_ID && cuesOffset === undefined)) {
      if (el.id === CUES_ID) cuesOffset = el.offset;
      else {
        if (total > MAX_HEADER_ELEMENT_BYTES) throw new Error("Matroska header too large");
        const whole = await at(el.offset, total);
        const bytes = Buffer.from(whole.buf.subarray(el.offset - whole.base, el.end - whole.base));
        if (el.id === INFO_ID) info = bytes;
        else if (el.id === TRACKS_ID) tracks = bytes;
        else seekHeads.push(...seekPositions(bytes, segmentData, SEEKHEAD_ID).filter((p) => p !== el.offset));
        if (el.id === SEEKHEAD_ID && cuesOffset === undefined) cuesOffset = seekPositions(bytes, segmentData, CUES_ID)[0];
      }
    }
    offset = el.end;
  }
  if (!info || !tracks || firstCluster === undefined) throw new Error("Incomplete Matroska header");

  // A SeekHead may point at a second SeekHead (mkvmerge) that names the Cues.
  for (const pos of seekHeads.slice(0, 2)) {
    if (cuesOffset !== undefined || pos <= 0 || pos >= size) break;
    const { buf, base } = await at(pos, 64 * 1024);
    const el = elementAt(buf, pos - base, base);
    if (el?.id === SEEKHEAD_ID && el.end !== undefined && el.end - base <= buf.length) {
      cuesOffset = seekPositions(buf.subarray(pos - base, el.end - base), segmentData, CUES_ID)[0];
    }
  }
  // Lumex streaming uploads append Cues after the last cluster and name them in a trailing SeekHead.
  if (cuesOffset === undefined) {
    const layout = matroskaIndexLayout(head, true);
    if (layout) {
      const tailStart = Math.max(0, size - TAIL_BYTES);
      const tail = await read(tailStart, size - 1);
      const rel = matroskaAppendedCues(tail, tailStart, layout.segmentData);
      if (rel !== undefined) cuesOffset = segmentData + rel;
    }
  }
  if (cuesOffset === undefined || cuesOffset >= size) throw new Error("No seek index (Cues)");

  const cuesHead = await read(cuesOffset, Math.min(size, cuesOffset + 16) - 1);
  const cuesEl = elementAt(cuesHead, 0, cuesOffset);
  if (!cuesEl || cuesEl.id !== CUES_ID || cuesEl.end === undefined) throw new Error("Invalid seek index");
  if (cuesEl.end - cuesEl.offset > MAX_CUES_BYTES || cuesEl.end > size) throw new Error("Seek index too large");
  const cuesBytes = await read(cuesOffset, cuesEl.end - 1);

  // Segment header with unknown size: workers only see the header and their own clusters.
  const segmentHeader = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const headerFeed = Buffer.concat([head.subarray(0, ebml.end), segmentHeader, info, tracks]);
  const segInfo = matroskaSegmentInfo(headerFeed);
  if (!segInfo) throw new Error("Unreadable Matroska tracks");
  const cues = parseMatroskaCues(cuesBytes, segInfo.timestampScale);
  const duration = durationSec ?? infoDuration(info, segInfo.timestampScale);
  if (!duration) throw new Error("Unknown duration");
  const mediaEnd = cuesOffset > firstCluster ? cuesOffset : size;
  const minSegmentSec = segmentTargetSec(mediaEnd - firstCluster, duration);
  const segments = buildSegmentPlan({
    minSegmentSec,
    cues,
    segmentData,
    videoTracks: segInfo.videoTracks,
    firstCluster,
    mediaEnd,
    durationSec: duration,
  });
  if (segments.length < 2 && duration > MAX_SEGMENT_SEC_WARN) throw new Error("Seek index has too few entries");
  diagnosticLog("app", `[WebShare] HLS sourceBytes=${size} targetSec=${minSegmentSec} segments=${segments.length}`);
  const longest = Math.max(...segments.map((s) => s.duration));
  if (longest > MAX_SEGMENT_SEC_WARN) diagnosticLog("app", `[WebShare] HLS segment of ${longest.toFixed(1)} s (sparse keyframes or unaligned cues)`);
  return { headerFeed, segments, videoTracks: segInfo.videoTracks, size };
}

const CLUSTER_UNKNOWN_SIZE = Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

export interface BlockSlicerOptions {
  videoTracks: Set<number>;
  /** Keep blocks from the video keyframe block with this timestamp on; undefined = from the start. */
  startTicks?: number;
  /** Stop before the video keyframe block with this timestamp; undefined = until the media ends. */
  endTicks?: number;
  /** Called once the slice is complete, so the caller can stop reading the source. */
  onEnd(): void;
  onIncomplete?(reason: string): void;
}

/**
 * Cuts a run of whole Matroska Clusters down to one HLS segment: exactly the blocks from the
 * segment's keyframe block up to (not including) the next segment's keyframe block, in file order.
 * Adjacent segments therefore partition the packets exactly, also when a keyframe sits in the middle
 * of a cluster (FFmpeg's piped output, used by Lumex uploads, does that; so can mkvmerge). Clusters
 * are re-emitted with unknown size and only their Timestamp and blocks (CRC-32, Void, Position and
 * PrevSize are dropped). Reading stops at the first level-1 element that is not a Cluster, so the
 * Void filler, Cues and Tags after the media are never streamed.
 */
export class BlockSlicer extends Transform {
  private pending: Buffer = Buffer.alloc(0);
  private clusterLeft = -1;
  private passthroughLeft = 0;
  private clusterTs?: number;
  private clusterOpen = false;
  private keeping: boolean;
  private skipped = 0;
  private finished = false;

  constructor(private readonly opts: BlockSlicerOptions) {
    super({ highWaterMark: 256 * 1024 });
    this.keeping = opts.startTicks === undefined;
  }

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (this.finished) return cb();
    let input = chunk;
    // Fast zero-copy path once inside a passthrough Cluster (keeping && endTicks === undefined).
    if (this.passthroughLeft > 0) {
      if (input.length <= this.passthroughLeft) {
        this.passthroughLeft -= input.length;
        if (input.length) this.push(input);
        return cb();
      }
      const take = this.passthroughLeft;
      this.passthroughLeft = 0;
      this.push(input.subarray(0, take));
      input = input.subarray(take);
    }
    this.pending = this.pending.length ? Buffer.concat([this.pending, input]) : input;
    try {
      this.parse();
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  _flush(cb: TransformCallback): void {
    if (!this.finished && this.opts.endTicks !== undefined) this.opts.onIncomplete?.("source ended before the next keyframe");
    if (!this.finished && !this.keeping) this.opts.onIncomplete?.("segment keyframe not found");
    this.finished = true;
    cb();
  }

  private parse(): void {
    while (!this.finished) {
      const el = elementAt(this.pending, 0);
      if (!el) {
        if (this.pending.length >= 16) throw new Error("Invalid Matroska element");
        return;
      }
      const headerLength = el.data - el.offset;
      if (this.clusterLeft <= 0) {
        // Level 1: only Clusters belong to the media.
        if (el.id !== CLUSTER_ID) return this.finish();
        if (el.size === undefined) throw new Error("Unknown-size clusters are not supported");
        if (this.keeping && this.opts.endTicks === undefined) {
          // Subsequent full clusters need no per-block slicing: forward the whole Cluster verbatim zero-copy.
          const totalCluster = headerLength + el.size;
          if (this.pending.length >= totalCluster) {
            this.push(this.pending.subarray(0, totalCluster));
            this.pending = this.pending.subarray(totalCluster);
            continue;
          }
          if (this.pending.length) this.push(this.pending);
          this.passthroughLeft = totalCluster - this.pending.length;
          this.pending = Buffer.alloc(0);
          return;
        }
        this.consume(headerLength);
        this.clusterLeft = el.size;
        this.clusterTs = undefined;
        this.clusterOpen = false;
        continue;
      }
      if (el.size === undefined || el.size > MAX_BLOCK_BYTES || headerLength + el.size > this.clusterLeft) {
        throw new Error("Invalid Matroska cluster");
      }
      const total = headerLength + el.size;
      if (this.pending.length < total) return;
      const bytes = this.pending.subarray(0, total);
      const body = bytes.subarray(headerLength);
      if (el.id === 0xe7) {
        this.clusterTs = uintBE(body, 0, body.length) ?? 0;
      } else if (el.id === 0xa3 || el.id === 0xa0) {
        const block = this.blockInfo(el.id, body);
        if (block && block.key && this.opts.videoTracks.has(block.track) && this.clusterTs !== undefined) {
          const ticks = this.clusterTs + block.relative;
          if (!this.keeping && ticks === this.opts.startTicks) this.keeping = true;
          else if (this.keeping && ticks === this.opts.endTicks) return this.finish();
        }
        if (this.keeping) {
          if (!this.clusterOpen) {
            this.clusterOpen = true;
            this.push(Buffer.concat([CLUSTER_UNKNOWN_SIZE, Buffer.from([0xe7, 0x88]), u64(this.clusterTs ?? 0)]));
          }
          this.push(bytes);
        } else if ((this.skipped += total) > BOUNDARY_SLACK_BYTES * 4) {
          throw new Error("Segment keyframe not found");
        }
      }
      this.consume(total);
    }
  }

  private blockInfo(id: number, body: Buffer): { track: number; relative: number; key: boolean } | undefined {
    let block = body;
    let key: boolean | undefined;
    if (id === 0xa0) {
      let found: Buffer | undefined;
      let reference = false;
      for (const child of childElements(body, 0, body.length)) {
        if (child.id === 0xa1) found = body.subarray(child.data, child.end);
        if (child.id === 0xfb) reference = true;
      }
      if (!found) return undefined;
      block = found;
      key = !reference;
    }
    const track = vint(block, 0, false);
    if (!track || block.length < track.length + 3) return undefined;
    const relative = block.readInt16BE(track.length);
    if (key === undefined) key = (block[track.length + 2] & 0x80) !== 0;
    return { track: track.value, relative, key };
  }

  private consume(n: number): void {
    this.pending = this.pending.subarray(n);
    if (this.clusterLeft > 0) this.clusterLeft -= n;
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.pending = Buffer.alloc(0);
    this.push(null);
    this.opts.onEnd();
  }
}

function u64(v: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(v))));
  return b;
}

function seekPositions(seekHead: Buffer, segmentData: number, wantedId: number): number[] {
  const head = elementAt(seekHead, 0);
  if (!head || head.end === undefined) return [];
  const out: number[] = [];
  for (const seek of childElements(seekHead, head.data, Math.min(head.end, seekHead.length))) {
    if (seek.id !== 0x4dbb) continue;
    let id: number | undefined;
    let pos: number | undefined;
    for (const f of childElements(seekHead, seek.data, seek.end!)) {
      if (f.id === 0x53ab) id = uintBE(seekHead, f.data, f.end!);
      if (f.id === 0x53ac) pos = uintBE(seekHead, f.data, f.end!);
    }
    if (id === wantedId && pos !== undefined && Number.isSafeInteger(segmentData + pos)) out.push(segmentData + pos);
  }
  return out;
}

function infoDuration(info: Buffer, timestampScale: number): number | undefined {
  const head = elementAt(info, 0);
  if (!head || head.end === undefined) return undefined;
  for (const f of childElements(info, head.data, Math.min(head.end, info.length))) {
    if (f.id !== 0x4489) continue;
    const len = f.end! - f.data;
    const v = len === 4 ? info.readFloatBE(f.data) : len === 8 ? info.readDoubleBE(f.data) : NaN;
    const sec = (v * timestampScale) / 1e9;
    return Number.isFinite(sec) && sec > 0 ? sec : undefined;
  }
  return undefined;
}
