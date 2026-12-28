import { matroskaIndexLayout, patchMatroskaIndex } from "./matroska";

// FFmpeg cannot seek back in a pipe, so the Matroska it streams to an upload has no Cues (seek
// index) and an unknown-size Segment. Without Cues, mpv can only seek by reading every cluster up to
// the target. This indexer follows the stream as it passes, records where each cluster starts and
// its first keyframe, and appends Cues plus a SeekHead that names them after the last cluster.
// The playback proxy then points the header's SeekHead at those Cues (see matroska.ts).

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  CueRelativePosition: 0xf0,
  CueDuration: 0xb2,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  Cluster: 0x1f43b675,
  Timestamp: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  ReferenceBlock: 0xfb,
  BlockDuration: 0x9b,
} as const;

const MAX_HEADER_ELEMENT_BYTES = 1024 * 1024;
const BLOCK_HEADER_BYTES = 16;
const MAX_CUE_POINTS = 2_000_000;

/** An EBML variable-length integer at `offset`: undefined when incomplete, null when invalid. */
export function readVint(data: Uint8Array, offset: number, keepMarker: boolean, maxLength: number):
  { value: number; length: number; unknown: boolean } | undefined | null {
  if (offset >= data.length) return undefined;
  const first = data[offset];
  if (!first) return null;
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) { mask >>= 1; length += 1; }
  if (length > maxLength) return null;
  if (offset + length > data.length) return undefined;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + data[offset + i];
    allOnes &&= data[offset + i] === 0xff;
  }
  const unknown = !keepMarker && allOnes;
  // The unknown-size marker is all ones, which is past the safe integer range at 8 bytes.
  if (!unknown && !Number.isSafeInteger(value)) return null;
  return { value: unknown ? 0 : value, length, unknown };
}

export function readUint(data: Uint8Array): number {
  let value = 0;
  for (const byte of data) value = value * 256 + byte;
  return value;
}

/** Iterates the child elements of a fully buffered EBML body. */
export function* children(data: Uint8Array): Generator<{ id: number; body: Uint8Array }> {
  for (let offset = 0; offset < data.length;) {
    const id = readVint(data, offset, true, 4);
    const size = id && readVint(data, offset + id.length, false, 8);
    if (!id || !size || size.unknown) return;
    const start = offset + id.length + size.length;
    if (start + size.value > data.length) return;
    yield { id: id.value, body: data.subarray(start, start + size.value) };
    offset = start + size.value;
  }
}

function encodeUint(value: number): Buffer {
  const bytes: number[] = [];
  do {
    bytes.unshift(value % 256);
    value = Math.floor(value / 256);
  } while (value > 0);
  return Buffer.from(bytes);
}

function encodeId(id: number): Buffer {
  return encodeUint(id);
}

/** An element size, at least `minLength` bytes long. */
export function encodeSize(size: number, minLength = 1): Buffer {
  let length = Math.max(1, minLength);
  while (length < 8 && size >= 2 ** (7 * length) - 1) length += 1;
  const bytes = Buffer.alloc(length);
  let value = size;
  for (let i = length - 1; i >= 0; i -= 1) {
    bytes[i] = value % 256;
    value = Math.floor(value / 256);
  }
  bytes[0] |= 0x80 >> (length - 1);
  return bytes;
}

export function ebmlElement(id: number, body: Buffer, minSizeLength = 1): Buffer {
  return Buffer.concat([encodeId(id), encodeSize(body.length, minSizeLength), body]);
}

export function seekEntry(id: number, position: number): Buffer {
  return ebmlElement(ID.Seek, Buffer.concat([
    ebmlElement(ID.SeekID, encodeId(id)),
    ebmlElement(ID.SeekPosition, encodeUint(position)),
  ]));
}

interface Container { id: number; end: number }
interface CuePoint { time: number; track: number; position: number; relative?: number; duration?: number }

/** Follows a streamed Matroska file and builds the Cues FFmpeg could not write. */
export class MatroskaStreamIndexer {
  private position = 0;
  private pending: Buffer = Buffer.alloc(0);
  private skip = 0;
  private collect?: { size: number; rest: number; handle: (body: Uint8Array) => void };
  private readonly stack: Container[] = [];
  private segmentData?: number;
  /** Set once the stream turns out not to need (or not to allow) an appended index. */
  private stopped?: "failed" | "indexed";
  private videoTracks = new Set<number>();
  /** Every subtitle block is cued with its position in the cluster, as FFmpeg and mkvmerge do,
   * so a single line can be read without the rest of the file (matroska-subtitles.ts). */
  private subtitleTracks = new Set<number>();
  private firstTrack?: number;
  private readonly mediaTracks = new Set<number>();
  private readonly tracksWithData = new Set<number>();
  private cluster?: { position: number; dataStart: number; timestamp?: number; cued: Set<number> };
  private group?: { track?: number; time?: number; reference: boolean; start: number; duration?: number };
  private readonly cues: CuePoint[] = [];

  push(chunk: Uint8Array): void {
    if (this.stopped) return;
    const data = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let i = 0;
    while (!this.stopped) {
      if (this.skip) {
        const n = Math.min(this.skip, data.length - i);
        this.skip -= n;
        i += n;
        this.position += n;
        if (this.skip) break;
        continue;
      }
      if (this.collect) {
        if (data.length - i < this.collect.size) break;
        const { size, rest, handle } = this.collect;
        this.collect = undefined;
        handle(data.subarray(i, i + size));
        i += size;
        this.position += size;
        this.skip = rest;
        continue;
      }
      if (!this.closeContainers()) break;
      if (i >= data.length) break;
      const id = readVint(data, i, true, 4);
      if (id === null) { this.stop("failed"); break; }
      if (!id) break;
      const size = readVint(data, i + id.length, false, 8);
      if (size === null) { this.stop("failed"); break; }
      if (!size) break;
      const headerLength = id.length + size.length;
      const elementStart = this.position;
      i += headerLength;
      this.position += headerLength;
      this.element(id.value, size.unknown ? undefined : size.value, elementStart);
    }
    this.pending = this.stopped ? Buffer.alloc(0) : Buffer.from(data.subarray(i));
  }

  /** The bytes to append after the stream, or undefined when it should be left as it is. */
  finish(): Buffer | undefined {
    const cues = this.cuesElement();
    if (!cues) return undefined;
    const seekHead = ebmlElement(ID.SeekHead, seekEntry(ID.Cues, this.position - this.segmentData!));
    return Buffer.concat([cues, seekHead]);
  }

  /** The Cues for a stream that has ended cleanly, or undefined when it cannot be indexed. */
  cuesElement(): Buffer | undefined {
    if (this.stopped || this.segmentData === undefined || this.skip || this.collect || this.pending.length) return undefined;
    this.closeContainers();
    if (this.stack.some(container => container.id !== ID.Segment) || !this.cues.length) return undefined;
    // Subtitle blocks are cued as they pass, which can be slightly out of time order.
    const ordered = this.cues.map((cue, i) => ({ cue, i })).sort((a, b) => a.cue.time - b.cue.time || a.i - b.i);
    const points = ordered.map(({ cue }) => ebmlElement(ID.CuePoint, Buffer.concat([
      ebmlElement(ID.CueTime, encodeUint(cue.time)),
      ebmlElement(ID.CueTrackPositions, Buffer.concat([
        ebmlElement(ID.CueTrack, encodeUint(cue.track)),
        ebmlElement(ID.CueClusterPosition, encodeUint(cue.position)),
        ...(cue.relative !== undefined ? [ebmlElement(ID.CueRelativePosition, encodeUint(cue.relative))] : []),
        ...(cue.duration !== undefined ? [ebmlElement(ID.CueDuration, encodeUint(cue.duration))] : []),
      ])),
    ])));
    return ebmlElement(ID.Cues, Buffer.concat(points));
  }

  /** True when a video or audio track the header lists never got any data. */
  hasEmptyMediaTrack(): boolean {
    return !this.stopped && [...this.mediaTracks].some((track) => !this.tracksWithData.has(track));
  }

  private stop(reason: "failed" | "indexed"): void {
    this.stopped = reason;
    this.pending = Buffer.alloc(0);
  }

  /** Leaves every container the stream has passed the end of. False when one overran. */
  private closeContainers(): boolean {
    while (this.stack.length && this.position >= this.stack[this.stack.length - 1].end) {
      const container = this.stack.pop()!;
      if (this.position > container.end) { this.stop("failed"); return false; }
      if (container.id === ID.BlockGroup) this.endGroup();
      if (container.id === ID.Cluster) this.cluster = undefined;
    }
    return true;
  }

  private collectBody(size: number, limit: number, handle: (body: Uint8Array) => void): void {
    const take = Math.min(size, limit);
    this.collect = { size: take, rest: size - take, handle };
  }

  private skipBody(size: number | undefined): void {
    if (size === undefined) { this.stop("failed"); return; }
    this.skip = size;
  }

  private element(id: number, size: number | undefined, elementStart: number): void {
    const parent = this.stack[this.stack.length - 1]?.id;
    const end = size === undefined ? Infinity : this.position + size;
    if (parent === undefined) {
      if (id === ID.EBML) return this.skipBody(size);
      if (id !== ID.Segment || this.segmentData !== undefined) return this.stop("failed");
      // A sized Segment was written by a muxer that could seek; it has its own index.
      if (size !== undefined) return this.stop("indexed");
      this.segmentData = this.position;
      this.stack.push({ id, end });
      return;
    }
    if (parent === ID.Segment) {
      if (id === ID.Cues) return this.stop("indexed");
      if (id === ID.SeekHead && size !== undefined && size <= MAX_HEADER_ELEMENT_BYTES) {
        return this.collectBody(size, size, (body) => {
          for (const seek of children(body)) {
            if (seek.id !== ID.Seek) continue;
            for (const field of children(seek.body)) {
              if (field.id === ID.SeekID && readUint(field.body) === ID.Cues) this.stop("indexed");
            }
          }
        });
      }
      if (id === ID.Tracks && size !== undefined && size <= MAX_HEADER_ELEMENT_BYTES) {
        return this.collectBody(size, size, (body) => this.readTracks(body));
      }
      if (id === ID.Cluster) {
        if (size === undefined) return this.stop("failed");
        this.cluster = { position: elementStart - this.segmentData!, dataStart: this.position, cued: new Set() };
        this.stack.push({ id, end });
        return;
      }
      return this.skipBody(size);
    }
    if (size === undefined) return this.stop("failed");
    if (parent === ID.Cluster) {
      if (id === ID.Timestamp && size <= 8) {
        return this.collectBody(size, size, (body) => { if (this.cluster) this.cluster.timestamp = readUint(body); });
      }
      if (id === ID.SimpleBlock) {
        return this.collectBody(size, BLOCK_HEADER_BYTES, (body) => {
          const block = this.readBlock(body);
          if (block && this.subtitleTracks.has(block.track)) this.subtitle(block.track, block.time, elementStart);
          else if (block && body.length > block.flagsAt && body[block.flagsAt] & 0x80) this.keyframe(block.track, block.time);
        });
      }
      if (id === ID.BlockGroup) {
        this.group = { reference: false, start: elementStart };
        this.stack.push({ id, end });
        return;
      }
      return this.skipBody(size);
    }
    if (parent === ID.BlockGroup) {
      if (id === ID.Block) {
        return this.collectBody(size, BLOCK_HEADER_BYTES, (body) => {
          const block = this.readBlock(body);
          if (block && this.group) { this.group.track = block.track; this.group.time = block.time; }
        });
      }
      if (id === ID.ReferenceBlock && this.group) this.group.reference = true;
      if (id === ID.BlockDuration && size <= 8) {
        return this.collectBody(size, size, (body) => { if (this.group) this.group.duration = readUint(body); });
      }
      return this.skipBody(size);
    }
    return this.skipBody(size);
  }

  private readTracks(body: Uint8Array): void {
    for (const entry of children(body)) {
      if (entry.id !== ID.TrackEntry) continue;
      let number: number | undefined;
      let type: number | undefined;
      for (const field of children(entry.body)) {
        if (field.id === ID.TrackNumber) number = readUint(field.body);
        if (field.id === ID.TrackType) type = readUint(field.body);
      }
      if (number === undefined) continue;
      this.firstTrack ??= number;
      if (type === 1) this.videoTracks.add(number);
      if (type === 1 || type === 2) this.mediaTracks.add(number);
      if (type === 0x11) this.subtitleTracks.add(number);
    }
  }

  /** A block's track number and absolute time, from its header. */
  private readBlock(body: Uint8Array): { track: number; time: number; flagsAt: number } | undefined {
    const track = readVint(body, 0, false, 8);
    if (!track || track.length + 3 > body.length || this.cluster?.timestamp === undefined) return undefined;
    this.tracksWithData.add(track.value);
    const relative = Buffer.from(body.buffer, body.byteOffset, body.byteLength).readInt16BE(track.length);
    return { track: track.value, time: Math.max(0, this.cluster.timestamp + relative), flagsAt: track.length + 2 };
  }

  private endGroup(): void {
    const group = this.group;
    this.group = undefined;
    if (!group || group.track === undefined || group.time === undefined) return;
    if (this.subtitleTracks.has(group.track)) this.subtitle(group.track, group.time, group.start, group.duration);
    else if (!group.reference) this.keyframe(group.track, group.time);
  }

  private subtitle(track: number, time: number, elementStart: number, duration?: number): void {
    const cluster = this.cluster;
    if (!cluster || this.cues.length >= MAX_CUE_POINTS) return;
    this.cues.push({
      time, track, position: cluster.position, relative: elementStart - cluster.dataStart,
      ...(duration !== undefined ? { duration } : {}),
    });
  }

  /** Cues the first keyframe of each indexed track in a cluster, as FFmpeg does for seekable output. */
  private keyframe(track: number, time: number): void {
    const cluster = this.cluster;
    if (!cluster || cluster.cued.has(track) || this.cues.length >= MAX_CUE_POINTS) return;
    if (this.videoTracks.size ? !this.videoTracks.has(track) : track !== this.firstTrack) return;
    cluster.cued.add(track);
    this.cues.push({ time, track, position: cluster.position });
  }
}

/** Passes a streamed Matroska file through unchanged and appends the index it is missing. */
export function appendMatroskaIndex(body: ReadableStream<Uint8Array>, indexer = new MatroskaStreamIndexer()): ReadableStream<Uint8Array> {
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      indexer.push(chunk);
      controller.enqueue(chunk);
    },
    flush(controller) {
      const trailer = indexer.finish();
      if (trailer) controller.enqueue(trailer);
    },
  }));
}

/** How long the header may grow before a stream counts as not FFmpeg's streamed Matroska. */
const RESERVE_HEADER_LIMIT = 256 * 1024;
const FILLER_CHUNK = 1024 * 1024;

/** The header of a Void element exactly `length` bytes long; none for 1 byte, which no element fits. */
function voidHeader(length: number): Buffer | undefined {
  for (let sizeLength = 1; sizeLength <= 8 && 1 + sizeLength <= length; sizeLength += 1) {
    const bodyLength = length - 1 - sizeLength;
    if (bodyLength < 2 ** (7 * sizeLength) - 1) return Buffer.concat([Buffer.from([0xec]), encodeSize(bodyLength, sizeLength)]);
  }
  return undefined;
}

export type ReservedIndexOutcome = "reserved" | "appended" | "unindexed";

/**
 * Streams FFmpeg's piped Matroska as a standard, seekable file in one pass. Before any byte leaves,
 * the header's SeekHead is pointed at `cuesAt`, an absolute offset past the largest the media can
 * grow. After the last cluster, a Void fills the gap and the Cues start exactly there, so every
 * player finds them from the header. The Segment keeps its unknown size, so a wrong guess can never
 * cut playback short: when the media runs past `cuesAt`, the Cues and a SeekHead naming them are
 * appended instead, as appendMatroskaIndex does, and seeking outside Lumex reads through the file.
 * The filler is produced as the consumer pulls, so it never sits in memory.
 */
export function reserveMatroskaIndex(
  body: ReadableStream<Uint8Array>,
  cuesAt: number,
  onOutcome?: (outcome: ReservedIndexOutcome, fillerBytes: number) => void,
  indexer = new MatroskaStreamIndexer(),
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let head: Buffer | undefined = Buffer.alloc(0);
  let reserved = false;
  let emitted = 0;
  let ending: (Buffer | number)[] | undefined;
  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) => {
    emitted += chunk.byteLength;
    controller.enqueue(chunk);
  };
  /** Sends the buffered header, pointed at the reserved Cues when FFmpeg's layout allows it. */
  const release = (controller: ReadableStreamDefaultController<Uint8Array>, complete: boolean): boolean => {
    const buffered = head!;
    const layout = matroskaIndexLayout(buffered, complete || buffered.length >= RESERVE_HEADER_LIMIT);
    if (layout === undefined) return false;
    head = undefined;
    if (layout && Number.isSafeInteger(cuesAt) && cuesAt > buffered.length) {
      const patched = Buffer.from(buffered);
      if (patchMatroskaIndex(patched, layout, cuesAt - layout.segmentData)) {
        reserved = true;
        emit(controller, patched);
        return true;
      }
    }
    if (buffered.length) emit(controller, buffered);
    return true;
  };
  const finish = () => {
    const mediaEnd = emitted;
    const gap = cuesAt - mediaEnd;
    const cues = reserved && gap >= 0 && gap !== 1 ? indexer.cuesElement() : undefined;
    const filler = cues && gap ? voidHeader(gap) : undefined;
    if (cues && (gap === 0 || filler)) {
      ending = gap ? [filler!, gap - filler!.length, cues] : [cues];
      onOutcome?.("reserved", gap);
      return;
    }
    const trailer = indexer.finish();
    ending = trailer ? [trailer] : [];
    onOutcome?.(trailer ? "appended" : "unindexed", 0);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (ending) {
          const next = ending[0];
          if (next === undefined) { controller.close(); return; }
          if (typeof next === "number") {
            const size = Math.min(next, FILLER_CHUNK);
            if (next - size) ending[0] = next - size; else ending.shift();
            if (size) { emit(controller, new Uint8Array(size)); return; }
            continue;
          }
          ending.shift();
          emit(controller, next);
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          if (head) release(controller, true);
          finish();
          continue;
        }
        indexer.push(value);
        if (head) {
          head = Buffer.concat([head, value]);
          if (release(controller, false)) return;
          continue;
        }
        emit(controller, value);
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
