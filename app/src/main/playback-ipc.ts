import { tracePlayback } from "./playback-trace";
import net from "node:net";

/** Observe playback over mpv's local socket. */
export function observePlayback(socketPath: string, callbacks: {
  ready?: () => void;
  quitRequested?: () => void;
  loaded: () => void;
  progress: (position: number, duration: number | null, ended: boolean) => void;
  state?: (state: { positionSec: number; durationSec: number | null; paused: boolean; connected: boolean; loaded: boolean; ended: boolean }) => void;
}, retryMs = 100): () => void {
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
  const notify = () => {
    try { callbacks.state?.({ positionSec: position ?? 0, durationSec: duration, paused, connected, loaded, ended }); } catch { /* UI must not interrupt playback. */ }
  };
  const deadline = Date.now() + 15_000;
  const save = (force = false, ended = false) => {
    if (position === null || (!force && Date.now() - lastSave < 10_000)) return;
    lastSave = Date.now();
    finished ||= ended;
    try { callbacks.progress(position, duration, finished); } catch { /* A disk error must not stop playback. */ }
  };
  const markLoaded = () => {
    if (loaded) return;
    loaded = true;
    try { callbacks.loaded(); } catch { /* Keep playback running if persistence fails. */ }
  };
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
      for (const [id, name] of [[1, "playback-time"], [2, "duration"], [3, "pause"]]) {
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
        if (["start-file", "file-loaded", "playback-restart", "video-reconfig", "end-file"].includes(event.event)) {
          tracePlayback(`mpv ${event.event}${event.reason ? ` (${event.reason})` : ""}`);
        }
        if (event.event === "client-message" && Array.isArray(event.args) && event.args.length === 1 && event.args[0] === "gwatch-quit-app") callbacks.quitRequested?.();
        if (event.request_id === 1) callbacks.ready?.();
        if (event.event === "start-file") { ended = false; loaded = false; position = null; duration = null; notify(); }
        if (event.event === "file-loaded") { markLoaded(); notify(); }
        if (event.event === "property-change") {
          if (event.name === "playback-time" && typeof event.data === "number" && Number.isFinite(event.data) && event.data >= 0) {
            position = event.data; markLoaded(); save();
          }
          if (event.name === "duration" && typeof event.data === "number" && Number.isFinite(event.data) && event.data > 0) duration = event.data;
          if (event.name === "pause" && typeof event.data === "boolean") { paused = event.data; if (paused) save(true); }
          notify();
        }
        if (event.event === "end-file") { ended = true; save(true, event.reason === "eof"); notify(); }
      }
    });
    client.on("error", () => {});
    client.on("close", () => {
      connected = false; notify();
      save(true);
      if (!stopped && Date.now() < deadline) {
        // Reconnect if startup has not completed or an IPC connection was briefly lost.
        retry = setTimeout(connect, didConnect ? 250 : retryMs); retry.unref();
      }
    });
  };
  connect();
  return () => { stopped = true; if (retry) clearTimeout(retry); save(true); socket?.destroy(); };
}
