/**
 * Playback information rows (WebSharePlaybackInfo + selected tracks), shared shape with the
 * desktop app's Playback information menu. Pure data; player.js renders it with textContent.
 */

const MODE_LABELS = { original: "Original", compatible: "Compatible", transcoded: "Transcoded" };

export function channelLabel(channels) {
  const n = Number(channels);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n === 1) return "Mono";
  if (n === 2) return "Stereo";
  if (n === 6) return "5.1";
  if (n === 8) return "7.1";
  return `${n} channels`;
}

export function formatBitrate(kbps) {
  const n = Number(kbps);
  if (!Number.isFinite(n) || n <= 0) return "";
  return n >= 1000 ? `${(n / 1000).toFixed(1)} Mbps` : `${Math.round(n)} kbps`;
}

/** @returns {Array<[string, string]>} label/value pairs; unknown values are omitted, display is "Unknown". */
export function buildPlaybackInfoRows({ playback, delivery, audioTrack, subtitleTrack, movie }) {
  const rows = [];
  if (!playback) {
    rows.push(["Mode", delivery === "hls" ? "HLS stream" : "Original"]);
    rows.push(["Display output", "Unknown"]);
    return rows;
  }
  rows.push(["Mode", MODE_LABELS[playback.mode] || String(playback.mode || "Original")]);
  if (playback.reason) rows.push(["Reason", playback.reason]);
  if (playback.container) rows.push(["Container", playback.container]);

  const delivered = playback.deliveredVideoCodec;
  if (playback.videoCodec) {
    rows.push(["Source video", playback.videoCodec]);
  }
  if (delivered && delivered !== playback.videoCodec) rows.push(["Delivered video", delivered]);

  const width = Number(playback.width) || 0;
  const height = Number(playback.height) || 0;
  if (width > 0 && height > 0) rows.push(["Resolution", `${width} × ${height}`]);
  rows.push(["HDR", playback.hdr || "SDR"]);
  const bitrate = formatBitrate(playback.bitrateKbps);
  // File average from ffprobe; the live "Current bitrate" row is appended by player.js.
  if (bitrate) rows.push(["Source bitrate", bitrate]);

  if (audioTrack) {
    const bits = [audioTrack.codec];
    const ch = channelLabel(audioTrack.channels);
    if (ch) bits.push(ch);
    let audio = bits.filter(Boolean).join(" · ");
    if (audioTrack.delivered && audioTrack.delivered !== "copy" && audioTrack.delivered !== audioTrack.codec) {
      audio += ` → ${String(audioTrack.delivered).toUpperCase()}`;
    }
    if (audio) rows.push(["Audio", audio]);
    if (ch) rows.push(["Audio channels", ch]);
  }
  rows.push(["Subtitles", subtitleTrack ? subtitleTrack.label : "Off"]);
  if (movie && movie.badges && movie.badges.length) rows.push(["Tags", movie.badges.join(" · ")]);
  rows.push(["Display output", "Unknown"]);
  return rows;
}
