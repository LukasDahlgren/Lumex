// A tiny Matroska writer for subtitle tests: video track 1, subtitle tracks, one cluster per second.
const path = require("node:path");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../../dist");
const { ebmlElement, encodeSize } = require(path.join(dist, "main/matroska-index.js"));


const uintBytes = (value, width) => {
  const out = Buffer.alloc(width ?? Math.max(1, Math.ceil(Math.log2(value + 1) / 8)));
  for (let i = out.length - 1, v = value; i >= 0; i -= 1, v = Math.floor(v / 256)) out[i] = v % 256;
  return out;
};
const el = (id, ...parts) => ebmlElement(id, Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p))));
const u = (id, value, width) => ebmlElement(id, uintBytes(value, width));
const block = (track, relTime, flags, payload) => {
  const header = Buffer.alloc(3);
  header.writeInt16BE(relTime, 0);
  header[2] = flags;
  return Buffer.concat([encodeSize(track), header, payload]);
};

/**
 * Video track 1 and subtitle tracks; one cluster per second. `lines`: { track, time (ms), duration, payload }.
 * Writes Cues (with relative positions) at the end and a SeekHead pointing at them, like FFmpeg.
 */
function buildMkv({ tracks, lines, cueSubtitles = true, clusterSizeWidth = 0 }) {
  const ebml = el(0x1a45dfa3, el(0x4282, "matroska"));
  const info = el(0x1549a966, u(0x2ad7b1, 1_000_000));
  const trackEntries = [el(0xae, u(0xd7, 1), u(0x83, 1), el(0x86, "V_MPEG4/ISO/AVC"))];
  for (const t of tracks) {
    trackEntries.push(el(0xae, u(0xd7, t.number), u(0x83, 0x11), el(0x86, t.codec),
      ...(t.language ? [el(0x22b59c, t.language)] : []),
      u(0x88, t.default ? 1 : 0),
      ...(t.forced ? [u(0x55aa, 1)] : []),
      ...(t.compression ? [el(0x6d80, el(0x6240, el(0x5034, u(0x4254, t.compression.algo), ...(t.compression.settings ? [el(0x4255, t.compression.settings)] : []))))] : [])));
  }
  const tracksEl = el(0x1654ae6b, ...trackEntries);
  // SeekHead with a fixed-width position so its size does not depend on where the Cues land.
  const seekHeadFor = (pos) => el(0x114d9b74, el(0x4dbb, el(0x53ab, uintBytes(0x1c53bb6b, 4)), u(0x53ac, pos, 8)));
  const headerLen = seekHeadFor(0).length + info.length + tracksEl.length;
  const clusters = [];
  const cuePoints = [];
  let offset = headerLen;
  const seconds = Math.max(...lines.map((l) => Math.floor(l.time / 1000))) + 1;
  for (let s = 0; s < seconds; s += 1) {
    const parts = [u(0xe7, s * 1000), ebmlElement(0xa3, block(1, 0, 0x80, Buffer.alloc(20, 7)))];
    cuePoints.push({ time: s * 1000, track: 1, cluster: offset, rel: undefined });
    const relOf = () => parts.reduce((n, p) => n + p.length, 0);
    for (const line of lines.filter((l) => Math.floor(l.time / 1000) === s)) {
      const rel = relOf();
      parts.push(el(0xa0, ebmlElement(0xa1, block(line.track, line.time - s * 1000, 0, line.payload)), ...(line.duration ? [u(0x9b, line.duration)] : [])));
      if (cueSubtitles) cuePoints.push({ time: line.time, track: line.track, cluster: offset, rel, duration: line.duration });
    }
    const body = Buffer.concat(parts);
    const cluster = clusterSizeWidth ? Buffer.concat([uintBytes(0x1f43b675, 4), encodeSize(body.length, clusterSizeWidth), body]) : ebmlElement(0x1f43b675, body);
    clusters.push(cluster);
    offset += cluster.length;
  }
  const cues = el(0x1c53bb6b, ...cuePoints.map((c) => el(0xbb, u(0xb3, c.time), el(0xb7, u(0xf7, c.track), u(0xf1, c.cluster),
    ...(c.rel !== undefined ? [u(0xf0, c.rel)] : []), ...(c.duration ? [u(0xb2, c.duration)] : [])))));
  const segmentBody = Buffer.concat([seekHeadFor(offset), info, tracksEl, ...clusters, cues]);
  return Buffer.concat([ebml, ebmlElement(0x18538067, segmentBody)]);
}

module.exports = { buildMkv };

/**
 * A PGS (.sup) stream: a white box in the lower part of a `width`x`height` canvas, shown at each
 * [start, end) second pair.
 */
function buildSup(width, height, shows) {
  const seg = (pts, type, data) => {
    const head = Buffer.alloc(13);
    head.write("PG", 0, "ascii");
    head.writeUInt32BE(Math.round(pts * 90000), 2);
    head.writeUInt32BE(0, 6);
    head[10] = type;
    head.writeUInt16BE(data.length, 11);
    return Buffer.concat([head, data]);
  };
  const u16 = (...values) => Buffer.concat(values.map((v) => { const b = Buffer.alloc(2); b.writeUInt16BE(v); return b; }));
  const x = width >> 2, y = (height * 3) >> 2, w = width >> 1, h = Math.max(2, Math.floor(height / 10));
  const parts = [];
  shows.forEach(([start, end], i) => {
    parts.push(seg(start, 0x16, Buffer.concat([u16(width, height), Buffer.from([0x10]), u16(i * 2), Buffer.from([0x80, 0, 0, 1]), u16(0), Buffer.from([0, 0]), u16(x, y)])));
    parts.push(seg(start, 0x17, Buffer.concat([Buffer.from([1, 0]), u16(x, y, w, h)])));
    parts.push(seg(start, 0x14, Buffer.from([0, 0, 1, 235, 128, 128, 255])));
    const rows = [];
    for (let r = 0; r < h; r += 1) rows.push(Buffer.from([0, 0xc0 | (w >> 8), w & 0xff, 1, 0, 0]));
    const rle = Buffer.concat(rows);
    const len = Buffer.alloc(3);
    len.writeUIntBE(rle.length + 4, 0, 3);
    parts.push(seg(start, 0x15, Buffer.concat([u16(0), Buffer.from([0, 0xc0]), len, u16(w, h), rle])));
    parts.push(seg(start, 0x80, Buffer.alloc(0)));
    parts.push(seg(end, 0x16, Buffer.concat([u16(width, height), Buffer.from([0x10]), u16(i * 2 + 1), Buffer.from([0, 0, 0, 0])])));
    parts.push(seg(end, 0x17, Buffer.concat([Buffer.from([1, 0]), u16(0, 0, 10, 10)])));
    parts.push(seg(end, 0x80, Buffer.alloc(0)));
  });
  return Buffer.concat(parts);
}

module.exports.buildSup = buildSup;
