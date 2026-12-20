/**
 * Transfer views, URL uploads and cancellation for a future Web Share administrator.
 * Retained but unreachable in v1: every entry point requires a BrowserRole holding the transfer
 * permission, and no Web Share principal resolves to that role (see webShareRoleFor). Each check
 * runs before any job is read or any callback is invoked. Tests exercise this module directly with a
 * simulated administrator; there is no production switch that grants the role.
 */
import path from "node:path";
import type { BrowserPermission, BrowserRole } from "../shared/web-share-browser";
import type {
  WebShareTransfer,
  WebShareTransferStatus,
  WebShareUploadUrlRequest,
  WebShareUploadUrlResponse,
} from "../shared/web-share-protocol";
import { HttpError } from "./web-share-http";
import { roleCan } from "./web-share-viewer-policy";

export interface WebShareTransferDependencies {
  listTransfers?(): Promise<WebShareTransfer[]>;
  uploadUrl?(req: WebShareUploadUrlRequest): string | Promise<string>;
  cancelTransfer?(jobId: string): Promise<{ ok: boolean; error?: string }>;
}

/** HTTP-agnostic result; the caller writes it as JSON. */
export interface TransferAdminResult {
  status: number;
  body: unknown;
}

/** One live event subscriber (an SSE response in production). */
export interface TransferEventSink {
  write(event: "transfers", data: WebShareTransfer[]): void;
  readonly ended: boolean;
}

export const DEFAULT_TRANSFERS_POLL_MS = 1_500;
const MAX_UPLOAD_URL_LENGTH = 4096;
const MAX_UPLOAD_FILENAME_LENGTH = 255;
const TRANSFER_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const UPLOAD_VIDEO_EXTS = new Set([".mkv", ".webm", ".mp4", ".mov", ".m4v", ".avi", ".wmv", ".ts", ".m2ts"]);
const TRANSFER_STATUSES = new Set<WebShareTransferStatus>(["queued", "running", "paused", "done", "error", "cancelled"]);
const ACTIVE_TRANSFER_STATUSES = new Set<WebShareTransferStatus>(["queued", "running", "paused"]);

const FORBIDDEN: TransferAdminResult = { status: 403, body: { error: "forbidden" } };
const NOT_FOUND: TransferAdminResult = { status: 404, body: { error: "not_found" } };

export class WebShareTransferAdmin {
  private readonly sinks = new Set<TransferEventSink>();
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private queued = false;
  private hasActive = false;
  private closed = false;

  constructor(
    private readonly deps: WebShareTransferDependencies,
    private readonly pollMs = DEFAULT_TRANSFERS_POLL_MS,
  ) {}

  /** GET /api/transfers. */
  async list(role: BrowserRole): Promise<TransferAdminResult> {
    if (!roleCan(role, "viewTransfers")) return FORBIDDEN;
    if (!this.deps.listTransfers) return NOT_FOUND;
    return { status: 200, body: { transfers: sanitizeTransfers(await this.deps.listTransfers()) } };
  }

  /** POST /api/transfers/url. */
  async upload(role: BrowserRole, body: unknown): Promise<TransferAdminResult> {
    if (!roleCan(role, "upload")) return FORBIDDEN;
    if (!this.deps.uploadUrl) return NOT_FOUND;
    const parsed = parseUploadUrlRequest(body);
    if (!parsed.ok) {
      const out: WebShareUploadUrlResponse = { ok: false, error: parsed.error };
      return { status: 400, body: out };
    }
    try {
      const jobId = await this.deps.uploadUrl(parsed.req);
      if (typeof jobId !== "string" || !TRANSFER_ID_RE.test(jobId)) {
        return { status: 500, body: { ok: false, error: "upload_failed" } };
      }
      void this.broadcast();
      const out: WebShareUploadUrlResponse = { ok: true, jobId };
      return { status: 200, body: out };
    } catch (err) {
      if (err instanceof HttpError) return { status: err.status, body: err.body };
      return { status: 400, body: { ok: false, error: "upload_failed" } };
    }
  }

  /** POST /api/transfers/cancel (host jobs only). */
  async cancel(role: BrowserRole, body: unknown): Promise<TransferAdminResult> {
    if (!roleCan(role, "cancelTransfer")) return FORBIDDEN;
    if (!this.deps.cancelTransfer) return NOT_FOUND;
    const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
    const jobId = typeof b?.jobId === "string" ? b.jobId.trim() : "";
    if (!jobId || !TRANSFER_ID_RE.test(jobId)) return { status: 400, body: { ok: false, error: "bad_request" } };
    const result = await this.deps.cancelTransfer(jobId);
    if (!result?.ok) {
      const errCode = typeof result?.error === "string" ? result.error : "cancel_failed";
      const status = errCode === "forbidden" ? 403 : errCode === "not_found" ? 404 : 400;
      const safeError = errCode === "forbidden" || errCode === "not_found"
        ? errCode
        : stripSecretsFromTransferText(errCode, 160) || "cancel_failed";
      return { status, body: { ok: false, error: safeError } };
    }
    void this.broadcast();
    return { status: 200, body: { ok: true } };
  }

  /**
   * Subscribe a live event sink and push an initial snapshot. Returns an unsubscribe function, or
   * null (nothing subscribed, nothing read) when the role may not view transfers.
   */
  subscribe(role: BrowserRole, sink: TransferEventSink): (() => void) | null {
    if (this.closed || !roleCan(role, "viewTransfers") || !this.deps.listTransfers) return null;
    this.sinks.add(sink);
    void this.pushTo(sink);
    return () => {
      this.sinks.delete(sink);
      this.syncTimer();
    };
  }

  get subscriberCount(): number {
    return this.sinks.size;
  }

  /** Push a fresh snapshot to every subscriber. Reads nothing when nobody is subscribed. */
  async broadcast(): Promise<void> {
    if (this.closed || !this.deps.listTransfers) return;
    if (this.inFlight) {
      this.queued = true;
      return;
    }
    if (!this.liveSinks().length) {
      this.hasActive = false;
      this.syncTimer();
      return;
    }
    this.inFlight = true;
    try {
      const list = sanitizeTransfers(await this.deps.listTransfers());
      if (this.closed) return;
      this.hasActive = list.some((t) => ACTIVE_TRANSFER_STATUSES.has(t.status));
      for (const s of this.liveSinks()) s.write("transfers", list);
      this.syncTimer();
    } catch {
      // Best-effort push.
    } finally {
      this.inFlight = false;
      if (this.queued && !this.closed) {
        this.queued = false;
        void this.broadcast();
      }
    }
  }

  close(): void {
    this.closed = true;
    this.sinks.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.hasActive = false;
    this.queued = false;
  }

  private liveSinks(): TransferEventSink[] {
    for (const s of this.sinks) if (s.ended) this.sinks.delete(s);
    return [...this.sinks];
  }

  private async pushTo(sink: TransferEventSink): Promise<void> {
    if (this.closed || !this.deps.listTransfers) return;
    try {
      const list = sanitizeTransfers(await this.deps.listTransfers());
      if (this.closed || sink.ended || !this.sinks.has(sink)) return;
      sink.write("transfers", list);
      this.hasActive = list.some((t) => ACTIVE_TRANSFER_STATUSES.has(t.status));
      this.syncTimer();
    } catch {
      // Best-effort snapshot; the next poll or change event retries.
    }
  }

  private syncTimer(): void {
    const shouldPoll = !this.closed && Boolean(this.deps.listTransfers) && this.hasActive && this.liveSinks().length > 0;
    if (shouldPoll && !this.timer) {
      this.timer = setInterval(() => { void this.broadcast(); }, Math.max(20, this.pollMs));
      this.timer.unref?.();
    } else if (!shouldPoll && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/** Permissions this module needs; for callers that gate before reading request bodies. */
export const TRANSFER_PERMISSIONS: Readonly<Record<"list" | "upload" | "cancel", BrowserPermission>> = Object.freeze({
  list: "viewTransfers",
  upload: "upload",
  cancel: "cancelTransfer",
});

export function stripSecretsFromTransferText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(/\b(?:https?|file):\/\/\S+/gi, "")
    .replace(/[A-Za-z]:\\[^\s"']+/g, "")
    .replace(/(?:^|\s)\/(?:[^\s/]+\/)+[^\s"']*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, max) : undefined;
}

/** Copy only safe contract fields of WebShareTransfer entries so URLs, cookies, and local paths can never leak. */
export function sanitizeTransfers(list: unknown): WebShareTransfer[] {
  const out: WebShareTransfer[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(list) ? list.slice(0, 100) : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || !TRANSFER_ID_RE.test(t.id) || seen.has(t.id)) continue;
    if (typeof t.status !== "string" || !TRANSFER_STATUSES.has(t.status as WebShareTransferStatus)) continue;
    seen.add(t.id);
    const rawFile = typeof t.filename === "string" ? path.posix.basename(t.filename.replace(/\\/g, "/")) : "";
    const filename = stripSecretsFromTransferText(rawFile, MAX_UPLOAD_FILENAME_LENGTH) || "Transfer";
    const rawTitle = typeof t.title === "string" ? path.posix.basename(t.title.replace(/\\/g, "/")) : "";
    const title = stripSecretsFromTransferText(rawTitle, 300) || filename;
    const kind = typeof t.kind === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(t.kind) ? t.kind : "copyurl";
    const remote = t.remote === true;
    const item: WebShareTransfer = {
      id: t.id,
      title,
      filename,
      kind,
      status: t.status as WebShareTransferStatus,
      canCancel: t.canCancel === true && !remote,
    };
    if (typeof t.pct === "number" && Number.isFinite(t.pct) && t.pct >= 0) {
      item.pct = Math.round(Math.min(100, t.pct) * 10) / 10;
    }
    if (typeof t.bytes === "number" && Number.isFinite(t.bytes) && t.bytes >= 0) {
      item.bytes = Math.floor(t.bytes);
    }
    if (typeof t.totalBytes === "number" && Number.isFinite(t.totalBytes) && t.totalBytes > 0) {
      item.totalBytes = Math.floor(t.totalBytes);
    }
    if (typeof t.speed === "number" && Number.isFinite(t.speed) && t.speed >= 0) {
      item.speed = Math.round(t.speed);
    }
    if (t.eta === null) {
      item.eta = null;
    } else if (typeof t.eta === "number" && Number.isFinite(t.eta) && t.eta >= 0) {
      item.eta = Math.round(t.eta);
    }
    if (typeof t.exact === "boolean") item.exact = t.exact;
    const stage = stripSecretsFromTransferText(t.stage, 120);
    if (stage) item.stage = stage;
    const log = stripSecretsFromTransferText(t.log, 160);
    if (log) item.log = log;
    if (remote) item.remote = true;
    const deviceName = stripSecretsFromTransferText(t.deviceName, 80);
    if (deviceName) item.deviceName = deviceName;
    out.push(item);
  }
  return out;
}

/** Validate POST /api/transfers/url body. */
export function parseUploadUrlRequest(
  body: unknown,
): { ok: true; req: WebShareUploadUrlRequest } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "bad_request" };
  }
  const b = body as Record<string, unknown>;
  if (typeof b.url !== "string") return { ok: false, error: "invalid_url" };
  if (/[\u0000-\u001f\u007f]/.test(b.url)) return { ok: false, error: "invalid_url" };
  const url = b.url.trim();
  if (!url || url.length > MAX_UPLOAD_URL_LENGTH || !/^https?:\/\//i.test(url)) {
    return { ok: false, error: "invalid_url" };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if ((parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") || !parsedUrl.hostname) {
    return { ok: false, error: "invalid_url" };
  }

  let filename: string | undefined;
  if (b.filename !== undefined) {
    if (typeof b.filename !== "string") return { ok: false, error: "invalid_filename" };
    if (/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(b.filename)) {
      return { ok: false, error: "invalid_filename" };
    }
    const trimmed = b.filename.trim();
    if (trimmed) {
      if (
        trimmed.length > MAX_UPLOAD_FILENAME_LENGTH ||
        trimmed.includes("/") ||
        trimmed.includes("\\") ||
        trimmed.includes("..") ||
        trimmed.includes(":") ||
        trimmed.startsWith(".")
      ) {
        return { ok: false, error: "invalid_filename" };
      }
      const ext = path.posix.extname(trimmed).toLowerCase();
      const stem = trimmed.slice(0, trimmed.length - ext.length).trim();
      if (!UPLOAD_VIDEO_EXTS.has(ext) || !stem) {
        return { ok: false, error: "invalid_filename" };
      }
      filename = trimmed;
    }
  }

  if (b.deepClean !== undefined && typeof b.deepClean !== "boolean") {
    return { ok: false, error: "bad_request" };
  }

  return {
    ok: true,
    req: {
      url,
      ...(filename ? { filename } : {}),
      ...(b.deepClean === true ? { deepClean: true } : {}),
    },
  };
}
