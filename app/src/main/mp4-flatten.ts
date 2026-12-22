// Turns FFmpeg's fragmented MP4 into an ordinary one while it streams, so an upload needs no temporary
// file. FFmpeg can only write fragments to a pipe, and phone players seek poorly in those without an
// index. Here the media data passes through unchanged, fragment headers are dropped, and one complete
// `moov` with every sample is written at the end. A 2-hour movie needs a few megabytes of tables.

const MAX_HEADER_BOX = 32 * 1024 * 1024;
const NON_SYNC = 0x10000;

interface Span { data: number; end: number }
interface Box extends Span { type: string; start: number }

function* boxes(buf: Buffer, { data, end }: Span): Generator<Box> {
  for (let at = data; at < end;) {
    const size = at + 8 <= end ? buf.readUInt32BE(at) : 0;
    if (size < 8 || at + size > end) throw new Error("Invalid MP4 structure.");
    yield { type: buf.toString("latin1", at + 4, at + 8), start: at, data: at + 8, end: at + size };
    at += size;
  }
}

function find(buf: Buffer, within: Span, type: string, ...deeper: string[]): Box {
  for (const child of boxes(buf, within)) {
    if (child.type !== type) continue;
    return deeper.length ? find(buf, child, deeper[0], ...deeper.slice(1)) : child;
  }
  throw new Error(`MP4 is missing its ${type} box.`);
}

function box(type: string, ...parts: Uint8Array[]): Buffer {
  const size = parts.reduce((sum, part) => sum + part.length, 8);
  if (size > 0xffffffff) throw new Error("MP4 index is too large.");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(size, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, ...parts], size);
}

function u32(...values: number[]): Buffer {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeUInt32BE(value >>> 0, i * 4));
  return out;
}

function u64(...values: number[]): Buffer {
  const out = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => out.writeBigUInt64BE(BigInt(value), i * 8));
  return out;
}

/** A growing list of big-endian 32-bit table values. */
class Table {
  private buf = Buffer.alloc(4096);
  length = 0;

  push(...values: number[]): void {
    for (const value of values) {
      if (this.length * 4 === this.buf.length) this.buf = Buffer.concat([this.buf, Buffer.alloc(this.buf.length)]);
      this.buf.writeUInt32BE(value >>> 0, this.length * 4);
      this.length += 1;
    }
  }

  bytes(): Buffer { return this.buf.subarray(0, this.length * 4); }
}

/** Run-length pairs of (count, value), as `stts` and `ctts` store them. */
class Runs {
  private readonly table = new Table();
  private count = 0;
  last = 0;

  push(value: number): void {
    if (value !== this.last) this.flush();
    this.last = value;
    this.count += 1;
  }

  /** Changes the newest entry only. */
  replaceLast(value: number): void {
    this.count -= 1;
    this.push(value);
  }

  private flush(): void {
    if (this.count > 0) this.table.push(this.count, this.last);
    this.count = 0;
  }

  finish(): Buffer {
    this.flush();
    return Buffer.concat([u32(this.table.length / 2), this.table.bytes()]);
  }
}

interface SampleDefaults { duration: number; size: number; flags: number }

class Track {
  readonly id: number;
  defaults: SampleDefaults = { duration: 0, size: 0, flags: 0 };
  samples = 0;
  private readonly timescale: number;
  /** What the track holds: "vide", "soun", or a text type. */
  private readonly handler: string;
  private firstTime = 0;
  private nextTime = 0;
  private composed = false;
  private readonly durations = new Runs();
  private readonly compositions = new Runs();
  private readonly sizes = new Table();
  private readonly sync = new Table();
  private readonly chunks: number[] = [];
  private readonly chunkRuns = new Table();
  private lastPerChunk = 0;

  constructor(private readonly init: Buffer, private readonly trak: Box) {
    const tkhd = find(init, trak, "tkhd");
    const mdhd = find(init, trak, "mdia", "mdhd");
    this.id = init.readUInt32BE(tkhd.data + (init[tkhd.data] === 1 ? 20 : 12));
    this.timescale = init.readUInt32BE(mdhd.data + (init[mdhd.data] === 1 ? 20 : 12));
    if (!this.timescale) throw new Error("MP4 track has no timescale.");
    const hdlr = find(init, trak, "mdia", "hdlr");
    this.handler = init.toString("latin1", hdlr.data + 8, hdlr.data + 12);
  }

  /**
   * Moves to a fragment's start time. A gap before it belongs to the previous sample, except that a
   * subtitle must not stay on screen: then this returns the length of the pause to fill with a blank one.
   */
  startFragment(time: number): number {
    if (!this.samples) {
      this.firstTime = this.nextTime = time;
      return 0;
    }
    if (time > this.nextTime && this.handler !== "vide" && this.handler !== "soun") return time - this.nextTime;
    const duration = Math.max(0, this.durations.last + time - this.nextTime);
    this.nextTime += duration - this.durations.last;
    this.durations.replaceLast(duration);
    return 0;
  }

  addSample(duration: number, size: number, flags: number, composition: number): void {
    this.samples += 1;
    this.durations.push(duration);
    this.nextTime += duration;
    this.compositions.push(composition);
    if (composition) this.composed = true;
    this.sizes.push(size);
    if (!(flags & NON_SYNC)) this.sync.push(this.samples);
  }

  addChunk(position: number, samples: number): void {
    this.chunks.push(position);
    if (samples === this.lastPerChunk) return;
    this.lastPerChunk = samples;
    this.chunkRuns.push(this.chunks.length, samples, 1);
  }

  /** The finished track, and its length in the movie's timescale. */
  finish(movieTimescale: number): { trak: Buffer; duration: number } {
    const { init, trak } = this;
    const media = this.nextTime - this.firstTime;
    const toMovie = (time: number) => Math.round(time * movieTimescale / this.timescale);
    const delay = toMovie(this.firstTime);
    const shown = toMovie(media);

    const tkhd = find(init, trak, "tkhd");
    const mdia = find(init, trak, "mdia");
    const mdhd = find(init, mdia, "mdhd");
    const hdlr = find(init, mdia, "hdlr");
    const { handler } = this;
    const minf = find(init, mdia, "minf");
    const stsd = find(init, minf, "stbl", "stsd");
    // Subtitles stay selectable, but are not switched on by themselves.
    const flags = init.readUIntBE(tkhd.data + 1, 3) & (handler === "vide" || handler === "soun" ? 0xffffff : 0xfffffe);

    const stbl = box("stbl",
      init.subarray(stsd.start, stsd.end),
      box("stts", u32(0), this.durations.finish()),
      ...(this.composed ? [box("ctts", u32(0x01000000), this.compositions.finish())] : []),
      ...(this.sync.length < this.samples ? [box("stss", u32(0, this.sync.length), this.sync.bytes())] : []),
      box("stsc", u32(0, this.chunkRuns.length / 3), this.chunkRuns.bytes()),
      box("stsz", u32(0, 0, this.samples), this.sizes.bytes()),
      box("co64", u32(0, this.chunks.length), u64(...this.chunks)));
    const minfRest = [...boxes(init, minf)].filter((child) => child.type !== "stbl")
      .map((child) => init.subarray(child.start, child.end));
    // A track that starts late gets an empty edit first, which keeps it in sync with the others.
    const edits = delay > 0 ? [box("edts", box("elst", u32(0x01000000, 2),
      u64(delay), Buffer.alloc(8, 0xff), u32(0x00010000), u64(shown, 0), u32(0x00010000)))] : [];

    return {
      duration: delay + shown,
      trak: box("trak",
        box("tkhd", u32(0x01000000 | flags), u64(0, 0), u32(this.id, 0), u64(delay + shown),
          init.subarray(tkhd.data + (init[tkhd.data] === 1 ? 36 : 24), tkhd.end)),
        ...edits,
        box("mdia",
          box("mdhd", u32(0x01000000), u64(0, 0), u32(this.timescale), u64(media),
            init.subarray(mdhd.data + (init[mdhd.data] === 1 ? 32 : 20), mdhd.end)),
          init.subarray(hdlr.start, hdlr.end),
          box("minf", ...minfRest, stbl))),
    };
  }
}

class Flattener {
  private written = 0;
  private moov: Buffer | undefined;
  private readonly tracks = new Map<number, Track>();
  /** Sample runs of the last fragment header, waiting for its media data. Offsets count from that header. */
  private pending: { track: Track; offset: number; samples: number }[] = [];
  private moofSize = 0;
  /** A box header, or a whole moov/moof, that has not fully arrived. */
  private held: Buffer[] = [];
  private heldBytes = 0;
  /** Bytes left of the current box, which are either passed on or dropped. */
  private left = 0;
  private passing = false;

  constructor(private readonly emit: (chunk: Uint8Array) => void) {}

  private write(chunk: Uint8Array): void {
    this.written += chunk.length;
    this.emit(chunk);
  }

  push(input: Uint8Array): void {
    let chunk: Buffer = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    let need = this.neededBytes();
    while (chunk.length) {
      if (this.left > 0) {
        const part = chunk.subarray(0, this.left);
        this.left -= part.length;
        chunk = chunk.subarray(part.length);
        if (this.passing) this.write(part);
        continue;
      }
      const part = chunk.subarray(0, need - this.heldBytes);
      this.held.push(part);
      this.heldBytes += part.length;
      chunk = chunk.subarray(part.length);
      if (this.heldBytes < need) return;
      need = this.neededBytes();
      if (this.heldBytes < need) continue;
      const head = Buffer.concat(this.held);
      this.held = [];
      this.heldBytes = 0;
      this.takeHead(head);
      need = 8;
    }
  }

  /** How much to collect: 8 bytes to know a box, 16 for a long one, and all of a moov or moof. */
  private neededBytes(): number {
    if (this.heldBytes < 8) return 8;
    if (this.held.length > 1 && this.held[0].length < 8) this.held = [Buffer.concat(this.held)];
    const head = this.held[0];
    const size = head.readUInt32BE(0);
    if (size === 1) return 16;
    if (size < 8) throw new Error("Invalid MP4 structure.");
    if (!["moov", "moof"].includes(head.toString("latin1", 4, 8))) return 8;
    if (size > MAX_HEADER_BOX) throw new Error("MP4 header is too large.");
    return size;
  }

  private takeHead(head: Buffer): void {
    const type = head.toString("latin1", 4, 8);
    if (type === "moov") return this.takeInit(head);
    if (type === "moof") return this.takeFragment(head);
    const size = head.length === 16 ? Number(head.readBigUInt64BE(8)) : head.readUInt32BE(0);
    if (!Number.isSafeInteger(size) || size < head.length) throw new Error("Invalid MP4 structure.");
    this.left = size - head.length;
    this.passing = type === "mdat";
    if (!this.passing) return;
    for (const { track, offset, samples } of this.pending) {
      const inMdat = offset - this.moofSize;
      if (inMdat < head.length || inMdat > size) throw new Error("Invalid MP4 fragment.");
      track.addChunk(this.written + inMdat, samples);
    }
    this.pending = [];
    this.write(head);
  }

  private takeInit(moov: Buffer): void {
    if (this.moov) throw new Error("MP4 has two headers.");
    this.moov = moov;
    this.write(box("ftyp", Buffer.from("isom"), u32(0x200), Buffer.from("isomiso2mp41")));
    const root = { data: 8, end: moov.length };
    for (const child of boxes(moov, root)) {
      if (child.type !== "trak") continue;
      const track = new Track(moov, child);
      this.tracks.set(track.id, track);
    }
    for (const trex of boxes(moov, find(moov, root, "mvex"))) {
      const track = trex.type === "trex" ? this.tracks.get(moov.readUInt32BE(trex.data + 4)) : undefined;
      if (!track) continue;
      track.defaults = {
        duration: moov.readUInt32BE(trex.data + 12),
        size: moov.readUInt32BE(trex.data + 16),
        flags: moov.readUInt32BE(trex.data + 20),
      };
    }
  }

  private takeFragment(moof: Buffer): void {
    if (this.pending.length) throw new Error("MP4 fragment has no media data.");
    this.moofSize = moof.length;
    for (const traf of boxes(moof, { data: 8, end: moof.length })) {
      if (traf.type !== "traf") continue;
      const tfhd = find(moof, traf, "tfhd");
      const track = this.tracks.get(moof.readUInt32BE(tfhd.data + 4));
      const flags = moof.readUIntBE(tfhd.data + 1, 3);
      // Offsets must count from this fragment, not from an absolute file position.
      if (!track || flags & 0x1) throw new Error("Unsupported MP4 fragment.");
      let at = tfhd.data + 8 + (flags & 0x2 ? 4 : 0);
      const field = (flag: number, fallback: number) => {
        if (!(flags & flag)) return fallback;
        at += 4;
        return moof.readUInt32BE(at - 4);
      };
      const defaults: SampleDefaults = {
        duration: field(0x8, track.defaults.duration),
        size: field(0x10, track.defaults.size),
        flags: field(0x20, track.defaults.flags),
      };
      const tfdt = find(moof, traf, "tfdt");
      const pause = track.startFragment(moof[tfdt.data] === 1 ? Number(moof.readBigUInt64BE(tfdt.data + 4)) : moof.readUInt32BE(tfdt.data + 4));
      if (pause) {
        // An empty text sample: a zero length and no text.
        track.addSample(pause, 2, 0, 0);
        track.addChunk(this.written + 8, 1);
        this.write(box("mdat", Buffer.alloc(2)));
      }
      for (const child of boxes(moof, traf)) {
        if (child.type === "trun") this.takeRun(moof, child, track, defaults);
      }
    }
  }

  private takeRun(moof: Buffer, trun: Box, track: Track, defaults: SampleDefaults): void {
    const flags = moof.readUIntBE(trun.data + 1, 3);
    const samples = moof.readUInt32BE(trun.data + 4);
    if (!samples) return;
    if (!(flags & 0x1)) throw new Error("Unsupported MP4 fragment.");
    const offset = moof.readInt32BE(trun.data + 8);
    let at = trun.data + 12;
    const next = (flag: number, fallback: number) => {
      if (!(flags & flag)) return fallback;
      at += 4;
      return moof.readUInt32BE(at - 4);
    };
    const firstFlags = flags & 0x4 ? next(0x4, 0) : undefined;
    for (let i = 0; i < samples; i += 1) {
      const duration = next(0x100, defaults.duration);
      const size = next(0x200, defaults.size);
      const sampleFlags = next(0x400, defaults.flags);
      const composition = next(0x800, 0) | 0;
      track.addSample(duration, size, i === 0 && firstFlags !== undefined ? firstFlags : sampleFlags, composition);
    }
    if (at > trun.end) throw new Error("Invalid MP4 fragment.");
    this.pending.push({ track, offset, samples });
  }

  finish(): void {
    const { moov } = this;
    const used = [...this.tracks.values()].filter((track) => track.samples > 0);
    if (!moov || !used.length || this.heldBytes || this.left || this.pending.length) {
      throw new Error("The converted movie is incomplete.");
    }
    const mvhd = find(moov, { data: 8, end: moov.length }, "mvhd");
    const long = moov[mvhd.data] === 1;
    const timescale = moov.readUInt32BE(mvhd.data + (long ? 20 : 12));
    const tracks = used.map((track) => track.finish(timescale));
    this.write(box("moov",
      box("mvhd", u32(0x01000000), u64(0, 0), u32(timescale), u64(Math.max(...tracks.map((track) => track.duration))),
        moov.subarray(mvhd.data + (long ? 32 : 20), mvhd.end)),
      ...tracks.map((track) => track.trak)));
  }
}

export function flattenFragmentedMp4(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let flattener: Flattener;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    start(controller) { flattener = new Flattener((chunk) => controller.enqueue(chunk)); },
    transform(chunk) { flattener.push(chunk); },
    flush() { flattener.finish(); },
  }));
}
