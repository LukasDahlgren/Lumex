// Fragmented MP4 parsing for Web Sharing HLS: init segments, codec strings and moof/mdat fragments.
import { Transform, Writable, type TransformCallback } from "node:stream";

/** Maximum single top-level MP4 box size buffered by the continuous fMP4 fragment parser. */
const MAX_MP4_BOX_BYTES = 128 * 1024 * 1024;

interface Box { type: string; start: number; data: number; end: number }

function* mp4Boxes(buf: Buffer, start: number, end: number): Generator<Box> {
  for (let o = start; o + 8 <= end;) {
    let size = buf.readUInt32BE(o);
    const type = buf.toString("latin1", o + 4, o + 8);
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) return;
      const big = buf.readBigUInt64BE(o + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return;
      size = Number(big);
      header = 16;
    } else if (size === 0) size = end - o;
    if (size < header || o + size > end) return;
    yield { type, start: o, data: o + header, end: o + size };
    o += size;
  }
}

function findBox(buf: Buffer, pathTypes: string[], start = 0, end = buf.length): Box | undefined {
  for (const box of mp4Boxes(buf, start, end)) {
    if (box.type !== pathTypes[0]) continue;
    if (pathTypes.length === 1) return box;
    return findBox(buf, pathTypes.slice(1), box.data, box.end);
  }
  return undefined;
}

/** RFC 6381 video codec string (avc1/hvc1/av01) from an fMP4 init segment. */
export function videoCodecString(init: Buffer): string | undefined {
  const moov = findBox(init, ["moov"]);
  if (!moov) return undefined;
  for (const trak of mp4Boxes(init, moov.data, moov.end)) {
    if (trak.type !== "trak") continue;
    const stsd = findBox(init, ["mdia", "minf", "stbl", "stsd"], trak.data, trak.end);
    if (!stsd || stsd.data + 8 > stsd.end) continue;
    for (const entry of mp4Boxes(init, stsd.data + 8, stsd.end)) {
      const childStart = entry.data + 78; // VisualSampleEntry fields
      if (!["avc1", "avc3", "hvc1", "hev1", "av01"].includes(entry.type) || childStart > entry.end) continue;
      for (const cfg of mp4Boxes(init, childStart, entry.end)) {
        const b = init.subarray(cfg.data, cfg.end);
        if (cfg.type === "avcC" && b.length >= 4) {
          return `${entry.type}.${[b[1], b[2], b[3]].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
        }
        if (cfg.type === "hvcC" && b.length >= 13) {
          const space = ["", "A", "B", "C"][b[1] >> 6];
          const tier = (b[1] >> 5) & 1 ? "H" : "L";
          const profile = b[1] & 0x1f;
          let compat = b.readUInt32BE(2);
          let reversed = 0;
          for (let i = 0; i < 32; i += 1) { reversed = (reversed << 1) | (compat & 1); compat >>>= 1; }
          const constraints = Array.from(b.subarray(6, 12));
          while (constraints.length && constraints[constraints.length - 1] === 0) constraints.pop();
          const parts = [entry.type, `${space}${profile}`, (reversed >>> 0).toString(16).toUpperCase(), `${tier}${b[12]}`];
          for (const c of constraints) parts.push(c.toString(16).toUpperCase());
          return parts.join(".");
        }
        if (cfg.type === "av1C" && b.length >= 4) {
          const profile = b[1] >> 5;
          const level = b[1] & 0x1f;
          const tier = b[2] >> 7 ? "H" : "M";
          const depth = (b[2] >> 6) & 1 ? ((b[2] >> 5) & 1 ? 12 : 10) : 8;
          return `av01.${profile}.${String(level).padStart(2, "0")}${tier}.${String(depth).padStart(2, "0")}`;
        }
      }
    }
  }
  return undefined;
}

/** Returns ftyp+moov once both are complete in `buf`; undefined while more output is needed. */
export function extractInitSegment(buf: Buffer): Buffer | undefined {
  let end = 0;
  let sawMoov = false;
  for (const box of mp4Boxes(buf, 0, buf.length)) {
    if (box.type === "moof" || box.type === "mdat") break;
    end = box.end;
    if (box.type === "moov") { sawMoov = true; break; }
  }
  return sawMoov ? Buffer.from(buf.subarray(0, end)) : undefined;
}

/**
 * Streams a fragmented MP4 through, dropping everything except media fragments (moof/mdat), so
 * each HLS segment is just fragments and the separate init segment carries ftyp/moov.
 */
export class FragmentFilter extends Transform {
  private header: Buffer = Buffer.alloc(0);
  private remaining = 0;
  private passing = false;

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    let data = chunk;
    try {
      while (data.length) {
        if (this.remaining > 0) {
          const n = Math.min(this.remaining, data.length);
          if (this.passing) this.push(data.subarray(0, n));
          this.remaining -= n;
          data = data.subarray(n);
          continue;
        }
        this.header = this.header.length ? Buffer.concat([this.header, data]) : data;
        data = Buffer.alloc(0);
        if (this.header.length < 8) break;
        let size = this.header.readUInt32BE(0);
        let hdr = 8;
        if (size === 1) {
          if (this.header.length < 16) break;
          const big = this.header.readBigUInt64BE(8);
          if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("MP4 box too large");
          size = Number(big);
          hdr = 16;
        }
        if (size < hdr) throw new Error("Invalid MP4 box");
        const type = this.header.toString("latin1", 4, 8);
        this.passing = type === "moof" || type === "mdat" || type === "styp" || type === "prft";
        if (this.passing) this.push(Buffer.from(this.header.subarray(0, hdr)));
        this.remaining = size - hdr;
        data = this.header.subarray(hdr);
        this.header = Buffer.alloc(0);
      }
      cb();
    } catch (err) {
      cb(err as Error);
    }
  }

  _flush(cb: TransformCallback): void {
    cb(this.remaining > 0 || this.header.length ? new Error("Truncated MP4 output") : null);
  }
}

interface VideoTrackMeta {
  trackId: number;
  timescale: number;
  defaultSampleFlags: number;
}

/** Extract the video track id, timescale and trex default sample flags from an fMP4 moov box. */
function parseMoovVideoMeta(moov: Buffer): VideoTrackMeta | undefined {
  const root = findBox(moov, ["moov"]);
  if (!root) return undefined;
  const trexFlags = new Map<number, number>();
  const mvex = findBox(moov, ["mvex"], root.data, root.end);
  if (mvex) {
    for (const box of mp4Boxes(moov, mvex.data, mvex.end)) {
      if (box.type !== "trex" || box.data + 24 > box.end) continue;
      trexFlags.set(moov.readUInt32BE(box.data + 4), moov.readUInt32BE(box.data + 20));
    }
  }
  for (const trak of mp4Boxes(moov, root.data, root.end)) {
    if (trak.type !== "trak") continue;
    const hdlr = findBox(moov, ["mdia", "hdlr"], trak.data, trak.end);
    if (!hdlr || hdlr.data + 12 > hdlr.end) continue;
    if (moov.toString("latin1", hdlr.data + 8, hdlr.data + 12) !== "vide") continue;
    const tkhd = findBox(moov, ["tkhd"], trak.data, trak.end);
    const mdhd = findBox(moov, ["mdia", "mdhd"], trak.data, trak.end);
    if (!tkhd || !mdhd || tkhd.data + 1 > tkhd.end || mdhd.data + 1 > mdhd.end) continue;
    const tkhdIdOff = tkhd.data + (moov[tkhd.data] === 1 ? 20 : 12);
    const mdhdTsOff = mdhd.data + (moov[mdhd.data] === 1 ? 20 : 12);
    if (tkhdIdOff + 4 > tkhd.end || mdhdTsOff + 4 > mdhd.end) continue;
    const trackId = moov.readUInt32BE(tkhdIdOff);
    const timescale = moov.readUInt32BE(mdhdTsOff);
    if (timescale <= 0) continue;
    return { trackId, timescale, defaultSampleFlags: trexFlags.get(trackId) ?? 0 };
  }
  return undefined;
}

interface ParsedMoof {
  hasVideo: boolean;
  videoIsKey: boolean;
  videoPtsSec?: number;
}

/** Read the first video sample's keyframe flag and presentation timestamp (tfdt + cto) from a moof. */
function parseMoofVideoInfo(moof: Buffer, meta: VideoTrackMeta | undefined): ParsedMoof {
  if (!meta) return { hasVideo: false, videoIsKey: false };
  const root = findBox(moof, ["moof"]);
  if (!root) return { hasVideo: false, videoIsKey: false };
  for (const traf of mp4Boxes(moof, root.data, root.end)) {
    if (traf.type !== "traf") continue;
    let trackId: number | undefined;
    let tfhdDefaultFlags: number | undefined;
    let tfdt: number | undefined;
    let sampleCount = 0;
    let firstSampleFlags: number | undefined;
    let firstSampleCto = 0;
    for (const child of mp4Boxes(moof, traf.data, traf.end)) {
      if (child.type === "tfhd" && child.data + 8 <= child.end) {
        const flags = moof.readUInt32BE(child.data) & 0xffffff;
        trackId = moof.readUInt32BE(child.data + 4);
        let p = child.data + 8;
        if (flags & 0x000001) p += 8;
        if (flags & 0x000002) p += 4;
        if (flags & 0x000008) p += 4;
        if (flags & 0x000010) p += 4;
        if ((flags & 0x000020) && p + 4 <= child.end) tfhdDefaultFlags = moof.readUInt32BE(p);
      } else if (child.type === "tfdt" && child.data + 8 <= child.end) {
        const ver = moof[child.data];
        if (ver === 1 && child.data + 12 <= child.end) {
          const big = moof.readBigUInt64BE(child.data + 4);
          if (big <= BigInt(Number.MAX_SAFE_INTEGER)) tfdt = Number(big);
        } else if (ver === 0) {
          tfdt = moof.readUInt32BE(child.data + 4);
        }
      } else if (child.type === "trun" && sampleCount === 0 && child.data + 8 <= child.end) {
        const ver = moof[child.data];
        const flags = moof.readUInt32BE(child.data) & 0xffffff;
        const count = moof.readUInt32BE(child.data + 4);
        if (count === 0) continue;
        sampleCount = count;
        let p = child.data + 8;
        if (flags & 0x000001) p += 4;
        if ((flags & 0x000004) && p + 4 <= child.end) {
          firstSampleFlags = moof.readUInt32BE(p);
          p += 4;
        }
        if (flags & 0x000100) p += 4;
        if (flags & 0x000200) p += 4;
        if ((flags & 0x000400) && p + 4 <= child.end) {
          if (firstSampleFlags === undefined) firstSampleFlags = moof.readUInt32BE(p);
          p += 4;
        }
        if ((flags & 0x000800) && p + 4 <= child.end) {
          firstSampleCto = ver === 1 ? moof.readInt32BE(p) : moof.readUInt32BE(p);
        }
      }
    }
    if (trackId !== meta.trackId || sampleCount === 0 || tfdt === undefined) continue;
    const effectiveFlags = firstSampleFlags ?? tfhdDefaultFlags ?? meta.defaultSampleFlags;
    return {
      hasVideo: true,
      videoIsKey: (effectiveFlags & 0x00010000) === 0,
      videoPtsSec: (tfdt + firstSampleCto) / meta.timescale,
    };
  }
  return { hasVideo: false, videoIsKey: false };
}

export interface Fmp4Fragment {
  buffers: Buffer[];
  bytes: number;
  hasVideo: boolean;
  videoIsKey: boolean;
  videoPtsSec?: number;
}

interface Fmp4FragmentParserOptions {
  onFragment(frag: Fmp4Fragment): void;
  shouldPause(): boolean;
  /** Diagnostics: the parser held FFmpeg's stdout for this long before resuming. */
  onResumed?(pausedMs: number): void;
}

/**
 * Writable sink for a continuous FFmpeg fMP4 stdout stream. Extracts track metadata from moov,
 * drops non-fragment boxes (ftyp/moov/mfra), emits complete (moof + mdat) pairs with video
 * keyframe/PTS metadata, and withholds write callbacks to apply native backpressure when the
 * session's rolling RAM buffer is full.
 */
export class Fmp4FragmentParser extends Writable {
  private header: Buffer = Buffer.alloc(0);
  private boxType = "";
  private boxRemaining = 0;
  private capture = false;
  private boxChunks: Buffer[] = [];
  private videoMeta?: VideoTrackMeta;
  private pendingMoof?: { buf: Buffer; info: ParsedMoof };
  private pausedCb: ((err?: Error | null) => void) | null = null;
  private pausedAt = 0;

  constructor(private readonly opts: Fmp4FragmentParserOptions) {
    super({ highWaterMark: 256 * 1024 });
  }

  /** True while FFmpeg's stdout is held for backpressure. */
  get paused(): boolean {
    return this.pausedCb !== null;
  }

  resumeIfNeeded(): void {
    if (this.pausedCb && !this.destroyed && !this.opts.shouldPause()) {
      const cb = this.pausedCb;
      this.pausedCb = null;
      this.opts.onResumed?.(performance.now() - this.pausedAt);
      cb();
    }
  }

  _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    let data = chunk;
    try {
      while (data.length) {
        if (this.boxRemaining > 0) {
          const n = Math.min(this.boxRemaining, data.length);
          if (this.capture) {
            this.boxChunks.push(n === data.length ? data : Buffer.from(data.subarray(0, n)));
          }
          this.boxRemaining -= n;
          data = data.subarray(n);
          if (this.boxRemaining === 0) this.finishBox();
          continue;
        }
        this.header = this.header.length ? Buffer.concat([this.header, data]) : data;
        data = Buffer.alloc(0);
        if (this.header.length < 8) {
          this.header = Buffer.from(this.header);
          break;
        }
        let size = this.header.readUInt32BE(0);
        let hdr = 8;
        if (size === 1) {
          if (this.header.length < 16) {
            this.header = Buffer.from(this.header);
            break;
          }
          const big = this.header.readBigUInt64BE(8);
          if (big > BigInt(MAX_MP4_BOX_BYTES)) throw new Error("MP4 box too large");
          size = Number(big);
          hdr = 16;
        }
        if (size < hdr) throw new Error("Invalid MP4 box");
        if (size > MAX_MP4_BOX_BYTES) throw new Error("MP4 box too large");
        this.boxType = this.header.toString("latin1", 4, 8);
        this.capture = this.boxType === "moov" || this.boxType === "moof" || this.boxType === "mdat";
        this.boxChunks = this.capture ? [Buffer.from(this.header.subarray(0, hdr))] : [];
        this.boxRemaining = size - hdr;
        data = this.header.subarray(hdr);
        this.header = Buffer.alloc(0);
        if (this.boxRemaining === 0) this.finishBox();
      }
      if (this.destroyed) return;
      if (this.opts.shouldPause()) {
        this.pausedCb = cb;
        this.pausedAt = performance.now();
      } else {
        cb();
      }
    } catch (err) {
      cb(err as Error);
    }
  }

  _final(cb: (err?: Error | null) => void): void {
    if (this.boxRemaining > 0 || this.header.length > 0) {
      cb(new Error("Truncated MP4 output"));
      return;
    }
    if (this.pendingMoof) {
      const m = this.pendingMoof;
      this.pendingMoof = undefined;
      this.opts.onFragment({ buffers: [m.buf], bytes: m.buf.length, ...m.info });
    }
    cb();
  }

  _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.header = Buffer.alloc(0);
    this.boxChunks = [];
    this.pendingMoof = undefined;
    if (this.pausedCb) {
      const pending = this.pausedCb;
      this.pausedCb = null;
      pending();
    }
    cb(err);
  }

  private finishBox(): void {
    const type = this.boxType;
    const chunks = this.boxChunks;
    this.boxChunks = [];
    this.capture = false;
    if (type !== "moov" && type !== "moof" && type !== "mdat") return;
    if (type === "mdat") {
      // Media data is forwarded as the chunks it arrived in: joining it copied every output byte.
      if (this.pendingMoof) {
        const m = this.pendingMoof;
        this.pendingMoof = undefined;
        let bytes = m.buf.length;
        for (const c of chunks) bytes += c.length;
        this.opts.onFragment({ buffers: [m.buf, ...chunks], bytes, ...m.info });
      }
      return;
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    if (type === "moov") {
      this.videoMeta = parseMoovVideoMeta(buf);
      return;
    }
    if (type === "moof") {
      if (this.pendingMoof) {
        const prev = this.pendingMoof;
        this.pendingMoof = undefined;
        this.opts.onFragment({ buffers: [prev.buf], bytes: prev.buf.length, ...prev.info });
      }
      this.pendingMoof = { buf, info: parseMoofVideoInfo(buf, this.videoMeta) };
    }
  }
}
