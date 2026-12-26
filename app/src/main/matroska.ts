import { ebmlElement, encodeSize, seekEntry } from "./matroska-index";

/** Reads an EBML variable-length integer. IDs keep their length marker; sizes do not. */
function readVint(data: Buffer, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | undefined {
  const first = data[offset];
  if (!first) return undefined;
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) { mask >>= 1; length += 1; }
  if (offset + length > data.length) return undefined;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + data[offset + i];
    allOnes &&= data[offset + i] === 0xff;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

/**
 * Finds the absolute offset of a Matroska file's Cues (seek index) from the SeekHead in its
 * first bytes. mpv reads the Cues right after the header, so they can be requested in parallel.
 */
export function matroskaCuesOffset(head: Buffer): number | undefined {
  const element = (offset: number) => {
    const id = readVint(head, offset, true);
    const size = id && readVint(head, offset + id.length, false);
    if (!id || !size || (!size.unknown && !Number.isSafeInteger(size.value))) return undefined;
    return { id: id.value, data: offset + id.length + size.length, size: size.unknown ? undefined : size.value };
  };
  const ebml = element(0);
  if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.size === undefined) return undefined;
  const segment = element(ebml.data + ebml.size);
  if (!segment || segment.id !== 0x18538067) return undefined;
  let offset = segment.data;
  for (let children = 0; children < 8 && offset < head.length; children += 1) {
    const child = element(offset);
    if (!child || child.size === undefined) return undefined;
    if (child.id === 0x1f43b675) return undefined; // The first Cluster: no SeekHead before the media.
    if (child.id === 0x114d9b74) {
      const end = Math.min(child.data + child.size, head.length);
      for (let seek = child.data; seek < end;) {
        const entry = element(seek);
        if (!entry || entry.size === undefined) return undefined;
        if (entry.id === 0x4dbb) {
          let target: number | undefined;
          let position: number | undefined;
          for (let field = entry.data; field < Math.min(entry.data + entry.size, end);) {
            const value = element(field);
            if (!value || value.size === undefined || value.size > 8 || value.data + value.size > head.length) return undefined;
            const bytes = head.subarray(value.data, value.data + value.size);
            const number = bytes.reduce((total, byte) => total * 256 + byte, 0);
            if (value.id === 0x53ab) target = number;
            if (value.id === 0x53ac) position = number;
            field = value.data + value.size;
          }
          if (target === 0x1c53bb6b && position !== undefined && Number.isSafeInteger(segment.data + position)) {
            return segment.data + position;
          }
        }
        seek = entry.data + entry.size;
      }
      return undefined;
    }
    offset = child.data + child.size;
  }
  return undefined;
}

const SEGMENT_ID = 0x18538067;
const SEEKHEAD_ID = 0x114d9b74;
const SEEK_ID = 0x4dbb;
const SEEK_ID_FIELD = 0x53ab;
const SEEK_POSITION_FIELD = 0x53ac;
const INFO_ID = 0x1549a966;
const TIMESTAMP_SCALE_ID = 0x2ad7b1;
const TRACKS_ID = 0x1654ae6b;
const TRACK_ENTRY_ID = 0xae;
const TRACK_NUMBER_ID = 0xd7;
const TRACK_TYPE_ID = 0x83;
const CLUSTER_ID = 0x1f43b675;
const CUES_ID = 0x1c53bb6b;
const CUE_POINT_ID = 0xbb;
const CUE_TIME_ID = 0xb3;
const CUE_TRACK_POSITIONS_ID = 0xb7;
const CUE_TRACK_ID = 0xf7;
const CUE_CLUSTER_POSITION_ID = 0xf1;
const VOID_ID = 0xec;
const DEFAULT_TIMESTAMP_SCALE = 1_000_000;

function readUintBE(data: Buffer, start: number, end: number): number | undefined {
  if (end <= start || end - start > 8 || end > data.length) return undefined;
  let value = 0;
  for (let i = start; i < end; i += 1) value = value * 256 + data[i];
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Exact byte length (header + body) of the EBML element at offset 0, when known and complete. */
export function matroskaElementTotalSize(data: Buffer, expectedId?: number): number | undefined {
  const header = headerAt(data, 0);
  if (!header || header.size === undefined) return undefined;
  if (expectedId !== undefined && header.id !== expectedId) return undefined;
  const total = header.data + header.size;
  return Number.isSafeInteger(total) ? total : undefined;
}

/** Most movies' Cues fit in this, so the element's size and body arrive in one request. */
const CUES_READ_BYTES = 256 * 1024;

/**
 * The whole Cues element at `offset`, read in one request unless it is larger than most.
 * `head` holds the start of the file. Returns why when the element cannot be used.
 */
export async function readMatroskaCues(
  read: (start: number, end: number) => Promise<Buffer>,
  head: Buffer,
  offset: number,
  fileSize: number,
  maxBytes: number,
): Promise<Buffer | "invalid" | "too large"> {
  let bytes = head.subarray(offset);
  let total = matroskaElementTotalSize(bytes, 0x1c53bb6b);
  if (total === undefined) {
    bytes = await read(offset, Math.min(fileSize, offset + CUES_READ_BYTES) - 1);
    total = matroskaElementTotalSize(bytes, 0x1c53bb6b);
  }
  if (total === undefined) return "invalid";
  if (total > maxBytes || offset + total > fileSize) return "too large";
  if (total <= bytes.length) return bytes.subarray(0, total);
  return Buffer.concat([bytes, await read(offset + bytes.length, offset + total - 1)]);
}

/** Reads the Segment data offset, TimestampScale, and video track numbers from a Matroska header. */
export function matroskaSegmentInfo(head: Buffer): { segmentData: number; timestampScale: number; videoTracks: Set<number> } | undefined {
  const ebml = headerAt(head, 0);
  if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.size === undefined) return undefined;
  const segment = headerAt(head, ebml.data + ebml.size);
  if (!segment || segment.id !== SEGMENT_ID) return undefined;
  let timestampScale = DEFAULT_TIMESTAMP_SCALE;
  const videoTracks = new Set<number>();
  let offset = segment.data;
  for (let count = 0; count < 32 && offset < head.length; count += 1) {
    const child = headerAt(head, offset);
    if (!child || child.size === undefined) break;
    if (child.id === CLUSTER_ID) break;
    const end = child.data + child.size;
    if (end > head.length) break;
    if (child.id === INFO_ID) {
      for (let pos = child.data; pos < end;) {
        const field = headerAt(head, pos);
        if (!field || field.size === undefined || field.data + field.size > end) break;
        if (field.id === TIMESTAMP_SCALE_ID) {
          const parsed = readUintBE(head, field.data, field.data + field.size);
          if (parsed && parsed > 0) timestampScale = parsed;
        }
        pos = field.data + field.size;
      }
    } else if (child.id === TRACKS_ID) {
      for (let pos = child.data; pos < end;) {
        const entry = headerAt(head, pos);
        if (!entry || entry.size === undefined || entry.data + entry.size > end) break;
        if (entry.id === TRACK_ENTRY_ID) {
          let trackNumber: number | undefined;
          let trackType: number | undefined;
          for (let fieldPos = entry.data; fieldPos < entry.data + entry.size;) {
            const field = headerAt(head, fieldPos);
            if (!field || field.size === undefined || field.data + field.size > entry.data + entry.size) break;
            if (field.id === TRACK_NUMBER_ID) trackNumber = readUintBE(head, field.data, field.data + field.size);
            if (field.id === TRACK_TYPE_ID) trackType = readUintBE(head, field.data, field.data + field.size);
            fieldPos = field.data + field.size;
          }
          if (trackNumber !== undefined && trackType === 1) videoTracks.add(trackNumber);
        }
        pos = entry.data + entry.size;
      }
    }
    offset = end;
  }
  return { segmentData: segment.data, timestampScale, videoTracks };
}

const BLOCK_ADDITION_MAPPING_ID = 0x41e4;
const BLOCK_ADD_ID_TYPE_ID = 0x41e7;
const BLOCK_ADD_ID_EXTRA_DATA_ID = 0x41ed;
// Dolby Vision configuration record types: dvcC (profiles 0-7), dvvC (8-10) and dvwC (11+).
const DOLBY_VISION_CONFIG_TYPES = new Set([0x64766343, 0x64767643, 0x64767743]);

/**
 * The Dolby Vision profile of the first video track, from its BlockAdditionMapping configuration
 * record. `null` when the whole Tracks element was read and that track has no such record;
 * `undefined` when the header is cut short or not Matroska, so the caller must not assume either.
 */
export function matroskaDolbyVisionProfile(head: Buffer): number | null | undefined {
  const ebml = headerAt(head, 0);
  if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.size === undefined) return undefined;
  const segment = headerAt(head, ebml.data + ebml.size);
  if (!segment || segment.id !== SEGMENT_ID) return undefined;
  let offset = segment.data;
  for (let count = 0; count < 32 && offset < head.length; count += 1) {
    const child = headerAt(head, offset);
    if (!child || child.size === undefined || child.id === CLUSTER_ID) return undefined;
    const end = child.data + child.size;
    if (child.id === TRACKS_ID) {
      if (end > head.length) return undefined;
      for (let pos = child.data; pos < end;) {
        const entry = headerAt(head, pos);
        if (!entry || entry.size === undefined || entry.data + entry.size > end) return undefined;
        const entryEnd = entry.data + entry.size;
        pos = entryEnd;
        if (entry.id !== TRACK_ENTRY_ID) continue;
        let video = false;
        let profile: number | null = null;
        for (let fieldPos = entry.data; fieldPos < entryEnd;) {
          const field = headerAt(head, fieldPos);
          if (!field || field.size === undefined || field.data + field.size > entryEnd) return undefined;
          if (field.id === TRACK_TYPE_ID) video = readUintBE(head, field.data, field.data + field.size) === 1;
          if (field.id === BLOCK_ADDITION_MAPPING_ID) {
            let type: number | undefined;
            let extra: Buffer | undefined;
            for (let mapPos = field.data; mapPos < field.data + field.size;) {
              const item = headerAt(head, mapPos);
              if (!item || item.size === undefined || item.data + item.size > field.data + field.size) return undefined;
              if (item.id === BLOCK_ADD_ID_TYPE_ID) type = readUintBE(head, item.data, item.data + item.size);
              if (item.id === BLOCK_ADD_ID_EXTRA_DATA_ID) extra = head.subarray(item.data, item.data + item.size);
              mapPos = item.data + item.size;
            }
            // Record: version major, version minor, then profile (7 bits) and level.
            if (type !== undefined && DOLBY_VISION_CONFIG_TYPES.has(type) && extra && extra.length >= 4) profile = extra[2] >> 1;
          }
          fieldPos = field.data + field.size;
        }
        if (video) return profile;
      }
      return null;
    }
    offset = end;
  }
  return undefined;
}

type CueEntry = { timeSec: number; position: number };
type CueIndex = { timestampScale: number; videoTracks: Set<number>; entries: CueEntry[] };

// Cached Cues buffers are immutable. Dropping a buffer also releases its sole index.
const cueIndexes = new WeakMap<Buffer, CueIndex>();

// Dense subtitle indexes can contain hundreds of thousands of points. Above this
// limit use the old constant-space lookup rather than retaining an object per cue.
const MAX_INDEXED_POINTS = 32_768;

function parseCueIndex(cues: Buffer, timestampScale: number, videoTracks: Set<number>, targetSec: number): CueEntry[] | CueEntry {
  const cuesHeader = headerAt(cues, 0);
  if (!cuesHeader || cuesHeader.id !== CUES_ID) return [];
  const cuesEnd = cuesHeader.size === undefined ? cues.length : Math.min(cuesHeader.data + cuesHeader.size, cues.length);
  const entries: CueEntry[] = [];
  let earliest: CueEntry | undefined;
  let previous: CueEntry | undefined;
  for (let offset = cuesHeader.data; offset < cuesEnd;) {
    const point = headerAt(cues, offset);
    if (!point || point.size === undefined || point.data + point.size > cuesEnd) break;
    if (point.id === CUE_POINT_ID) {
      let cueTime: number | undefined;
      let preferredPos: number | undefined;
      let fallbackPos: number | undefined;
      const pointEnd = point.data + point.size;
      for (let fieldPos = point.data; fieldPos < pointEnd;) {
        const field = headerAt(cues, fieldPos);
        if (!field || field.size === undefined || field.data + field.size > pointEnd) break;
        if (field.id === CUE_TIME_ID) {
          cueTime = readUintBE(cues, field.data, field.data + field.size);
        } else if (field.id === CUE_TRACK_POSITIONS_ID) {
          let track: number | undefined;
          let clusterPos: number | undefined;
          const posEnd = field.data + field.size;
          for (let subPos = field.data; subPos < posEnd;) {
            const sub = headerAt(cues, subPos);
            if (!sub || sub.size === undefined || sub.data + sub.size > posEnd) break;
            if (sub.id === CUE_TRACK_ID) track = readUintBE(cues, sub.data, sub.data + sub.size);
            if (sub.id === CUE_CLUSTER_POSITION_ID) clusterPos = readUintBE(cues, sub.data, sub.data + sub.size);
            subPos = sub.data + sub.size;
          }
          if (clusterPos !== undefined) {
            if (fallbackPos === undefined) fallbackPos = clusterPos;
            if (track !== undefined && videoTracks.has(track) && preferredPos === undefined) preferredPos = clusterPos;
          }
        }
        fieldPos = field.data + field.size;
      }
      const chosenPos = preferredPos ?? fallbackPos;
      if (cueTime !== undefined && chosenPos !== undefined) {
        const timeSec = (cueTime * timestampScale) / 1e9;
        const entry = { timeSec, position: chosenPos };
        if (entries.length <= MAX_INDEXED_POINTS) entries.push(entry);
        if (!earliest || timeSec < earliest.timeSec) earliest = entry;
        if (timeSec <= targetSec && (!previous || timeSec >= previous.timeSec)) previous = entry;
      }
    }
    offset = point.data + point.size;
  }
  if (entries.length > MAX_INDEXED_POINTS) return previous ?? earliest!;
  // Stable sorting preserves file order for duplicate timestamps.
  return entries.sort((a, b) => a.timeSec - b.timeSec);
}

/**
 * Resolves the absolute Cluster byte offset and timestamp for `targetSec` using the file's
 * header and cached Cues. Returns the last keyframe cluster at or before `targetSec`
 * (or the earliest cue if none precedes it).
 */
export function matroskaCueForTime(head: Buffer, cues: Buffer, targetSec: number): { offset: number; timeSec: number } | undefined {
  if (!Number.isFinite(targetSec) || targetSec < 0) return undefined;
  const info = matroskaSegmentInfo(head);
  if (!info) return undefined;
  let index = cueIndexes.get(cues);
  const cachedTracks = index?.videoTracks;
  if (!index || index.timestampScale !== info.timestampScale || !cachedTracks ||
      cachedTracks.size !== info.videoTracks.size ||
      ![...info.videoTracks].every(track => cachedTracks.has(track))) {
    const entries = parseCueIndex(cues, info.timestampScale, info.videoTracks, targetSec);
    if (!Array.isArray(entries)) {
      const offset = info.segmentData + entries.position;
      return Number.isSafeInteger(offset) ? { offset, timeSec: entries.timeSec } : undefined;
    }
    index = { timestampScale: info.timestampScale, videoTracks: info.videoTracks, entries };
    cueIndexes.set(cues, index);
  }
  const { entries } = index;
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (entries[mid].timeSec <= targetSec) low = mid + 1;
    else high = mid;
  }
  const chosen = entries[Math.max(0, low - 1)];
  if (!chosen) return undefined;
  const absolute = info.segmentData + chosen.position;
  return Number.isSafeInteger(absolute) ? { offset: absolute, timeSec: chosen.timeSec } : undefined;
}

/**
 * Resolves the absolute Cluster byte offset for `targetSec` using the file's header and cached Cues.
 * Returns the last keyframe cluster at or before `targetSec` (or the earliest cue if none precedes it).
 */
export function matroskaOffsetForTime(head: Buffer, cues: Buffer, targetSec: number): number | undefined {
  return matroskaCueForTime(head, cues, targetSec)?.offset;
}

/**
 * Extracts a minimal streaming Matroska header (`EBML` + unknown-size `Segment` + `Info` + `Tracks`)
 * so clusters starting at an arbitrary byte offset can be piped straight into FFmpeg.
 */
export function matroskaHeaderFeed(head: Buffer): Buffer | undefined {
  const ebml = headerAt(head, 0);
  if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.size === undefined) return undefined;
  const ebmlEnd = ebml.data + ebml.size;
  if (ebmlEnd > head.length) return undefined;
  const segment = headerAt(head, ebmlEnd);
  if (!segment || segment.id !== 0x18538067) return undefined;
  const limit = segment.size === undefined ? head.length : Math.min(head.length, segment.data + segment.size);
  let infoEl: Buffer | undefined;
  let tracksEl: Buffer | undefined;
  for (let off = segment.data; off < limit;) {
    const el = headerAt(head, off);
    if (!el || el.id === 0x1f43b675 || el.size === undefined) break;
    const end = el.data + el.size;
    if (end > limit) break;
    if (el.id === 0x1549a966) infoEl = head.subarray(off, end);
    else if (el.id === 0x1654ae6b) tracksEl = head.subarray(off, end);
    if (infoEl && tracksEl) break;
    off = end;
  }
  if (!infoEl || !tracksEl) return undefined;
  const unknownSegment = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  return Buffer.concat([head.subarray(0, ebmlEnd), unknownSegment, infoEl, tracksEl]);
}

/** Where a streamed Matroska header can take a pointer to Cues appended after its last cluster. */
export interface MatroskaIndexLayout {
  segmentData: number;
  segmentSizeOffset: number;
  segmentSizeLength: number;
  /** The SeekHead and the Void padding after it, which together are rewritten in place. */
  seekHeadOffset: number;
  spanEnd: number;
  /** The existing Seek elements, kept as they are. */
  seeks: Buffer[];
}

/** A plain element header at `offset`: undefined until enough bytes have arrived. */
function headerAt(data: Buffer, offset: number) {
  const id = readVint(data, offset, true);
  const size = id && readVint(data, offset + id.length, false);
  if (!id || !size) return undefined;
  const headerLength = id.length + size.length;
  return { id: id.value, sizeOffset: offset + id.length, sizeLength: size.length, data: offset + headerLength, size: size.unknown ? undefined : size.value };
}

function seekTargets(data: Buffer, start: number, end: number): { id?: number; position?: number; offset: number; end: number }[] {
  const seeks = [];
  for (let offset = start; offset < end;) {
    const entry = headerAt(data, offset);
    if (!entry || entry.size === undefined || entry.data + entry.size > end) return [];
    if (entry.id === SEEK_ID) {
      let id: number | undefined;
      let position: number | undefined;
      for (let field = entry.data; field < entry.data + entry.size;) {
        const value = headerAt(data, field);
        if (!value || value.size === undefined || value.size > 8 || value.data + value.size > entry.data + entry.size) return [];
        const number = data.subarray(value.data, value.data + value.size).reduce((total, byte) => total * 256 + byte, 0);
        if (value.id === SEEK_ID_FIELD) id = number;
        if (value.id === SEEK_POSITION_FIELD) position = number;
        field = value.data + value.size;
      }
      seeks.push({ id, position, offset, end: entry.data + entry.size });
    }
    offset = entry.data + entry.size;
  }
  return seeks;
}

/**
 * Reads a Matroska header for the layout FFmpeg streams: an unknown-size Segment whose SeekHead has
 * no Cues entry. Returns undefined while more bytes are needed (unless `complete`), and null when the
 * file is not like that, which includes every file that already has an index.
 */
export function matroskaIndexLayout(head: Buffer, complete: boolean): MatroskaIndexLayout | null | undefined {
  const more = complete ? null : undefined;
  // Anything that does not start like a Matroska file is settled from its first bytes.
  const magic = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
  if (!magic.subarray(0, Math.min(magic.length, head.length)).equals(head.subarray(0, magic.length))) return null;
  const ebml = headerAt(head, 0);
  if (!ebml) return more;
  if (ebml.id !== 0x1a45dfa3 || ebml.size === undefined) return null;
  const segment = headerAt(head, ebml.data + ebml.size);
  if (!segment) return more;
  if (segment.id !== SEGMENT_ID) return null;
  if (segment.size !== undefined) return null;
  const seekHead = headerAt(head, segment.data);
  if (!seekHead) return more;
  if (seekHead.id !== SEEKHEAD_ID || seekHead.size === undefined) return null;
  let spanEnd = seekHead.data + seekHead.size;
  if (spanEnd > head.length) return more;
  const seeks = seekTargets(head, seekHead.data, spanEnd);
  // A SeekHead that names another SeekHead may list the Cues there; leave such files alone.
  if (!seeks.length || seeks.some(seek => seek.id === CUES_ID || seek.id === SEEKHEAD_ID)) return null;
  for (;;) {
    const next = headerAt(head, spanEnd);
    if (!next) return more;
    if (next.id !== VOID_ID || next.size === undefined) break;
    spanEnd = next.data + next.size;
  }
  return {
    segmentData: segment.data,
    segmentSizeOffset: segment.sizeOffset,
    segmentSizeLength: segment.sizeLength,
    seekHeadOffset: segment.data,
    spanEnd,
    seeks: seeks.map(seek => Buffer.from(head.subarray(seek.offset, seek.end))),
  };
}

/**
 * Finds the Cues that Lumex appends to streamed uploads: the file must end in a SeekHead that names
 * them. `tail` holds the last bytes of the file and starts at `tailStart`. Returns the Cues position
 * relative to the Segment's data.
 */
export function matroskaAppendedCues(tail: Buffer, tailStart: number, segmentData: number): number | undefined {
  const marker = Buffer.from([0x11, 0x4d, 0x9b, 0x74]);
  for (let at = tail.lastIndexOf(marker); at >= 0; at = at ? tail.lastIndexOf(marker, at - 1) : -1) {
    const seekHead = headerAt(tail, at);
    if (!seekHead || seekHead.size === undefined || seekHead.data + seekHead.size !== tail.length) continue;
    const cues = seekTargets(tail, seekHead.data, tail.length).find(seek => seek.id === CUES_ID);
    if (cues?.position === undefined) return undefined;
    const absolute = segmentData + cues.position;
    // The Cues sit between the media and this SeekHead.
    return absolute > segmentData && absolute < tailStart + at ? cues.position : undefined;
  }
  return undefined;
}

/**
 * Rewrites the header in `head` so it names the Cues at `cuesPosition` (relative to the Segment's
 * data) and, given `fileSize`, states the Segment's real size; without it the size stays unknown.
 * The SeekHead keeps its place and length, using its Void padding, so no other byte moves. False
 * when it does not fit.
 */
export function patchMatroskaIndex(head: Buffer, layout: MatroskaIndexLayout, cuesPosition: number, fileSize?: number): boolean {
  if (head.length < layout.spanEnd) return false;
  const segmentSize = fileSize === undefined ? undefined : encodeSize(fileSize - layout.segmentData, layout.segmentSizeLength);
  if (segmentSize && segmentSize.length !== layout.segmentSizeLength) return false;
  const body = Buffer.concat([...layout.seeks, seekEntry(CUES_ID, cuesPosition)]);
  const span = layout.spanEnd - layout.seekHeadOffset;
  for (let sizeLength = 1; sizeLength <= 8; sizeLength += 1) {
    const seekHead = ebmlElement(SEEKHEAD_ID, body, sizeLength);
    if (seekHead.length > span) return false;
    const padding = voidElement(span - seekHead.length);
    if (!padding) continue;
    segmentSize?.copy(head, layout.segmentSizeOffset);
    Buffer.concat([seekHead, padding]).copy(head, layout.seekHeadOffset);
    return true;
  }
  return false;
}

/** A Void element of exactly `length` bytes; none for 1 byte, which no element fits. */
function voidElement(length: number): Buffer | undefined {
  if (length === 0) return Buffer.alloc(0);
  for (let sizeLength = 1; sizeLength <= 8 && 1 + sizeLength <= length; sizeLength += 1) {
    const size = encodeSize(length - 1 - sizeLength, sizeLength);
    if (size.length === sizeLength) return Buffer.concat([Buffer.from([VOID_ID]), size, Buffer.alloc(length - 1 - sizeLength)]);
  }
  return undefined;
}
