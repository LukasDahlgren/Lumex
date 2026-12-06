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
