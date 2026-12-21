import zlib from "node:zlib";

/**
 * Pure-TypeScript Blu-ray PGS (Presentation Graphic Stream / S_HDMV/PGS) decoder and
 * indexed-color PNG encoder.
 *
 * Matroska stores PGS segments (PCS, WDS, PDS, ODS, END) inside Block payloads with the
 * `.sup` `PG`+PTS+DTS prefix stripped. Decoding only the tiny paletted RLE bitmaps into
 * indexed PNGs avoids touching 4K video frames on the CPU.
 */

export interface PgsRawBlock {
  /** Block timestamp in seconds (movie time). */
  timeSec: number;
  /** Decompressed Matroska block payload containing one or more PGS segments. */
  payload: Buffer;
}

export interface PgsOverlayImage {
  x: number;
  y: number;
  w: number;
  h: number;
  /** `data:image/png;base64,...` */
  src: string;
}

export interface PgsSubtitleCue {
  start: number;
  end: number;
  /** Composition canvas width (typically 1920 or 1280). */
  cw: number;
  /** Composition canvas height (typically 1080 or 720). */
  ch: number;
  items: PgsOverlayImage[];
}

export interface PgsSubtitlePage {
  cues: PgsSubtitleCue[];
}

const SEG_PDS = 0x14;
const SEG_ODS = 0x15;
const SEG_PCS = 0x16;
const SEG_WDS = 0x17;
const SEG_END = 0x80;

const MAX_CANVAS_DIM = 4096;
const MAX_OBJECT_PIXELS = 4096 * 2160;
const MAX_OBJECT_RLE_BYTES = 1024 * 1024;
const MAX_CUES_PER_PAGE = 200;
const MAX_PAGE_DATA_BYTES = 4 * 1024 * 1024;
/** The PGS format shows at most two objects at once. */
const MAX_COMPOSITION_OBJECTS = 2;
/** Display sets kept per page; an animated fade is about 24 per second. */
const MAX_DISPLAY_SETS = 10_000;
/** Bitmap work per page in pixels plus RLE bytes, about 120 full 1080p frames. A few KiB of RLE can describe far more. */
const MAX_PAGE_DECODE_UNITS = 256 * 1024 * 1024;
const DEFAULT_CUE_DURATION_SEC = 6;
const MAX_CUE_DURATION_SEC = 15;

interface CompositionObject {
  objectId: number;
  x: number;
  y: number;
  cropped: boolean;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
}

interface PendingComposition {
  timeSec: number;
  canvasWidth: number;
  canvasHeight: number;
  paletteId: number;
  objects: CompositionObject[];
}

interface PgsObjectBuffer {
  width: number;
  height: number;
  chunks: Buffer[];
  totalBytes: number;
}

/** 256-entry RGBA palette (4 bytes per entry: R, G, B, A). */
type PaletteRgba = Uint8Array;

function clamp255(n: number): number {
  return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

function createEmptyPalette(): PaletteRgba {
  return new Uint8Array(256 * 4);
}

function ycrcbToRgba(Y: number, Cr: number, Cb: number, A: number, hd: boolean): [number, number, number, number] {
  const y = (Y - 16) * 1.16438356;
  const cr = Cr - 128;
  const cb = Cb - 128;
  if (hd) {
    return [
      clamp255(y + 1.79274107 * cr),
      clamp255(y - 0.21324861 * cb - 0.53290933 * cr),
      clamp255(y + 2.11240179 * cb),
      A,
    ];
  }
  return [
    clamp255(y + 1.59602678 * cr),
    clamp255(y - 0.39176229 * cb - 0.81296765 * cr),
    clamp255(y + 2.01723214 * cb),
    A,
  ];
}

/** Decodes PGS RLE bytes into an 8-bit indexed pixel buffer of size `width * height`. */
export function decodePgsRle(rle: Buffer, width: number, height: number): Uint8Array {
  const pixels = new Uint8Array(width * height);
  let x = 0;
  let y = 0;
  let i = 0;
  const len = rle.length;
  while (i < len && y < height) {
    const b = rle[i++];
    if (b !== 0) {
      if (x < width) pixels[y * width + x] = b;
      x += 1;
      continue;
    }
    if (i >= len) break;
    const ctrl = rle[i++];
    if (ctrl === 0) {
      // End of line
      x = 0;
      y += 1;
      continue;
    }
    const mode = ctrl & 0xc0;
    let count: number;
    let color: number;
    if (mode === 0x00) {
      count = ctrl & 0x3f;
      color = 0;
    } else if (mode === 0x40) {
      if (i >= len) break;
      count = ((ctrl & 0x3f) << 8) | rle[i++];
      color = 0;
    } else if (mode === 0x80) {
      if (i >= len) break;
      count = ctrl & 0x3f;
      color = rle[i++];
    } else {
      if (i + 1 >= len) break;
      count = ((ctrl & 0x3f) << 8) | rle[i++];
      color = rle[i++];
    }
    if (color !== 0) {
      const rowOffset = y * width;
      const endX = Math.min(width, x + count);
      for (let px = x; px < endX; px += 1) pixels[rowOffset + px] = color;
    }
    x += count;
  }
  return pixels;
}

// ---------- Indexed PNG encoder ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = pngChunk("IEND", Buffer.alloc(0));

/**
 * Encodes an 8-bit indexed pixel buffer + 256-entry RGBA palette into a compact indexed PNG
 * (color type 3 with PLTE + tRNS). Returns null if the image is completely transparent.
 */
export function encodeIndexedPng(pixels: Uint8Array, width: number, height: number, palette: PaletteRgba): Buffer | null {
  if (width <= 0 || height <= 0 || pixels.length < width * height) return null;
  let maxIdx = 0;
  let hasOpaquePixel = false;
  for (let i = 0; i < width * height; i += 1) {
    const idx = pixels[i];
    if (idx > maxIdx) maxIdx = idx;
    if (!hasOpaquePixel && palette[idx * 4 + 3] > 0) hasOpaquePixel = true;
  }
  if (!hasOpaquePixel) return null;

  const paletteCount = maxIdx + 1;
  const plte = Buffer.allocUnsafe(paletteCount * 3);
  const trns = Buffer.allocUnsafe(paletteCount);
  for (let i = 0; i < paletteCount; i += 1) {
    plte[i * 3] = palette[i * 4];
    plte[i * 3 + 1] = palette[i * 4 + 1];
    plte[i * 3 + 2] = palette[i * 4 + 2];
    trns[i] = palette[i * 4 + 3];
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // indexed color
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Each scanline has a leading filter byte (0 = None).
  const raw = Buffer.allocUnsafe(height * (1 + width));
  for (let row = 0; row < height; row += 1) {
    const dst = row * (1 + width);
    raw[dst] = 0;
    const src = row * width;
    raw.set(pixels.subarray(src, src + width), dst + 1);
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", plte),
    pngChunk("tRNS", trns),
    pngChunk("IDAT", compressed),
    PNG_IEND,
  ]);
}

function cropIndexed(
  pixels: Uint8Array,
  srcW: number,
  srcH: number,
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number,
): { pixels: Uint8Array; w: number; h: number } | null {
  const x0 = Math.max(0, Math.min(srcW, cropX));
  const y0 = Math.max(0, Math.min(srcH, cropY));
  const w = Math.max(0, Math.min(srcW - x0, cropW));
  const h = Math.max(0, Math.min(srcH - y0, cropH));
  if (w <= 0 || h <= 0) return null;
  const out = new Uint8Array(w * h);
  for (let row = 0; row < h; row += 1) {
    const src = (y0 + row) * srcW + x0;
    out.set(pixels.subarray(src, src + w), row * w);
  }
  return { pixels: out, w, h };
}

/**
 * Decodes a time-ordered list of raw Matroska PGS blocks into timed PNG overlay cues.
 *
 * If `window` is provided, all blocks are processed in order to keep palette/object state
 * intact across display sets, and only cues overlapping `[window.start, window.end)` are
 * rendered to PNGs and returned.
 */
export function decodePgsBlocks(blocks: PgsRawBlock[], window?: { start: number; end: number }): PgsSubtitlePage {
  const sorted = [...blocks].sort((a, b) => a.timeSec - b.timeSec);
  const palettes = new Map<number, PaletteRgba>();
  const objects = new Map<number, PgsObjectBuffer>();
  let pending: PendingComposition | null = null;
  let lastCanvasHeight = 1080;

  interface DisplayEvent {
    timeSec: number;
    cw: number;
    ch: number;
    palette?: PaletteRgba;
    /** Bitmaps stay compressed until the cue is known to be on the page. */
    parts: Array<{ placement: CompositionObject; object: PgsObjectBuffer; chunkCount: number }>;
  }

  const events: DisplayEvent[] = [];

  const flushPending = () => {
    if (!pending) return;
    const comp = pending;
    pending = null;
    const palette = palettes.get(comp.paletteId);
    const parts: DisplayEvent["parts"] = [];
    if (palette) {
      for (const placement of comp.objects) {
        const object = objects.get(placement.objectId);
        if (!object || object.width * object.height > MAX_OBJECT_PIXELS) continue;
        // Later segments may append to this object; keep only what it has now.
        parts.push({ placement, object, chunkCount: object.chunks.length });
      }
    }
    events.push({
      timeSec: comp.timeSec,
      cw: comp.canvasWidth,
      ch: comp.canvasHeight,
      // Snapshot palette so subsequent PDS updates don't mutate earlier events.
      ...(palette && parts.length ? { palette: new Uint8Array(palette) } : {}),
      parts,
    });
  };

  for (const block of sorted) {
    if (events.length >= MAX_DISPLAY_SETS) break;
    const buf = block.payload;
    let pos = 0;
    while (pos + 3 <= buf.length && events.length < MAX_DISPLAY_SETS) {
      // Tolerate optional standalone `.sup` 10-byte `PG`+PTS+DTS prefix if ever present.
      if (buf[pos] === 0x50 && buf[pos + 1] === 0x47 && pos + 13 <= buf.length) {
        pos += 10;
      }
      const type = buf[pos];
      const size = buf.readUInt16BE(pos + 1);
      pos += 3;
      if (pos + size > buf.length) break;
      const seg = buf.subarray(pos, pos + size);
      pos += size;

      if (type === SEG_PCS) {
        if (pending) flushPending();
        if (seg.length < 11) continue;
        const canvasWidth = seg.readUInt16BE(0);
        const canvasHeight = seg.readUInt16BE(2);
        if (canvasWidth <= 0 || canvasHeight <= 0 || canvasWidth > MAX_CANVAS_DIM || canvasHeight > MAX_CANVAS_DIM) continue;
        lastCanvasHeight = canvasHeight;
        const compState = seg[7];
        const paletteId = seg[9];
        const objectCount = seg[10];
        if (compState === 0x80) {
          // Epoch Start resets palettes and objects.
          palettes.clear();
          objects.clear();
        }
        const compObjects: CompositionObject[] = [];
        let o = 11;
        for (let k = 0; k < Math.min(objectCount, MAX_COMPOSITION_OBJECTS) && o + 8 <= seg.length; k += 1) {
          const objectId = seg.readUInt16BE(o);
          const cropped = (seg[o + 3] & 0x40) !== 0;
          const x = seg.readUInt16BE(o + 4);
          const y = seg.readUInt16BE(o + 6);
          o += 8;
          let cropX = 0;
          let cropY = 0;
          let cropW = 0;
          let cropH = 0;
          if (cropped) {
            if (o + 8 > seg.length) break;
            cropX = seg.readUInt16BE(o);
            cropY = seg.readUInt16BE(o + 2);
            cropW = seg.readUInt16BE(o + 4);
            cropH = seg.readUInt16BE(o + 6);
            o += 8;
          }
          compObjects.push({ objectId, x, y, cropped, cropX, cropY, cropW, cropH });
        }
        pending = { timeSec: block.timeSec, canvasWidth, canvasHeight, paletteId, objects: compObjects };
      } else if (type === SEG_PDS) {
        if (seg.length < 2) continue;
        const paletteId = seg[0];
        const palette = palettes.get(paletteId) ?? createEmptyPalette();
        const hd = (pending?.canvasHeight ?? lastCanvasHeight) >= 720;
        for (let o = 2; o + 5 <= seg.length; o += 5) {
          const entryId = seg[o];
          const [r, g, b, a] = ycrcbToRgba(seg[o + 1], seg[o + 2], seg[o + 3], seg[o + 4], hd);
          const dst = entryId * 4;
          palette[dst] = r;
          palette[dst + 1] = g;
          palette[dst + 2] = b;
          palette[dst + 3] = a;
        }
        palettes.set(paletteId, palette);
      } else if (type === SEG_ODS) {
        if (seg.length < 4) continue;
        const objectId = seg.readUInt16BE(0);
        const seqFlag = seg[3];
        const isFirst = (seqFlag & 0x80) !== 0;
        if (isFirst) {
          if (seg.length < 11) continue;
          const width = seg.readUInt16BE(7);
          const height = seg.readUInt16BE(9);
          if (width <= 0 || height <= 0 || width > MAX_CANVAS_DIM || height > MAX_CANVAS_DIM) continue;
          const data = Buffer.from(seg.subarray(11));
          objects.set(objectId, { width, height, chunks: [data], totalBytes: data.length });
        } else {
          const existing = objects.get(objectId);
          if (!existing) continue;
          if (seg.length === 4) continue;
          const data = Buffer.from(seg.subarray(4));
          if (existing.totalBytes + data.length > MAX_OBJECT_RLE_BYTES) continue;
          existing.chunks.push(data);
          existing.totalBytes += data.length;
        }
      } else if (type === SEG_WDS) {
        // Window geometry is not needed; PCS already gives each object's exact (x, y).
      } else if (type === SEG_END) {
        flushPending();
      }
    }
  }
  if (pending) flushPending();

  const cues: PgsSubtitleCue[] = [];
  let totalBytes = 0;
  let decodeUnits = 0;

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev.palette) continue; // Clear-screen event only ends the previous cue.
    const start = ev.timeSec;
    const nextTime = i + 1 < events.length ? events[i + 1].timeSec : undefined;
    const rawEnd = nextTime !== undefined && nextTime > start
      ? Math.min(nextTime, start + MAX_CUE_DURATION_SEC)
      : start + DEFAULT_CUE_DURATION_SEC;
    if (rawEnd <= start) continue;
    if (window && (rawEnd <= window.start || start >= window.end)) continue;

    const items: PgsOverlayImage[] = [];
    for (const { placement, object, chunkCount } of ev.parts) {
      const chunks = object.chunks.slice(0, chunkCount);
      decodeUnits += object.width * object.height + chunks.reduce((n, c) => n + c.length, 0);
      if (decodeUnits > MAX_PAGE_DECODE_UNITS) break;
      const pixels = decodePgsRle(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks), object.width, object.height);
      const image = placement.cropped
        ? cropIndexed(pixels, object.width, object.height, placement.cropX, placement.cropY, placement.cropW, placement.cropH)
        : { pixels, w: object.width, h: object.height };
      if (!image) continue;
      const png = encodeIndexedPng(image.pixels, image.w, image.h, ev.palette);
      if (!png) continue;
      const src = `data:image/png;base64,${png.toString("base64")}`;
      totalBytes += src.length;
      if (totalBytes > MAX_PAGE_DATA_BYTES) break;
      items.push({ x: placement.x, y: placement.y, w: image.w, h: image.h, src });
    }
    if (items.length) cues.push({
      start: Math.round(start * 1000) / 1000,
      end: Math.round(rawEnd * 1000) / 1000,
      cw: ev.cw,
      ch: ev.ch,
      items,
    });
    if (cues.length >= MAX_CUES_PER_PAGE || totalBytes > MAX_PAGE_DATA_BYTES || decodeUnits > MAX_PAGE_DECODE_UNITS) break;
  }

  return { cues };
}
