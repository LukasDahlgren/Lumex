import net from "node:net";

/** Observe mpv locally. Never sends playback or shutdown commands to the player. */
export function observePlayback(socketPath: string, callbacks: {
  loaded: () => void;
  progress: (position: number, duration: number | null, ended: boolean) => void;
}, retryMs = 100): () => void {
  let socket: net.Socket | null = null;
  let retry: NodeJS.Timeout | null = null;
  let stopped = false;
  let position: number | null = null;
  let duration: number | null = null;
  let lastSave = 0;
  let loaded = false;
  let finished = false;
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
    let connected = false;
    const client = net.createConnection(socketPath);
    socket = client;
    client.setEncoding("utf8");
    client.on("connect", () => {
      connected = true;
      for (const [id, name] of [[1, "playback-time"], [2, "duration"], [3, "pause"]]) {
        client.write(JSON.stringify({ command: ["observe_property", id, name] }) + "\n");
      }
    });
    client.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) { client.destroy(); return; }
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.event === "file-loaded") markLoaded();
        if (event.event === "property-change") {
          if (event.name === "playback-time" && typeof event.data === "number" && Number.isFinite(event.data) && event.data >= 0) {
            position = event.data; markLoaded(); save();
          }
          if (event.name === "duration" && typeof event.data === "number" && Number.isFinite(event.data) && event.data > 0) duration = event.data;
          if (event.name === "pause" && event.data === true) save(true);
        }
        if (event.event === "end-file") save(true, event.reason === "eof");
      }
    });
    client.on("error", () => {});
    client.on("close", () => {
      save(true);
      if (!stopped && Date.now() < deadline) {
        // Reconnect if startup has not completed or an IPC connection was briefly lost.
        retry = setTimeout(connect, connected ? 250 : retryMs); retry.unref();
      }
    });
  };
  connect();
  return () => { stopped = true; if (retry) clearTimeout(retry); save(true); socket?.destroy(); };
}
