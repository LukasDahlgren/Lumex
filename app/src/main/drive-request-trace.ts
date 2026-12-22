import { randomUUID } from "node:crypto";
import { diagnosticLog } from "./diagnostic-log";

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
// Older rclone builds report the generic slog wrapper as the source for every line.
const DUMP_SOURCE = /(?:^|\/)(?:fshttp\/http|slog\/logger)\.go:\d+$/;
const MAX_RECORD_LENGTH = 256 * 1024;
const MAX_PENDING_REQUESTS = 4096;

type DriveRequest = { kind: "media" | "metadata"; range: string | null };
type TraceEvent =
  | { event: "request"; attempt: number; kind: DriveRequest["kind"]; range: string | null }
  | { event: "result"; attempt: number; status: number | "transport-error" };
let session: string | undefined;
let nextAttempt = 0;

export function isDriveRequestTraceEnabled(): boolean {
  return TRUE_VALUES.has((process.env.LUMEX_TRACE_DRIVE_REQUESTS || "").trim().toLowerCase())
    || process.argv.includes("--trace-drive-requests");
}

function writeEvent(event: TraceEvent | { event: "play-confirmed" }): void {
  session ??= randomUUID();
  diagnosticLog("drive-requests", JSON.stringify({ time: new Date().toISOString(), session, ...event }));
}

export function traceDrivePlayConfirmed(): void {
  if (isDriveRequestTraceEnabled()) writeEvent({ event: "play-confirmed" });
}

/** Counts a media request Lumex sends to Drive itself (rclone/direct-drive.ts). Call the result with its outcome. */
export function traceDirectDriveRequest(range: string): (status: number | "transport-error") => void {
  if (!isDriveRequestTraceEnabled()) return () => {};
  const attempt = ++nextAttempt;
  writeEvent({ event: "request", attempt, kind: "media", range });
  return (status) => writeEvent({ event: "result", attempt, status });
}

export function createDriveRequestTrace(onLog: (line: string) => void): DriveRequestTrace {
  return new DriveRequestTrace(onLog, writeEvent, () => ++nextAttempt);
}

function parseDriveRequest(message: string): DriveRequest | undefined {
  // rclone's authorization redaction leaves a bare LF before the next header.
  const [requestLine, ...headers] = message.split(/\r?\n/);
  const target = /^GET (\/drive\/v3\/files\/[^/?\s]+(?:\?[^\s]*)?) HTTP\/\d(?:\.\d)?$/.exec(requestLine)?.[1];
  if (!target || !headers.some(header => /^Host: (?:www\.googleapis\.com|drive\.googleapis\.com)(?::443)?$/i.test(header))) {
    return;
  }
  const query = target.split("?", 2)[1] ?? "";
  const kind = new URLSearchParams(query).get("alt") === "media" ? "media" : "metadata";
  const range = headers.map(header => /^Range: (bytes=(?:\d{1,20}-\d{0,20}|-\d{1,20}))$/i.exec(header)?.[1]).find(Boolean) ?? null;
  return { kind, range };
}

/** Consume rclone's JSON stderr dump and emit only allowlisted Drive request facts. */
export class DriveRequestTrace {
  private buffer = "";
  private discardingRecord = false;
  private dump: "request" | "response" | undefined;
  private requestKey: string | undefined;
  private readonly pending = new Map<string, number>();

  constructor(
    private readonly onLog: (line: string) => void,
    private readonly onEvent: (event: TraceEvent) => void,
    private readonly allocateAttempt: () => number,
  ) {}

  push(chunk: string): void {
    const lines = chunk.split("\n");
    const tail = lines.pop() ?? "";
    for (const fragment of lines) {
      if (!this.discardingRecord && this.buffer.length + fragment.length <= MAX_RECORD_LENGTH) {
        this.acceptLine(this.buffer + fragment);
      }
      this.buffer = "";
      this.discardingRecord = false;
    }
    if (!this.discardingRecord && this.buffer.length + tail.length <= MAX_RECORD_LENGTH) {
      this.buffer += tail;
    } else {
      this.buffer = "";
      this.discardingRecord = true;
    }
  }

  private acceptLine(line: string): void {
    let record: { msg?: unknown; source?: unknown } | null;
    try {
      record = JSON.parse(line);
    } catch {
      return;
    }
    if (!record || typeof record.msg !== "string") return;
    const { msg, source } = record;
    if (typeof source !== "string" || !DUMP_SOURCE.test(source)) {
      this.onLog(line + "\n");
      return;
    }

    const delimiter = /^(>{60}|<{60})$/.exec(msg)?.[1];
    if (delimiter) {
      const type = delimiter[0] === ">" ? "request" : "response";
      this.dump = this.dump === type ? undefined : type;
      this.requestKey = undefined;
      return;
    }
    if (!this.dump) {
      this.onLog(line + "\n");
      return;
    }
    const marker = /^HTTP (REQUEST|RESPONSE) \(req (0x[0-9a-f]+)\)$/.exec(msg);
    if (marker) {
      if (marker[1].toLowerCase() === this.dump) this.requestKey = marker[2];
      return;
    }
    const key = this.requestKey;
    this.requestKey = undefined;
    if (!key) return;
    if (this.dump === "request") {
      const request = parseDriveRequest(msg);
      if (!request) return;
      const attempt = this.allocateAttempt();
      this.pending.set(key, attempt);
      if (this.pending.size > MAX_PENDING_REQUESTS) {
        const oldest = this.pending.keys().next();
        if (!oldest.done) this.pending.delete(oldest.value);
      }
      this.onEvent({ event: "request", attempt, ...request });
    } else {
      const attempt = this.pending.get(key);
      this.pending.delete(key);
      if (attempt === undefined) return;
      const status = /^HTTP\/\d(?:\.\d)? ([1-5]\d\d)\b/.exec(msg)?.[1];
      if (status) this.onEvent({ event: "result", attempt, status: Number(status) });
      else if (msg.startsWith("Error: ")) this.onEvent({ event: "result", attempt, status: "transport-error" });
    }
  }
}
