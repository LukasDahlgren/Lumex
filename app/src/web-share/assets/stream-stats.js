/**
 * Stream health for the web player: what the app's mpv stats show on Windows, measured in the browser.
 *
 * - Per fragment (hls.js only): host wait (request to first byte), transfer rate (first to last byte),
 *   delivery speed (segment duration / total load time; below 1× the buffer drains) and MSE append time.
 * - Every second: buffer ahead, dropped/decoded frames, ready state.
 * - Events: rebuffering stalls (with buffer ahead when they started), seeks, hls.js stall errors.
 *
 * hls.js's bandwidthEstimate divides bytes by request-to-last-byte time. Segments are produced on
 * demand, so it measures the host's production speed as much as the network.
 *
 * Kept in memory only. "Copy stream log" in the info panel copies it as JSONL with ISO timestamps,
 * which line up with the host's diagnostics/web-share-profile.log (`--profile-web-share`).
 */

import { getAppendSliceStats } from "./append-slicer.js";

const MAX_RECORDS = 6000;
const SAMPLE_MS = 1000;
const GRAPH_WINDOW_SEC = 120;

function median(values) {
  const list = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = list.length >> 1;
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : undefined);
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined);

export function bufferAheadOf(video) {
  const t = video.currentTime;
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i += 1) {
    if (t >= ranges.start(i) - 0.25 && t <= ranges.end(i)) return Math.max(0, ranges.end(i) - t);
  }
  return 0;
}

/** Seconds buffered behind the playhead in the range that contains it. */
export function bufferBehindOf(video) {
  const t = video.currentTime;
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i += 1) {
    if (t >= ranges.start(i) - 0.25 && t <= ranges.end(i)) return Math.max(0, t - ranges.start(i));
  }
  return 0;
}

/** Every buffered range as [start, end] pairs, for diagnosing gaps and quota errors. */
export function bufferedRangesOf(video) {
  const out = [];
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i += 1) out.push([r1(ranges.start(i)), r1(ranges.end(i))]);
  return out;
}

function browserInfo() {
  const nav = typeof navigator !== "undefined" ? navigator : null;
  const managed = typeof self !== "undefined" && typeof self.ManagedMediaSource === "function";
  return {
    ua: nav ? String(nav.userAgent || "") : undefined,
    // hls.js prefers ManagedMediaSource (Safari 17+) when it exists; its quota and eviction differ from MediaSource.
    mse: managed ? "managed" : (typeof self !== "undefined" && typeof self.MediaSource === "function" ? "mse" : "none"),
    deviceMemory: nav && Number.isFinite(nav.deviceMemory) ? nav.deviceMemory : undefined,
  };
}

function sliceFields() {
  const s = getAppendSliceStats();
  return s.sliced > 0 ? { sliced: s.sliced, sliceErr: s.continuationErrors || undefined } : {};
}

export function createStreamStats(video) {
  let records = [];
  let frags = [];
  let samples = [];
  let stalls = [];
  let stallStart = null;
  let lastQuality = null;
  let timer = null;
  let hlsRef = null;
  let detachHls = null;
  let prefetchRef = null;
  let detailRef = null;
  let playedOnce = false;
  let seeking = false;
  let meta = {};

  function push(rec) {
    const full = { t: new Date().toISOString(), at: performance.now(), ...rec };
    records.push(full);
    if (records.length > MAX_RECORDS) records = records.slice(-Math.floor(MAX_RECORDS * 0.9));
    return full;
  }

  function quality() {
    if (typeof video.getVideoPlaybackQuality !== "function") return null;
    const q = video.getVideoPlaybackQuality();
    return { dropped: q.droppedVideoFrames || 0, total: q.totalVideoFrames || 0 };
  }

  function sample() {
    if (!meta.active) return;
    const q = quality();
    const prev = lastQuality;
    lastQuality = q;
    const estimate = hlsRef && hlsRef.bandwidthEstimate;
    const pf = prefetchRef && typeof prefetchRef.getDiagnostics === "function" ? prefetchRef.getDiagnostics() : null;
    const detail = detailRef?.getDiagnostics();
    const rec = push({
      ev: "sample",
      pos: r1(video.currentTime),
      buf: r1(bufferAheadOf(video)),
      back: r1(bufferBehindOf(video)),
      ranges: video.buffered.length,
      paused: video.paused,
      rs: video.readyState,
      dropped: q && prev ? Math.max(0, q.dropped - prev.dropped) : undefined,
      frames: q && prev ? Math.max(0, q.total - prev.total) : undefined,
      estMbps: Number.isFinite(estimate) && estimate > 0 ? r1(estimate / 1e6) : undefined,
      level: hlsRef ? hlsRef.currentLevel : undefined,
      pfMib: pf && pf.enabled ? r1(pf.cachedBytes / 1048576) : undefined,
      pfSegs: pf && pf.enabled ? pf.cachedSegments : undefined,
      pfHits: pf && pf.enabled ? pf.hits : undefined,
      detailHits: detail ? detail.mediaHits : undefined,
      detailInitHits: detail ? detail.initHits : undefined,
      detailJoined: detail ? detail.coalesced : undefined,
      pfCoal: pf && pf.enabled ? pf.coalesced : undefined,
      pfMiss: pf && pf.enabled ? pf.misses : undefined,
      pfErr: pf && pf.enabled && pf.errors > 0 ? pf.errors : undefined,
      ...sliceFields(),
    });
    samples.push(rec);
    const cutoff = rec.at - GRAPH_WINDOW_SEC * 1000;
    while (samples.length && samples[0].at < cutoff) samples.shift();
  }

  function endStall(reason) {
    if (!stallStart) return;
    const ms = performance.now() - stallStart.at;
    const rec = push({ ev: "stall-end", ms: Math.round(ms), reason, pos: r1(video.currentTime) });
    stalls.push({ at: stallStart.at, end: rec.at, ms });
    stallStart = null;
  }

  const onWaiting = () => {
    if (!meta.active) return;
    if (seeking || !playedOnce) {
      push({ ev: "wait", kind: seeking ? "seek" : "start", pos: r1(video.currentTime), buf: r1(bufferAheadOf(video)) });
      return;
    }
    if (stallStart) return;
    stallStart = push({ ev: "stall", pos: r1(video.currentTime), buf: r1(bufferAheadOf(video)) });
  };
  /** Time since the Play tap on the home page (Date.now() clock), on the first start after a tap only. */
  const sinceTap = () => (Number.isFinite(meta.tapAt) ? { sinceTapMs: Math.max(0, Date.now() - meta.tapAt) } : {});
  function startupEvent(ev) {
    if (meta.active && !playedOnce) {
      push({ ev, pos: r1(video.currentTime), buf: r1(bufferAheadOf(video)), rs: video.readyState, ...sinceTap() });
    }
  }
  /** A seek stopped waiting for extra buffer: "ready" or "timeout". */
  function seekHoldEvent(reason) {
    if (meta.active) push({ ev: "seek-hold-end", reason, pos: r1(video.currentTime), buf: r1(bufferAheadOf(video)) });
  }
  const onPlaying = () => {
    startupEvent("playing");
    playedOnce = true;
    endStall("playing");
  };
  const onSeeking = () => {
    seeking = true;
    endStall("seek");
    push({ ev: "seek", to: r1(video.currentTime) });
  };
  const onSeeked = () => {
    seeking = false;
  };
  const onTimeUpdate = () => {
    if (stallStart && !video.paused && video.readyState >= 3) endStall("progress");
  };
  const onPause = () => endStall("pause");

  video.addEventListener("waiting", onWaiting);
  video.addEventListener("playing", onPlaying);
  video.addEventListener("seeking", onSeeking);
  video.addEventListener("seeked", onSeeked);
  video.addEventListener("timeupdate", onTimeUpdate);
  video.addEventListener("pause", onPause);

  function start(info = {}) {
    stop();
    frags = [];
    samples = [];
    stalls = [];
    stallStart = null;
    playedOnce = false;
    seeking = false;
    lastQuality = quality();
    const { tapAt, ...rest } = info;
    meta = { active: true, tapAt: Number.isFinite(tapAt) && tapAt > 0 ? tapAt : null };
    push({ ev: "start", ...rest, ...sinceTap(), ...browserInfo() });
    timer = window.setInterval(sample, SAMPLE_MS);
  }

  function stop() {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    if (meta.active) {
      endStall("stop");
      if (prefetchRef && typeof prefetchRef.getDiagnostics === "function") {
        push({ ev: "prefetch", ...prefetchRef.getDiagnostics() });
      }
      push({ ev: "stop" });
    }
    meta = {};
    if (detachHls) detachHls();
    detachHls = null;
    hlsRef = null;
    prefetchRef = null;
    detailRef = null;
  }

  function attachHls(hls, Hls) {
    if (detachHls) detachHls();
    hlsRef = hls;
    const onBuffered = (_e, data) => {
      const frag = data && data.frag;
      if (!frag || frag.type !== "main") return;
      const stats = data.stats || frag.stats;
      const loading = stats && stats.loading;
      if (!loading || !(loading.end > 0)) return;
      const bytes = stats.loaded || stats.total || 0;
      const loadMs = loading.end - loading.start;
      const hasFirst = Number.isFinite(loading.first) && loading.first >= loading.start && (loading.first !== 0 || loading.start < 0);
      const ttfbMs = hasFirst ? loading.first - loading.start : undefined;
      const xferMs = hasFirst ? loading.end - loading.first : undefined;
      const buffering = stats.buffering;
      const rec = push({
        ev: "frag",
        sn: frag.sn,
        start: r1(frag.start),
        dur: r2(frag.duration),
        mib: r2(bytes / 1048576),
        ttfbMs: r1(ttfbMs),
        xferMs: r1(xferMs),
        loadMs: r1(loadMs),
        // Rate once bytes flow. Also slowed when the host is still producing the segment.
        xferMbps: xferMs > 0 ? r1((bytes * 8) / xferMs / 1000) : undefined,
        // What hls.js's estimate sees: bytes over the whole request.
        loadMbps: loadMs > 0 ? r1((bytes * 8) / loadMs / 1000) : undefined,
        speedX: loadMs > 0 && frag.duration > 0 ? r2((frag.duration * 1000) / loadMs) : undefined,
        mediaMbps: frag.duration > 0 ? r1((bytes * 8) / frag.duration / 1e6) : undefined,
        appendMs: buffering && buffering.end > 0 && loading.end > 0 ? r1(buffering.end - loading.end) : undefined,
        level: frag.level,
        buf: r1(bufferAheadOf(video)),
      });
      frags.push(rec);
      if (frags.length > 240) frags.shift();
    };
    const onError = (_e, data) => {
      if (!data) return;
      const err = data.error || data.err;
      const frag = data.frag;
      const cfg = hls.config || {};
      const bufferError = /^buffer/i.test(String(data.details || ""));
      push({
        ev: "hls-error",
        details: String(data.details || ""),
        fatal: Boolean(data.fatal),
        buf: r1(bufferAheadOf(video)),
        sn: frag && frag.sn !== undefined ? frag.sn : undefined,
        sb: data.sourceBufferName || undefined,
        errName: err && err.name ? String(err.name) : undefined,
        errMsg: err && err.message ? String(err.message).slice(0, 300) : undefined,
        errCode: err && Number.isFinite(err.code) ? err.code : undefined,
        ...(bufferError ? {
          pos: r2(video.currentTime),
          ranges: bufferedRangesOf(video),
          fragMib: frag && frag.stats && frag.stats.loaded ? r2(frag.stats.loaded / 1048576) : undefined,
          // Buffer limits in force when the error fired (player.js shrinks them after each bufferFullError).
          maxBufLen: cfg.maxBufferLength,
          maxMaxBufLen: cfg.maxMaxBufferLength,
          maxBufMb: Number.isFinite(cfg.maxBufferSize) ? r1(cfg.maxBufferSize / 1e6) : undefined,
          backBufLen: cfg.backBufferLength,
        } : {}),
      });
    };
    const onFlushing = (_e, data) => {
      if (!data) return;
      const end = data.endOffset;
      push({
        ev: "flush",
        type: data.type || "all",
        from: r1(data.startOffset),
        to: Number.isFinite(end) ? r1(end) : "end",
        pos: r1(video.currentTime),
        ranges: bufferedRangesOf(video),
      });
    };
    const onLevel = (_e, data) => push({ ev: "level", level: data && data.level });
    hls.on(Hls.Events.FRAG_BUFFERED, onBuffered);
    hls.on(Hls.Events.ERROR, onError);
    hls.on(Hls.Events.LEVEL_SWITCHED, onLevel);
    hls.on(Hls.Events.BUFFER_FLUSHING, onFlushing);
    detachHls = () => {
      hls.off(Hls.Events.BUFFER_FLUSHING, onFlushing);
      hls.off(Hls.Events.FRAG_BUFFERED, onBuffered);
      hls.off(Hls.Events.ERROR, onError);
      hls.off(Hls.Events.LEVEL_SWITCHED, onLevel);
    };
  }

  /** Summary over the last few fragments and this playback, for the info panel. */
  function summary() {
    const recent = frags.slice(-8);
    const now = performance.now();
    const recentDrops = samples.filter((s) => s.at > now - 10_000).reduce((sum, s) => sum + (s.dropped || 0), 0);
    const stallMs = stalls.reduce((sum, s) => sum + s.ms, 0) + (stallStart ? now - stallStart.at : 0);
    return {
      fragments: recent.length,
      speedX: median(recent.map((f) => f.speedX)),
      minSpeedX: recent.length ? Math.min(...recent.map((f) => f.speedX ?? Infinity)) : null,
      ttfbMs: median(recent.map((f) => f.ttfbMs)),
      xferMbps: median(recent.map((f) => f.xferMbps)),
      appendMs: median(recent.map((f) => f.appendMs)),
      stalls: stalls.length + (stallStart ? 1 : 0),
      stallSec: stallMs / 1000,
      recentDrops,
    };
  }

  function jsonl() {
    return records.map(({ at: _at, ...rest }) => JSON.stringify(rest)).join("\n") + "\n";
  }

  /** Buffer ahead (line), per-fragment delivery speed (bars) and stalls (red bands) over the last 2 minutes. */
  function drawGraph(canvas) {
    if (!canvas || !canvas.getContext) return;
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const css = getComputedStyle(canvas);
    const color = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
    const text = color("--text", "#f3f3f3");
    const muted = color("--muted", "#808080");
    const divider = color("--pop-sep", "#222");
    const red = color("--red", "#f87171");
    const green = color("--green", "#34d399");
    const yellow = color("--yellow", "#fbbf24");

    const now = performance.now();
    const t0 = now - GRAPH_WINDOW_SEC * 1000;
    const x = (at) => ((at - t0) / (GRAPH_WINDOW_SEC * 1000)) * width;
    const maxBuf = Math.max(30, ...samples.map((s) => s.buf || 0));
    const yBuf = (v) => height - 2 - (Math.min(v, maxBuf) / maxBuf) * (height - 4);

    // 1× delivery speed guide (bars are scaled 0–4×).
    const yX = (v) => height - (Math.min(v, 4) / 4) * height;
    ctx.strokeStyle = divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(yX(1)) + 0.5);
    ctx.lineTo(width, Math.round(yX(1)) + 0.5);
    ctx.stroke();

    for (const s of stalls.concat(stallStart ? [{ at: stallStart.at, end: now }] : [])) {
      if (s.end < t0) continue;
      ctx.fillStyle = red;
      ctx.globalAlpha = 0.28;
      ctx.fillRect(x(s.at), 0, Math.max(2, x(s.end) - x(s.at)), height);
      ctx.globalAlpha = 1;
    }

    for (const f of frags) {
      if (f.at < t0 || !Number.isFinite(f.speedX)) continue;
      ctx.fillStyle = f.speedX < 1.2 ? red : f.speedX < 2 ? yellow : green;
      ctx.globalAlpha = 0.7;
      const top = yX(f.speedX);
      ctx.fillRect(x(f.at) - 1.5, top, 3, height - top);
      ctx.globalAlpha = 1;
    }

    ctx.strokeStyle = text;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let started = false;
    for (const s of samples) {
      if (s.at < t0 || !Number.isFinite(s.buf)) continue;
      if (!started) ctx.moveTo(x(s.at), yBuf(s.buf));
      else ctx.lineTo(x(s.at), yBuf(s.buf));
      started = true;
    }
    ctx.stroke();

    ctx.fillStyle = muted;
    ctx.font = "10px system-ui, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(`buffer (max ${Math.round(maxBuf)} s)`, 4, 3);
    ctx.textAlign = "right";
    ctx.fillText("bars: delivery speed, line at 1×", width - 4, 3);
    ctx.textAlign = "left";
  }

  function attachPrefetch(controller, handoff = null) {
    prefetchRef = controller || null;
    detailRef = handoff;
  }

  return {
    start,
    startupEvent,
    seekHoldEvent,
    stop,
    attachHls,
    attachPrefetch,
    summary,
    jsonl,
    drawGraph,
    get records() {
      return records.slice();
    },
  };
}
