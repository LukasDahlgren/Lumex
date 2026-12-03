import { diagnosticLog } from "./diagnostic-log";
import { tracePlayback } from "./playback-trace";
import { isPlaybackVolume } from "./playback-volume";
import net from "node:net";
import type { MpvInheritedIpc } from "./mpv-inherited-ipc";

/** Observe playback over mpv's local socket. */
export function observePlayback(socketPath: string, callbacks: {
  volume?: (value: number) => void;
  ready?: () => void;
  quitRequested?: () => void;
  loaded: () => void;
  progress: (position: number, duration: number | null, ended: boolean, final: boolean) => void;
  state?: (state: { positionSec: number; durationSec: number | null; paused: boolean; connected: boolean; loaded: boolean; ended: boolean }) => void;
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
  const observers = [[1, "playback-time"], [2, "duration"], [3, "pause"], [4, "volume"]] as const;
  const handleEvent = (event: Record<string, unknown>) => {
    if (typeof event.event === "string" && ["start-file", "file-loaded", "playback-restart", "video-reconfig", "end-file"].includes(event.event)) {
      const reason = typeof event.reason === "string" ? ` (${event.reason})` : "";
      tracePlayback(`mpv ${event.event}${reason}`);
    }
    if (event.event === "client-message" && Array.isArray(event.args) && event.args.length === 1 && event.args[0] === "lumex-quit-app") callbacks.quitRequested?.();
    if (event.event === "start-file") { started = true; ended = false; loaded = false; position = null; duration = null; notify(); }
    if (event.event === "file-loaded" && started) { markLoaded(); notify(); }
    if (event.event === "property-change") {
      if (event.name === "volume" && isPlaybackVolume(event.data)) callbacks.volume?.(event.data);
      if (started && event.name === "playback-time" && typeof event.data === "number" && Number.isFinite(event.data) && event.data >= 0) {
        position = event.data;
        if (!inherited) markLoaded();
        if (loaded) save();
      }
      if (started && event.name === "duration" && typeof event.data === "number" && Number.isFinite(event.data) && event.data > 0) duration = event.data;
      if (event.name === "pause" && typeof event.data === "boolean") { paused = event.data; if (paused) save(true); }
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
