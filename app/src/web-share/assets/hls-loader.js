/**
 * Lazy loader for the vendored hls.js build (/assets/vendor/hls.min.js, copied by
 * scripts/copy-renderer.mjs). Served locally only. Only loaded when HLS delivery needs MSE.
 * Also holds the small codec helpers used to turn MSE rejections into readable errors.
 */

const HLS_SRC = "/assets/vendor/hls.min.js";
let loading = null;

/** The page's CSP requires Trusted Types; this policy allows the vendored script and nothing else. */
function hlsScriptUrl() {
  if (!window.trustedTypes) return HLS_SRC;
  return window.trustedTypes.createPolicy("lumex-hls", {
    createScriptURL: (url) => {
      if (url !== HLS_SRC) throw new TypeError("Blocked script URL");
      return url;
    },
  }).createScriptURL(HLS_SRC);
}
let scriptUrl = null;

export function isNativeHlsPreferred(video) {
  const ua = navigator.userAgent || "";
  // A Home Screen web app on iOS drops "Safari" from its user agent; navigator.standalone exists only on iOS.
  const isSafari = (/safari/i.test(ua) || navigator.standalone === true || window.parent?.navigator?.standalone === true) &&
    !/chrome|chromium|crios|fxios|edg|android|opr\//i.test(ua);
  return isSafari && Boolean(video.canPlayType("application/vnd.apple.mpegurl"));
}

export function canPlayHlsNatively(video) {
  return Boolean(video.canPlayType("application/vnd.apple.mpegurl"));
}

export function loadHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = scriptUrl ??= hlsScriptUrl();
    script.async = true;
    script.addEventListener("load", () => {
      if (window.Hls) resolve(window.Hls);
      else reject(new Error("hls.js did not initialise"));
    });
    script.addEventListener("error", () => reject(new Error("Could not load the HLS player library")));
    document.head.appendChild(script);
  }).catch((err) => {
    loading = null;
    throw err;
  });
  return loading;
}

const VIDEO_CODEC_NAMES = [
  [/^(hvc1|hev1)/i, "HEVC"],
  [/^(dvh1|dvhe)/i, "Dolby Vision"],
  [/^av01/i, "AV1"],
  [/^vp0?9/i, "VP9"],
  [/^avc[1-4]/i, "H.264"],
];
const AUDIO_CODEC_NAMES = [
  [/^ec-3/i, "E-AC-3"],
  [/^ac-3/i, "AC-3"],
  [/^ac-4/i, "AC-4"],
  [/^mp4a\.40\.(2|5|29)/i, "AAC"],
  [/^mp4a\.6b|^mp3/i, "MP3"],
  [/^opus/i, "Opus"],
  [/^flac/i, "FLAC"],
];

export function describeCodec(codec) {
  const c = String(codec || "").trim();
  for (const [re, name] of VIDEO_CODEC_NAMES) if (re.test(c)) return { kind: "video", name };
  for (const [re, name] of AUDIO_CODEC_NAMES) if (re.test(c)) return { kind: "audio", name };
  return { kind: "unknown", name: c };
}

/** Names of codecs in a master-playlist CODECS string that this browser's MSE rejects. */
export function findUnsupportedCodecs(codecsAttr) {
  const unsupported = [];
  const MS = window.MediaSource || window.ManagedMediaSource;
  if (!MS || typeof MS.isTypeSupported !== "function") return unsupported;
  for (const codec of String(codecsAttr || "").split(",")) {
    const trimmed = codec.trim();
    if (!trimmed) continue;
    const info = describeCodec(trimmed);
    const mime = info.kind === "audio" ? "audio/mp4" : "video/mp4";
    let ok = true;
    try {
      ok = MS.isTypeSupported(`${mime}; codecs="${trimmed}"`);
    } catch {
      ok = true;
    }
    if (!ok) unsupported.push(info.name || trimmed);
  }
  return unsupported;
}

export function codecErrorMessage(codecsAttr) {
  const names = findUnsupportedCodecs(codecsAttr);
  if (names.length === 0) return "This browser can't decode this video's codecs.";
  return `This browser can't decode ${names.join(" / ")}.`;
}
