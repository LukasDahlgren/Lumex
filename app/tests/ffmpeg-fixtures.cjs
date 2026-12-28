const path = require("node:path");
const zlib = require("node:zlib");

const DEV_VIDEO_FIXTURE = path.resolve(__dirname, "../fixtures/development-60s.mp4");

// Single 16x16 black VP8 keyframe so tests do not require libvpx/ivf in minimal FFmpeg.
const VP8_BLACK_16X16_FRAME = Buffer.from(
  "1002009d012a100010000047088585888584880202000c0d6000feffab5080",
  "hex",
);

// 1-second 128x72 H.264 + mov_text MP4 with trailing moov atom so tests do not require mov_text encoder/lavfi.
const TRAILING_MOOV_SUB_MP4 = Buffer.from(
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAyVtZGF0AAACrQYF//+p3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMyAwNDgwY2IwIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTIgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTQgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2thaGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTIzLjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuNDAgYXE9MToxLjAwAIAAAAAsZYiEABL//vet34FNwys1a7pXOLTLq5Q0Ph5D6WIhMZ8tv89BXtGgACOAm4EAAAALQZojbEEP/qpVASkAAAAJQZ5BeII/ACPhAA9BIHRlc3Qgc3VidGl0bGUAAAAJAZ5iakEPAEHAAAAAAAVnbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAA9CQAAPQkAAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAp10cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAPQkAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAIAAAABIAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAD0JAAAAgAAABAAAAAAIVbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABwG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAYBzdGJsAAAAwHN0c2QAAAAAAAAAAQAAALBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAIAASABIAAAASAAAAAAAAAABFUxhdmM2My4yNC4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANmF2Y0MBZAAK/+EAGWdkAAqs2UIL+XARAAADAAEAAAMACA8SJZYBAAZo6+PLIsD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAGFAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAQAABAAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAoY3R0cwAAAAAAAAADAAAAAQAAIAAAAAABAABAAAAAAAIAABAAAAAAKHN0c2MAAAAAAAAAAgAAAAEAAAADAAAAAQAAAAIAAAABAAAAAQAAACRzdHN6AAAAAAAAAAAAAAAEAAAC4QAAAA8AAAANAAAADQAAABhzdGNvAAAAAAAAAAIAAAAwAAADPgAAAfR0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAPQkAAAAAAAAAAAAAAAAMAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAD0JAAAAAAAABAAAAAAFsbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAPQkBVxAAAAAAAMGhkbHIAAAAAAAAAAHNidGwAAAAAAAAAAAAAAABTdWJ0aXRsZUhhbmRsZXIAAAABFG1pbmYAAAAMbm1oZAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAADcc3RibAAAAGRzdHNkAAAAAAAAAAEAAABUdHgzZwAAAAAAAAABAAAAAAH/AAAA/wAAAAAAAAAAAAAAAAABABD/////AAAAEmZ0YWIAAQABBUFyaWFsAAAAFGJ0cnQAAAAAAAAAmAAAAJgAAAAgc3R0cwAAAAAAAAACAAAAAQAPQkAAAAABAAAAAAAAABxzdHNjAAAAAAAAAAEAAAABAAAAAQAAAAEAAAAcc3RzegAAAAAAAAAAAAAAAgAAABEAAAACAAAAGHN0Y28AAAAAAAAAAgAAAy0AAANLAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2My4xNi4xMDA=",
  "base64",
);

function ebmlVint(n) {
  for (let width = 1; width <= 6; width++) {
    if (n >= 2 ** (7 * width) - 1) continue;
    let value = BigInt(n) | (1n << BigInt(7 * width));
    const bytes = Buffer.alloc(width);
    for (let i = width - 1; i >= 0; i--) {
      bytes[i] = Number(value & 255n);
      value >>= 8n;
    }
    return bytes;
  }
  throw new Error("EBML element too large");
}

function ebmlEl(idHex, value) {
  return Buffer.concat([Buffer.from(idHex, "hex"), ebmlVint(value.length), value]);
}

function ebmlUint(idHex, value) {
  if (value === 0) return ebmlEl(idHex, Buffer.from([0]));
  const hex = value.toString(16);
  return ebmlEl(idHex, Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex"));
}

function ebmlText(idHex, text) {
  return ebmlEl(idHex, Buffer.from(text, "utf8"));
}

function ebmlMaster(idHex, ...children) {
  return ebmlEl(idHex, Buffer.concat(children));
}

const ASS_HEADER = [
  "[Script Info]",
  "ScriptType: v4.00+",
  "PlayResX: 384",
  "PlayResY: 288",
  "",
  "[V4+ Styles]",
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
  "Style: Default,Arial,16,&Hffffff,&Hffffff,&H0,&H0,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1",
  "",
  "[Events]",
  "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
].join("\r\n");

/**
 * Build a minimal valid Matroska container with subtitle tracks (S_TEXT/UTF8, S_TEXT/ASS, S_TEXT/WEBVTT)
 * and pictures (S_HDMV/PGS, whose cues carry `data`), so tests can mux subtitle fixtures with our minimal FFmpeg without srt/webvtt demuxers or ass encoder.
 */
function buildSubtitleMkv(tracks) {
  const header = ebmlMaster(
    "1a45dfa3",
    ebmlUint("4286", 1),
    ebmlUint("42f7", 1),
    ebmlUint("42f2", 4),
    ebmlUint("42f3", 8),
    ebmlText("4282", "matroska"),
    ebmlUint("4287", 4),
    ebmlUint("4285", 2),
  );
  const info = ebmlMaster(
    "1549a966",
    ebmlUint("2ad7b1", 1_000_000),
    ebmlText("4d80", "lumex-test"),
    ebmlText("5741", "lumex-test"),
  );
  const trackEntries = tracks.map((track, index) => {
    const num = index + 1;
    const children = [
      ebmlUint("d7", num),
      ebmlUint("73c5", num),
      ebmlUint("83", 17), // Subtitle track type
      ebmlText("86", track.codecId),
    ];
    if (track.language) children.push(ebmlText("22b59c", track.language));
    // zlib content compression, which mkvmerge applies to PGS by default.
    if (track.compressed) children.push(ebmlMaster("6d80", ebmlMaster("6240", ebmlMaster("5034", ebmlUint("4254", 0)))));
    if (track.title) children.push(ebmlText("536e", track.title));
    if (track.codecId === "S_TEXT/ASS") {
      children.push(ebmlEl("63a2", Buffer.from(ASS_HEADER, "utf8")));
    }
    return ebmlMaster("ae", ...children);
  });
  const clusters = [];
  const allCues = [];
  tracks.forEach((track, index) => {
    for (const cue of track.cues) {
      allCues.push({ trackNum: index + 1, codecId: track.codecId, compressed: track.compressed, ...cue });
    }
  });
  allCues.sort((a, b) => a.startMs - b.startMs);
  for (const cue of allCues) {
    const payload = cue.data ? (cue.compressed ? zlib.deflateSync(cue.data) : cue.data) : cue.codecId === "S_TEXT/ASS"
      ? Buffer.from(`0,0,Default,,0,0,0,,${cue.text}`, "utf8")
      : cue.codecId === "D_WEBVTT/SUBTITLES"
        ? Buffer.from(`\n\n${cue.text}`, "utf8")
        : Buffer.from(cue.text, "utf8");
    const blockHeader = Buffer.from([0x80 | cue.trackNum, 0, 0, 0]);
    const blockGroup = ebmlMaster(
      "a0",
      ebmlEl("a1", Buffer.concat([blockHeader, payload])),
      ...(cue.durationMs ? [ebmlUint("9b", cue.durationMs)] : []),
    );
    clusters.push(ebmlMaster("1f43b675", ebmlUint("e7", cue.startMs), blockGroup));
  }
  return Buffer.concat([
    header,
    ebmlMaster("18538067", info, ebmlMaster("1654ae6b", ...trackEntries), ...clusters),
  ]);
}

/**
 * Minimal Matroska with one A_PCM/INT/LIT (pcm_s16le) track: a 440 Hz tone on every channel. The
 * bundled FFmpeg has no PCM encoder, so tests that need audio Lumex must re-encode (not pass through)
 * mux this next to their video with `-c copy`. Small `blockMs` values give dense audio packets, as in
 * TrueHD remuxes, which sit in front of the first video packet.
 */
function buildPcmMkv({ seconds, channels = 6, sampleRate = 48000, blockMs = 100 }) {
  const header = ebmlMaster("1a45dfa3", ebmlUint("4286", 1), ebmlUint("42f7", 1), ebmlUint("42f2", 4),
    ebmlUint("42f3", 8), ebmlText("4282", "matroska"), ebmlUint("4287", 4), ebmlUint("4285", 2));
  const float = (idHex, value) => { const b = Buffer.alloc(8); b.writeDoubleBE(value); return ebmlEl(idHex, b); };
  const info = ebmlMaster("1549a966", ebmlUint("2ad7b1", 1_000_000), float("4489", seconds * 1000),
    ebmlText("4d80", "lumex-test"), ebmlText("5741", "lumex-test"));
  const track = ebmlMaster("ae", ebmlUint("d7", 1), ebmlUint("73c5", 1), ebmlUint("83", 2), ebmlText("86", "A_PCM/INT/LIT"),
    ebmlMaster("e1", float("b5", sampleRate), ebmlUint("9f", channels), ebmlUint("6264", 16)));
  const clusters = [];
  const samples = sampleRate * blockMs / 1000;
  for (let ms = 0, n = 0; ms < seconds * 1000; ms += blockMs) {
    const pcm = Buffer.alloc(samples * channels * 2);
    for (let i = 0; i < samples; i++, n++) {
      const v = Math.round(Math.sin((2 * Math.PI * 440 * n) / sampleRate) * 8000);
      for (let c = 0; c < channels; c++) pcm.writeInt16LE(v, (i * channels + c) * 2);
    }
    // SimpleBlock: track 1, relative timestamp 0, keyframe flag.
    clusters.push(ebmlMaster("1f43b675", ebmlUint("e7", ms), ebmlEl("a3", Buffer.concat([Buffer.from([0x81, 0, 0, 0x80]), pcm]))));
  }
  return Buffer.concat([header, ebmlMaster("18538067", info, ebmlMaster("1654ae6b", track), ...clusters)]);
}

/** The display sets of a `.sup` file, as a Matroska muxer stores them. */
function supCues(sup) {
  const cues = [];
  let parts = [];
  for (let at = 0; at + 13 <= sup.length;) {
    const end = at + 13 + sup.readUInt16BE(at + 11);
    parts.push(sup.subarray(at + 10, end));
    if (sup[at + 10] === 0x80) { cues.push({ startMs: sup.readUInt32BE(at + 2) / 90, data: Buffer.concat(parts) }); parts = []; }
    at = end;
  }
  return cues;
}

/** x265 options for a 10-bit HDR10 fixture with ST 2086 mastering display and content light level SEI. */
const HDR10_X265_PARAMS = "hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:" +
  "master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400";

module.exports = {
  DEV_VIDEO_FIXTURE,
  HDR10_X265_PARAMS,
  buildPcmMkv,
  VP8_BLACK_16X16_FRAME,
  TRAILING_MOOV_SUB_MP4,
  buildSubtitleMkv,
  supCues,
};
