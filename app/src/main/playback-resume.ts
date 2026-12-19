import type { IncomingMessage, ServerResponse } from "node:http";

// When the upstream connection behind a player's range response drops (rclone exited and is being
// restarted, or a transient network failure), the proxy reopens the same file at the next byte the
// player has not received and keeps writing into the response it already started. The player only
// sees a pause, so mpv never reaches a premature end of file. Memory only: nothing is written to disk.

/** Waits before each reconnect of one response. Progress resets the count, so the budget is per outage. */
export const STREAM_RECONNECT_DELAYS_MS = [250, 1000, 2000, 4000];
/** Bytes a reconnected stream must deliver before its failures stop counting toward the budget. */
const PROGRESS_RESET_BYTES = 1024 * 1024;

/** Returns the total size when the response is the requested 206 range, otherwise undefined. */
export function validRange(response: IncomingMessage, start: number, size: number | undefined): number | undefined {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers["content-range"] ?? ""));
  if (response.statusCode !== 206 || !match) return undefined;
  const total = Number(match[3]);
  const encoding = response.headers["content-encoding"];
  if (Number(match[1]) !== start || !Number.isSafeInteger(total) || Number(match[2]) >= total ||
      (size !== undefined && total !== size) || (encoding && encoding !== "identity")) return undefined;
  return total;
}

/** The absolute byte span a 200 or 206 response body covers, when its headers say so exactly. */
export function responseSpan(response: IncomingMessage): { position: number; end: number; total: number } | undefined {
  const encoding = response.headers["content-encoding"];
  if (encoding && encoding !== "identity") return undefined;
  if (response.statusCode === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers["content-range"] ?? ""));
    if (!match) return undefined;
    const [position, end, total] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (![position, end, total].every(Number.isSafeInteger) || end < position || end >= total) return undefined;
    return { position, end, total };
  }
  if (response.statusCode === 200) {
    const total = Number(response.headers["content-length"]);
    if (!Number.isSafeInteger(total) || total <= 0) return undefined;
    return { position: 0, end: total - 1, total };
  }
  return undefined;
}

function header(response: IncomingMessage, name: string): string | undefined {
  const value = response.headers[name];
  return typeof value === "string" ? value : undefined;
}

/** A reopened range must be the same file: same size, and the same validators where they were sent. */
function sameEntity(original: IncomingMessage, reopened: IncomingMessage): boolean {
  for (const name of ["etag", "last-modified"]) {
    const before = header(original, name);
    const after = header(reopened, name);
    if (before !== undefined && after !== undefined && before !== after) return false;
  }
  return true;
}

export interface ResumableBody {
  res: ServerResponse;
  response: IncomingMessage;
  /** Bytes already read from `response` that belong before its remaining body. */
  leftover?: Buffer;
  /** Bytes at the start of `leftover` and `response` the player did not ask for. */
  skip?: number;
  /** Absolute offset of the first byte `res` receives, after `skip`. */
  position: number;
  /** Absolute offset of the last byte `res` is owed (inclusive). */
  end: number;
  total: number;
  /** Opens the same file again from `position`. Without it a dropped connection ends the response. */
  reopen?: (position: number) => Promise<IncomingMessage>;
  /** Checked before each reconnect; false ends the response (for example, a provider denial). */
  canRetry?: () => boolean;
  onBytes?: (bytes: number) => void;
  onChunk?: (position: number, chunk: Buffer) => void;
  onReconnect?: (position: number, attempt: number, reason: string) => void;
  onGiveUp?: (position: number, reason: string) => void;
}

/** Forwards a range body to the player, reopening upstream at the next missing byte if it drops. */
export function pipeResumable(body: ResumableBody): void {
  const { res } = body;
  const original = body.response;
  let next = body.position;
  let current: IncomingMessage | undefined;
  let failures = 0;
  let sinceReconnect = 0;
  let closed = false;
  res.once("close", () => {
    closed = true;
    if (!res.writableFinished) current?.destroy();
  });

  const giveUp = (reason: string) => {
    if (closed || res.destroyed) return;
    body.onGiveUp?.(next, reason);
    res.destroy();
  };

  const attach = (response: IncomingMessage, leftover: Buffer, skip: number) => {
    current = response;
    let settled = false;
    const write = (chunk: Buffer) => {
      if (settled) return;
      if (skip) {
        if (chunk.length <= skip) { skip -= chunk.length; return; }
        chunk = chunk.subarray(skip);
        skip = 0;
      }
      // Never send the player more than this response promised.
      const owed = body.end + 1 - next;
      if (chunk.length > owed) chunk = chunk.subarray(0, owed);
      if (!chunk.length) return;
      body.onChunk?.(next, chunk);
      next += chunk.length;
      sinceReconnect += chunk.length;
      if (sinceReconnect >= PROGRESS_RESET_BYTES) failures = 0;
      body.onBytes?.(chunk.length);
      if (!res.write(chunk)) {
        response.pause();
        res.once("drain", () => response.resume());
      }
    };
    const stop = (reason: string) => {
      if (settled) return;
      settled = true;
      response.off("data", write);
      if (!response.complete) response.destroy();
      if (closed || res.destroyed) return;
      if (next > body.end) {
        res.end();
        return;
      }
      void reconnect(reason);
    };
    response.on("error", () => {});
    response.on("data", write);
    response.once("end", () => stop("the upstream body ended early"));
    response.once("aborted", () => stop("the upstream connection was aborted"));
    response.once("close", () => stop("the upstream connection closed"));
    if (leftover.length) write(leftover);
    if (response.destroyed) {
      process.nextTick(() => stop("the upstream connection had already closed"));
      return;
    }
    response.resume();
  };

  const reconnect = async (reason: string): Promise<void> => {
    while (!closed && !res.destroyed) {
      if (!body.reopen || failures >= STREAM_RECONNECT_DELAYS_MS.length || (body.canRetry && !body.canRetry())) {
        giveUp(reason);
        return;
      }
      const delay = STREAM_RECONNECT_DELAYS_MS[failures];
      failures += 1;
      body.onReconnect?.(next, failures, reason);
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (closed || res.destroyed) return;
      let response: IncomingMessage;
      try {
        response = await body.reopen(next);
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
        continue;
      }
      response.on("error", () => {});
      if (closed || res.destroyed) {
        response.destroy();
        return;
      }
      if (validRange(response, next, body.total) === undefined || !sameEntity(original, response)) {
        const status = response.statusCode ?? 0;
        response.destroy();
        reason = `the reopened range was not usable (HTTP ${status})`;
        // A refusal or a changed file will not fix itself; a server error might.
        if (status < 500) {
          giveUp(reason);
          return;
        }
        continue;
      }
      sinceReconnect = 0;
      attach(response, Buffer.alloc(0), 0);
      return;
    }
  };

  attach(original, body.leftover ?? Buffer.alloc(0), body.skip ?? 0);
}
