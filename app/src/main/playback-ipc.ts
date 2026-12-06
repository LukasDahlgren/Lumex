import { diagnosticLog } from "./diagnostic-log";
import { tracePlayback } from "./playback-trace";
import { isPlaybackVolume } from "./playback-volume";
import net from "node:net";
import type { MpvInheritedIpc } from "./mpv-inherited-ipc";
import type { HelperStatus } from "./native-mac-player";
import type { OverlayTrack } from "../shared/types";
import type { Rectangle } from "electron";

export type ExternalOverlayPatch = Partial<HelperStatus> & {
  visible?: boolean;
  miniaturized?: boolean;
  focused?: boolean;
  clientWindow?: { bounds: Rectangle; focused: boolean } | null;
  maximized?: boolean;
};

function parseMpvTrackList(raw: unknown): OverlayTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: OverlayTrack[] = [];
  for (const item of raw.slice(0, 128)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "number" || !Number.isSafeInteger(rec.id) || rec.id < 0) continue;
    if (rec.type !== "audio" && rec.type !== "sub") continue;
    const track: OverlayTrack = { id: rec.id, type: rec.type };
    if (typeof rec.title === "string" && rec.title.trim()) track.title = rec.title.slice(0, 160);
    if (typeof rec.lang === "string" && rec.lang.trim()) track.lang = rec.lang.slice(0, 32);
    if (typeof rec.codec === "string" && rec.codec.trim()) track.codec = rec.codec.slice(0, 48);
    if (typeof rec["demux-channels"] === "string" && rec["demux-channels"].trim()) track.channels = rec["demux-channels"].slice(0, 32);
    if (typeof rec.selected === "boolean") track.selected = rec.selected;
    if (typeof rec.default === "boolean") track.default = rec.default;
    if (typeof rec.forced === "boolean") track.forced = rec.forced;
    out.push(track);
  }
  return out;
}

/** Observe playback over mpv's local socket. */
export function observePlayback(socketPath: string, callbacks: {
  settings?: (status: Partial<HelperStatus>) => void;
  volume?: (value: number) => void;
  ready?: () => void;
  /** Each mpv playback-restart: the first one after loading is the first rendered frame. */
  restarted?: () => void;
  quitRequested?: () => void;
  playerRestored?: () => void;
  loaded: () => void;
  progress: (position: number, duration: number | null, ended: boolean, final: boolean) => void;
  state?: (state: { positionSec: number; durationSec: number | null; paused: boolean; connected: boolean; loaded: boolean; ended: boolean }) => void;
  overlay?: (patch: ExternalOverlayPatch) => void;
  toggleStats?: () => void;
  cache?: (seconds: number | undefined, eof: boolean) => void;
  buffering?: (waiting: boolean) => void;
}, retryMs = 100, inherited?: MpvInheritedIpc): () => void {
  let socket: net.Socket | null = null;
  let retry: NodeJS.Timeout | null = null;
  let stopped = false;
  let position: number | null = null;
  let duration: number | null = null;
  let lastSave = 0;
  let loaded = false;
  let finished = false;
  let paused = false;
  let connected = false;
  let ended = false;
  // The shared connection can still deliver state from the previous movie while switching.
  let started = !inherited;
  const notify = () => {
    try { callbacks.state?.({ positionSec: position ?? 0, durationSec: duration, paused, connected, loaded, ended }); } catch { /* UI must not interrupt playback. */ }
  };
  const deadline = Date.now() + 15_000;
  const save = (force = false, ended = false, final = false) => {
    if (position === null || (!force && Date.now() - lastSave < 10_000)) return;
    lastSave = Date.now();
    finished ||= ended;
    try { callbacks.progress(position, duration, finished, final); } catch { /* A disk error must not stop playback. */ }
  };
  const markLoaded = () => {
    if (loaded) return;
    loaded = true;
    try { callbacks.loaded(); } catch { /* Keep playback running if persistence fails. */ }
  };
  const baseObservers: ReadonlyArray<readonly [number, string]> = [[1, "playback-time"], [2, "duration"], [3, "pause"], [4, "volume"]];
  const overlayObservers: ReadonlyArray<readonly [number, string]> = (callbacks.overlay || callbacks.settings)
    ? [
        [5, "mute"],
        [6, "fullscreen"],
        [7, "window-minimized"],
        [8, "focused"],
        [9, "aid"],
        [10, "sid"],
        [11, "sub-scale"],
        [12, "track-list"],
        [13, "paused-for-cache"],
        [14, "media-title"],
        [15, "seekable"],
        [16, "user-data/lumex-sub-brightness"],
        ...(process.platform === "win32" ? [
          [17, "user-data/lumex-client-window"] as const,
          [18, "window-maximized"] as const,
        ] : []),
      ]
    : [];
  const observers = [...baseObservers, ...overlayObservers];
  if (callbacks.cache) observers.push([19, "demuxer-cache-state"]);
  if (callbacks.buffering && !overlayObservers.length) observers.push([13, "paused-for-cache"]);
  // The player coming to the front (taskbar click, Alt-Tab) also brings the library up behind it.
  let windowFocused = false;
  const noteWindowFocus = (focused: boolean) => {
    if (focused && !windowFocused) {
      try { callbacks.playerRestored?.(); } catch { /* Window changes must not interrupt playback. */ }
    }
    windowFocused = focused;
  };
  const handleEvent = (event: Record<string, unknown>) => {
    if (typeof event.event === "string" && ["start-file", "file-loaded", "seek", "playback-restart", "video-reconfig", "audio-reconfig", "end-file"].includes(event.event)) {
      const reason = typeof event.reason === "string" ? ` (${event.reason})` : "";
      tracePlayback(`mpv ${event.event}${reason}`);
    }
    if (event.event === "playback-restart" && started && loaded) {
      try { callbacks.restarted?.(); } catch { /* Diagnostics must not interrupt playback. */ }
    }
    if (event.event === "client-message" && Array.isArray(event.args) && event.args.length === 1) {
      if (event.args[0] === "lumex-quit-app") callbacks.quitRequested?.();
      if (event.args[0] === "lumex-toggle-stats") callbacks.toggleStats?.();
      if (event.args[0] === "lumex-player-restored") callbacks.playerRestored?.();
    }
    if (event.event === "start-file") { started = true; ended = false; loaded = false; position = null; duration = null; notify(); }
    if (event.event === "file-loaded" && started) {
      markLoaded();
      callbacks.overlay?.({ visible: true, miniaturized: false });
      notify();
    }
    if (event.event === "property-change") {
      const patch: ExternalOverlayPatch = {};
      let hasOverlayPatch = false;
      if (event.name === "volume" && isPlaybackVolume(event.data)) {
        callbacks.volume?.(event.data);
        patch.volume = event.data;
        hasOverlayPatch = true;
      }
      if (started && event.name === "playback-time" && typeof event.data === "number" && Number.isFinite(event.data) && event.data >= 0) {
        position = event.data;
        patch.positionSec = event.data;
        hasOverlayPatch = true;
        if (!inherited) markLoaded();
        if (loaded) save();
      }
      if (started && event.name === "duration" && typeof event.data === "number" && Number.isFinite(event.data) && event.data > 0) {
        duration = event.data;
        patch.durationSec = event.data;
        hasOverlayPatch = true;
      }
      if (event.name === "pause" && typeof event.data === "boolean") {
        paused = event.data;
        patch.paused = event.data;
        hasOverlayPatch = true;
        if (paused) save(true);
      }
      if (event.name === "mute" && typeof event.data === "boolean") { patch.mute = event.data; hasOverlayPatch = true; }
      if (event.name === "fullscreen" && typeof event.data === "boolean") { patch.fullscreen = event.data; hasOverlayPatch = true; }
      if (event.name === "window-minimized" && typeof event.data === "boolean") {
        patch.miniaturized = event.data;
        patch.visible = !event.data;
        hasOverlayPatch = true;
      }
      if (event.name === "focused" && typeof event.data === "boolean") {
        patch.focused = event.data;
        hasOverlayPatch = true;
        noteWindowFocus(event.data);
      }
      if (process.platform === "win32" && event.name === "window-maximized" && typeof event.data === "boolean") {
        patch.maximized = event.data;
        hasOverlayPatch = true;
      }
      if (process.platform === "win32" && event.name === "user-data/lumex-client-window") {
        const bounds = typeof event.data === "string" && /^-?\d{1,10},-?\d{1,10},\d{1,10},\d{1,10},[01]$/.test(event.data)
          ? event.data.split(",").map(Number)
          : [];
        const [x, y, width, height, focused] = bounds;
        if (width > 0 && height > 0) noteWindowFocus(focused === 1);
        callbacks.overlay?.({
          clientWindow: width > 0 && height > 0 && bounds.every((value) => Math.abs(value) <= 0x7fffffff)
            ? { bounds: { x, y, width, height }, focused: focused === 1 } : null,
        });
        return;
      }
      if (event.name === "aid" && (typeof event.data === "string" || typeof event.data === "number" || typeof event.data === "boolean")) {
        patch.audioTrack = event.data === false ? "no" : String(event.data);
        hasOverlayPatch = true;
      }
      if (event.name === "sid" && (typeof event.data === "string" || typeof event.data === "number" || typeof event.data === "boolean")) {
        patch.subtitleTrack = event.data === false ? "no" : String(event.data);
        hasOverlayPatch = true;
      }
      if (event.name === "sub-scale" && typeof event.data === "number" && Number.isFinite(event.data)) {
        patch.subScale = event.data;
        hasOverlayPatch = true;
      }
      if (event.name === "track-list") {
        patch.tracks = parseMpvTrackList(event.data);
        hasOverlayPatch = true;
      }
      if (event.name === "paused-for-cache" && typeof event.data === "boolean") {
        if (started && !ended) callbacks.buffering?.(event.data);
        patch.buffering = event.data;
        hasOverlayPatch = true;
      }
      if (started && !ended && event.name === "demuxer-cache-state") {
        const cache = event.data as Record<string, unknown> | undefined;
        const seconds = cache?.["cache-duration"];
        callbacks.cache?.(typeof seconds === "number" && Number.isFinite(seconds) ? seconds : undefined, cache?.eof === true);
      }
      if (event.name === "media-title" && typeof event.data === "string") {
        patch.mediaTitle = event.data;
        hasOverlayPatch = true;
      }
      if (event.name === "seekable" && typeof event.data === "boolean") {
        patch.seekable = event.data;
        hasOverlayPatch = true;
      }
      if (event.name === "user-data/lumex-sub-brightness" && typeof event.data === "number") patch.subBrightness = event.data;
      if (started && loaded && !ended) callbacks.settings?.(patch);
      if (hasOverlayPatch) callbacks.overlay?.(patch);
      notify();
    }
    if (event.event === "end-file" && started) {
      ended = true;
      const reason = typeof event.reason === "string" ? event.reason : "unknown";
      const fileError = typeof event.file_error === "string" && event.file_error ? ` error=${event.file_error}` : "";
      const pos = position !== null ? position.toFixed(1) : "?";
      const dur = duration !== null ? duration.toFixed(1) : "?";
      diagnosticLog("app", `[playback] ${new Date().toISOString()} mpv end-file reason=${reason}${fileError} pos=${pos}/${dur}`);
      save(true, event.reason === "eof", true);
      notify();
    }
  };
  const disconnected = () => {
    if (started && !stopped && !ended) {
      const pos = position !== null ? position.toFixed(1) : "?";
      const dur = duration !== null ? duration.toFixed(1) : "?";
      diagnosticLog("app", `[playback] ${new Date().toISOString()} mpv ipc disconnected pos=${pos}/${dur}`);
    }
    connected = false;
    notify();
    if (!ended && !stopped) save(true, false, true);
  };
  if (inherited) {
    inherited.on("event", handleEvent);
    inherited.once("disconnect", disconnected);
    connected = true;
    notify();
    const subscriptions = observers.map(([id, name]) =>
      inherited.command(["observe_property", id, name], 5000));
    void Promise.all(subscriptions).then(() => {
      if (!stopped) callbacks.ready?.();
    }).catch(() => { if (!stopped) disconnected(); });
    return () => {
      stopped = true;
      inherited.off("event", handleEvent);
      inherited.off("disconnect", disconnected);
      if (!ended) save(true, false, true);
      for (const [id] of observers) void inherited.command(["unobserve_property", id]).catch(() => {});
    };
  }
  const connect = () => {
    if (stopped) return;
    let buffer = "";
    let didConnect = false;
    const client = net.createConnection(socketPath);
    socket = client;
    client.setEncoding("utf8");
    client.on("connect", () => {
      didConnect = true;
      connected = true;
      notify();
      for (const [id, name] of observers) {
        client.write(JSON.stringify({ command: ["observe_property", id, name] }) + "\n");
      }
      // The reply is a barrier: mpv has registered the observers before we load a file.
      if (callbacks.ready) client.write(JSON.stringify({ command: ["get_property", "idle-active"], request_id: 1 }) + "\n");
    });
    client.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) { client.destroy(); return; }
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (!event || typeof event !== "object") continue;
        if (event.request_id === 1) callbacks.ready?.();
        handleEvent(event);
      }
    });
    client.on("error", () => {});
    client.on("close", () => {
      disconnected();
      if (!stopped && Date.now() < deadline) {
        // Reconnect if startup has not completed or an IPC connection was briefly lost.
        retry = setTimeout(connect, didConnect ? 250 : retryMs); retry.unref();
      }
    });
  };
  connect();
  return () => { stopped = true; if (retry) clearTimeout(retry); if (!ended) save(true, false, true); socket?.destroy(); };
}
