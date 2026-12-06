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
const CUES_ID = 0x1c53bb6b;
const VOID_ID = 0xec;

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
