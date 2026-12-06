import net from "node:net";

/** A short-lived local connection. Success means mpv acknowledged the command. */
export function sendMpvCommand(socketPath: string, command: unknown[], timeoutMs = 750, signal?: AbortSignal): Promise<void> {
  return requestMpv(socketPath, command, timeoutMs, signal).then(() => undefined);
}

/** Like sendMpvCommand, resolving with the reply's `data` (for example a property value). */
export function requestMpv(socketPath: string, command: unknown[], timeoutMs = 750, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("mpv command cancelled")); return; }
    const socket = net.createConnection(socketPath);
    let buffer = "";
    let settled = false;
    const finish = (error?: Error, data?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error); else resolve(data);
    };
    const abort = () => finish(new Error("mpv command cancelled"));
    const timer = setTimeout(() => finish(new Error("mpv command timed out")), timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", abort, { once: true });
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(JSON.stringify({ command, request_id: 1 }) + "\n"));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1024 * 1024) { finish(new Error("Invalid mpv IPC response")); return; }
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let response;
        try { response = JSON.parse(line); } catch { continue; }
        if (!response || typeof response !== "object") continue;
        if (response.request_id !== 1) continue;
        finish(response.error === "success" ? undefined : new Error(`mpv: ${response.error || "command failed"}`), response.data);
        return;
      }
    });
    socket.on("error", (error) => finish(error));
    socket.on("close", () => finish(new Error("mpv IPC disconnected")));
  });
}
