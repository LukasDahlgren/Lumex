import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";

type Reply = Record<string, unknown>;

/** One connection inherited by mpv, with independent request IDs for its callers. */
export class MpvInheritedIpc extends EventEmitter {
  private nextId = 0;
  private pending = new Map<number, (error?: Error, reply?: Reply) => void>();
  private buffer = "";
  private closed = false;

  constructor(private readonly pipe: Duplex) {
    super();
    pipe.setEncoding("utf8");
    pipe.on("data", (chunk: string) => this.receive(chunk));
    pipe.on("error", () => this.close());
    pipe.on("close", () => this.close());
  }

  /** `async` lets mpv answer other requests while a slow command, such as sub-add, runs. */
  command(command: unknown[], timeoutMs = 750, signal?: AbortSignal, async = false): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (this.closed || signal?.aborted) {
        reject(new Error("mpv IPC is unavailable"));
        return;
      }
      const requestId = ++this.nextId;
      const finish = (error?: Error, reply?: Reply) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (!this.pending.delete(requestId)) return;
        if (error) reject(error); else resolve(reply!);
      };
      const abort = () => finish(new Error("mpv command cancelled"));
      const timer = setTimeout(() => finish(new Error("mpv command timed out")), timeoutMs);
      timer.unref();
      this.pending.set(requestId, finish);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.pipe.write(JSON.stringify({ command, request_id: requestId, ...(async ? { async: true } : {}) }) + "\n");
      } catch {
        finish(new Error("mpv IPC write failed"));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const finish of this.pending.values()) finish(new Error("mpv IPC disconnected"));
    this.pipe.destroy();
    this.emit("disconnect");
  }

  private receive(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    if (this.buffer.length > 1024 * 1024) { this.close(); return; }
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      let reply: Reply;
      try { reply = JSON.parse(line); } catch { continue; }
      if (!reply || typeof reply !== "object") continue;
      if (typeof reply.request_id === "number") {
        const finish = this.pending.get(reply.request_id);
        if (reply.error === "success") finish?.(undefined, reply);
        else finish?.(new Error(typeof reply.error === "string" ? `mpv: ${reply.error}` : "mpv command failed"));
      } else if (typeof reply.event === "string") {
        this.emit("event", reply);
      }
    }
  }
}
