// The only browser entry point on the host. Uses a narrow catalog, never the paired-device handlers.
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  ASSET_CACHE_CONTROL, IMAGE_CACHE_CONTROL, parseByteRange, resolveStaticPath, sendCacheable, sendJson, setSecurityHeaders, WEB_SHARE_CSP,
} from "./web-share-http";
import { WebShareViewerService, ViewerApiError, type WebShareViewerDownload, type WebShareViewerServiceOptions } from "./web-share-viewer";
import {
  checkViewerRequestShape, matchViewerRoute, roleCan, validateViewerSession,
  VIEWER_COPY_URL_MAX_BODY_BYTES, VIEWER_MAX_BODY_BYTES,
} from "./web-share-viewer-policy";
import { WebSharePlaybackAdmission, type PlaybackRange } from "./web-share-playback-admission";
import { deliverPlaybackRange, PlaybackWorkLimiter } from "./web-share-playback-stream";
import type { PlaybackLimiters } from "./web-share-playback-bandwidth";
import { isWebShareProfiling, profileEvent } from "./web-share-profile";
import { parseCustomBitrateMbps } from "./web-share-hls-playlist";
import { holdDownloadsForPlayback, prioritizePlayback } from "./playback-bandwidth";

type ViewerProgressStatus = "playing" | "paused" | "ended";
const isProgressStatus = (status: unknown): status is ViewerProgressStatus =>
  status === "playing" || status === "paused" || status === "ended";

interface Options extends WebShareViewerServiceOptions {
  key: string;
  pagesDir: string;
  limiters: PlaybackLimiters;
  cancelClient(id: string): void;
  /** A token was released: the host may keep a preload-sized pipeline briefly for the same viewer's Play. */
  handOffClient?(id: string, owner: string): void;
  onViewerProgress?(id: string, token: string, position: number, duration: number | undefined, status: ViewerProgressStatus, stop: boolean): void;
  onViewerPlayed?(id: string): void;
  onViewerEnd?(id: string, token: string): void;
  port?: number;
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".png": "image/png", ".ttf": "font/ttf", ".webmanifest": "application/manifest+json",
};
const skew = 30_000;
const MAX_USED_PROOFS = 10_000;
function parseJson(raw: Buffer): any {
  try { return JSON.parse(raw.toString()); } catch { throw new ViewerApiError(400, "bad_request"); }
}
const digest = (body: Buffer) => crypto.createHash("sha256").update(body).digest("hex");

/** `--profile-web-share`: one line per media response. HLS waits (`readyMs`) are mostly segment production. */
function profileDelivery(kind: string, hlsPath: string | undefined, requestedAt: number, readyMs: number) {
  const segment = hlsPath ? /\/(\d{1,6})\.m4s$/.exec(hlsPath) : null;
  const part = kind !== "hls" ? kind : segment ? "segment" : hlsPath?.endsWith("init.mp4") ? "init" : "playlist";
  return (stats: import("./web-share-playback-stream").DeliveryStats) => {
    const totalMs = performance.now() - requestedAt;
    const sendMs = stats.sendMs;
    profileEvent("send", {
      kind: part,
      index: segment ? Number(segment[1]) : undefined,
      outcome: stats.outcome,
      mib: stats.bytes / 1048576,
      readyMs, sendMs, limiterMs: stats.limiterMs, totalMs,
      // Rate while the response body was being written (includes waiting on a segment still being produced).
      sendMbps: sendMs > 0 ? (stats.bytes * 8) / sendMs / 1000 : undefined,
    });
  };
}

/** An attachment name for old and new browsers (RFC 6266). */
function attachment(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(Buffer.from(filename).toString()).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const size = Number(req.headers["content-length"] || 0);
  if (!Number.isSafeInteger(size) || size < 0 || size > max || req.headers["transfer-encoding"]) {
    throw new ViewerApiError(400, "bad_request");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function listenViewer(opts: Options) {
  if (!/^[!-~]{32,}$/.test(opts.key)) throw new Error("Missing Web Share service key");
  const { catalog } = opts;
  const service = new WebShareViewerService(opts);
  const admission = new WebSharePlaybackAdmission({ newId: () => crypto.randomBytes(24).toString("base64url"), maxRangesPerPlayback: 5 });
  const probes = new PlaybackWorkLimiter({ perKey: 3, total: 6 });
  const downloadSlots = new PlaybackWorkLimiter({ perKey: 2, total: 4 });
  /** Running downloads and the session each belongs to. */
  const downloads = new Map<AbortController, string>();
  const active = new Map<string, string>();
  const completed = new Set<string>();
  const played = new Set<string>();
  const latestReport = new Map<string, number>();
  const buffering = new Map<string, NodeJS.Timeout>();
  function releaseDownloadHold(playbackId: string): void {
    const timer = buffering.get(playbackId);
    if (!timer) return;
    clearTimeout(timer);
    buffering.delete(playbackId);
    holdDownloadsForPlayback(timer, false);
  }
  function updateDownloadHold(playbackId: string, waiting: boolean): void {
    releaseDownloadHold(playbackId);
    if (!waiting) return;
    // An open media response can outlive browser status reports. Expire the hold independently.
    const expiry = setTimeout(() => releaseDownloadHold(playbackId), admission.leaseMs);
    expiry.unref();
    buffering.set(playbackId, expiry);
    holdDownloadsForPlayback(expiry, true);
  }
  admission.onPlaybackEnd(({ playbackId, movieId, sessionId: owner, reason }) => {
    releaseDownloadHold(playbackId);
    played.delete(playbackId);
    latestReport.delete(playbackId);
    completed.delete(playbackId);
    active.delete(playbackId);
    opts.onViewerEnd?.(movieId, playbackId);
    // An explicit release may be the detail-page preload giving way to Play: the host keeps a
    // short pipeline for the same viewer session's next token (it decides which ones qualify).
    if (reason === "released" && owner && opts.handOffClient) opts.handOffClient(playbackId, owner);
    else opts.cancelClient(playbackId);
  });
  const used = new Map<string, number>();
  const revoked = new Map<string, number>();
  let cutoff = 0;
  let closed = false;
  const sweep = setInterval(() => {
    for (const map of [used, revoked]) for (const [k, until] of map) if (until < Date.now()) map.delete(k);
  }, skew);
  sweep.unref();

  /** Sends a smaller copy as a file. Browsers continue a paused download with Range and If-Range. */
  async function sendDownload(req: http.IncomingMessage, res: http.ServerResponse, sid: string, source: WebShareViewerDownload): Promise<"sent" | "busy" | "failed"> {
    const etag = `"${crypto.createHash("sha256").update(source.version).digest("base64url").slice(0, 27)}"`;
    const ifRange = req.headers["if-range"];
    const span = parseByteRange(ifRange === undefined || ifRange === etag ? req.headers.range : undefined, source.size);
    res.setHeader("Accept-Ranges", "bytes");
    if (span.type === "unsatisfiable") {
      res.writeHead(416, { "Content-Range": "bytes */" + source.size }).end();
      return "sent";
    }
    const { start, end } = span.type === "partial" ? span : { start: 0, end: source.size - 1 };
    const status = span.type === "partial" ? 206 : 200;
    const headers = {
      "Content-Type": source.contentType, "Content-Length": end - start + 1, ETag: etag,
      "Content-Disposition": attachment(source.filename),
      ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${source.size}` } : {}),
    };
    if (req.method === "HEAD") {
      res.writeHead(status, headers).end();
      return "sent";
    }
    const leave = downloadSlots.tryEnter(sid);
    if (!leave) return "busy";
    const control = new AbortController();
    downloads.set(control, sid);
    try {
      const outcome = await deliverPlaybackRange({
        range: {
          playbackId: "", signal: control.signal, close: () => control.abort(),
          addSourceBytes: (n) => admission.addSourceBytes(n), addDeliveredBytes() {},
        },
        destination: res,
        limiters: opts.limiters,
        async open(signal) {
          const stream = await source.createStream(start, end, signal);
          if (!res.destroyed) res.writeHead(status, headers);
          // A player that is waiting for data goes first.
          const web = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
          return Readable.fromWeb(prioritizePlayback(web, signal) as NodeReadableStream<Uint8Array>);
        },
      });
      return outcome === "failed" ? "failed" : "sent";
    } finally {
      downloads.delete(control);
      leave();
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    setSecurityHeaders(res);
    res.setHeader("Cache-Control", "no-store");
    const fail = (status: number, error: string) => sendJson(res, status, { ok: false, error });
    const deny = () => fail(403, "forbidden");
    const missing = () => fail(404, "not_found");
    const busy = (retryAfterSec = 1) => {
      res.setHeader("Retry-After", retryAfterSec);
      sendJson(res, 429, { ok: false, error: "busy", retryAfterSec });
    };
    const h = req.headers;
    const method = req.method || "";
    const target = req.url || "";
    if (closed || req.socket.remoteAddress !== "127.0.0.1" || h.host !== "127.0.0.1:" + req.socket.localPort ||
        h.cookie || h.authorization || h.origin || Object.keys(req.headersDistinct).some(k => k.startsWith("x-lumex-") && req.headersDistinct[k]!.length !== 1)) return deny();
    const header = (name: string) => String(h["x-lumex-gateway-" + name] || "");
    const time = Number(header("time"));
    const proof = header("proof");
    if (!Number.isSafeInteger(time) || Math.abs(Date.now() - time) > skew || !/^[\w-]{43}$/.test(proof)) return deny();
    const valid = (parts: string[]) => {
      const expected = crypto.createHmac("sha256", opts.key).update(parts.join("\n")).digest("base64url");
      return crypto.timingSafeEqual(Buffer.from(proof), Buffer.from(expected)) && Math.abs(Date.now() - time) <= skew;
    };
    if (method === "POST" && target === "/__gateway/revoke") {
      const raw = await readBody(req, 32768);
      if (!valid(["lumex-gateway-revoke-v1", String(time), digest(raw)])) return deny();
      const notice = parseJson(raw);
      if (notice.all === true) cutoff = Math.max(cutoff, time);
      const ids = notice.all === true ? [...active.values(), ...downloads.values()] : notice.sessionIds;
      if (!Array.isArray(ids) || !ids.every(id => /^[a-f0-9]{32}$/.test(id))) return deny();
      for (const id of ids) {
        revoked.set(id, Date.now() + skew * 2);
        admission.revokeSession(id);
        for (const [download, owner] of downloads) if (owner === id) download.abort();
      }
      res.writeHead(204).end();
      return;
    }
    const match = matchViewerRoute(method, target);
    if (!match.ok) return fail(match.status, match.error);
    const r = match.route;
    const shape = checkViewerRequestShape(r, h);
    if (!shape.ok) return fail(shape.status, "bad_request");
    const raw = await readBody(req, r.kind === "copyUrl" ? VIEWER_COPY_URL_MAX_BODY_BYTES : VIEWER_MAX_BODY_BYTES);
    const sid = header("session");
    const signed = ["lumex-gateway-v1", method, target, sid, header("profile"), header("role"), header("expires"), String(time)];
    if (method === "POST") signed.push(header("nonce"), digest(raw));
    if (!valid(signed) || time <= cutoff || revoked.has(sid) || closed) return deny();
    const session = validateViewerSession({ sessionId: sid, profileId: header("profile"), role: header("role"), expiresAtMs: Number(header("expires")) }, Date.now());
    if (!session || (r.permission && !roleCan(session.role, r.permission))) return deny();
    if (method === "POST") {
      if (used.size >= MAX_USED_PROOFS) {
        for (const [k, until] of used) if (until < Date.now()) used.delete(k);
      }
      if (!/^[a-f0-9]{32}$/.test(header("nonce")) || used.has(proof) || used.size >= MAX_USED_PROOFS) return deny();
      used.set(proof, time + skew);
    }
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    res.setTimeout(120_000, () => res.destroy());
    const id = r.movieId || "";
    if (id && !catalog.isShared(id)) return missing();
    const json = (value: unknown) => sendJson(res, 200, value);
    const bytes = (type: string, data: Buffer) => {
      res.writeHead(200, { "Content-Type": type, "Content-Length": data.length });
      res.end(data);
    };
    switch (r.kind) {
      case "page":
      case "asset": {
        const file = resolveStaticPath(opts.pagesDir, r.asset ? "assets/" + r.asset : r.page + ".html");
        if (!file || !types[path.extname(file)]) return missing();
        if (r.page === "player") {
          res.setHeader("X-Frame-Options", "SAMEORIGIN");
          res.setHeader("Content-Security-Policy", WEB_SHARE_CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
        }
        const data = await fs.readFile(file);
        const type = types[path.extname(file)];
        return r.kind === "asset" ? sendCacheable(req, res, type, data, ASSET_CACHE_CONTROL) : bytes(type, data);
      }
      case "session": return deny(); // Gateway owns the browser cookie and CSRF challenge.
      case "library": return json(await service.library(session));
      case "favorite":
      case "watchlist": return json(await service.setListMembership(session, r.kind, parseJson(raw)));
      case "prefetch": return json(service.prefetch(session, parseJson(raw)));
      case "copyUrl": {
        const result = service.copyUrl(session, parseJson(raw));
        return result.ok ? json(result) : sendJson(res, 400, result);
      }
      case "tracks": {
        const done = probes.tryEnter(sid);
        if (!done) return busy();
        try { return json(await service.saveTracks(session, parseJson(raw), { signal: abort.signal })); }
        finally { done(); }
      }
      case "movie": {
        const done = probes.tryEnter(sid);
        if (!done) return busy();
        try { return json(await service.movieInfo(session, id, { signal: abort.signal })); }
        finally { done(); }
      }
      case "poster":
      case "art": {
        const image = await (r.kind === "poster" ? catalog.openPoster(id) : catalog.openArt(id, r.artKind!));
        return image ? sendCacheable(req, res, image.contentType, image.data, IMAGE_CACHE_CONTROL) : missing();
      }
      case "download": {
        const source = await catalog.openCopy(id, r.copy!);
        if (!source || abort.signal.aborted || revoked.has(sid) || time <= cutoff) return missing();
        const sent = await sendDownload(req, res, sid, source);
        if (sent === "busy") return busy(30);
        if (sent === "failed" && !res.destroyed) fail(503, "unavailable");
        return;
      }
      case "stream": {
        if (!await catalog.isMoviePlayable(id) || abort.signal.aborted || revoked.has(sid) || time <= cutoff) return missing();
        const result = admission.tryAcquire(session, id, false);
        if (!result.ok) return result.error === "busy" ? busy(result.retryAfterSec) : deny();
        active.set(result.playbackId, sid);
        return json({ token: result.playbackId, idleTimeoutSec: admission.leaseMs / 1000 });
      }
      case "lease": {
        const body = parseJson(raw);
        if (typeof body?.token !== "string" || typeof body.stop !== "boolean") return fail(400, "bad_request");
        const { positionSec, durationSec, status, reportSeq } = body;
        if (status !== undefined && status !== "buffering" && !isProgressStatus(status)) return fail(400, "bad_request");
        if (reportSeq !== undefined && (status === undefined || !Number.isSafeInteger(reportSeq) || reportSeq <= 0)) {
          return fail(400, "bad_request");
        }
        if (positionSec !== undefined && (!isProgressStatus(status) ||
            !Number.isFinite(positionSec) || positionSec <= 0 || positionSec > 604800 ||
            !Number.isFinite(durationSec) || durationSec < 0 || durationSec > 604800)) return fail(400, "bad_request");
        const lease = admission.renew(session, body.token);
        if (!lease.ok) return deny();
        // Only the player keeps a lease alive; a movie page or Home preload just releases its token.
        if (!body.stop) admission.markPlayerStarted(lease.playbackId);
        try {
          if (status === undefined) return json({ ok: true });
          if (!catalog.isShared(lease.movieId)) {
            admission.release(sid, body.token);
            return missing();
          }
          if (status === "playing" && !played.has(lease.playbackId)) {
            opts.onViewerPlayed?.(lease.movieId);
            played.add(lease.playbackId);
          }
          // A delayed buffering report must not undo playback recovery or a pause.
          if (reportSeq !== undefined) {
            if (reportSeq <= (latestReport.get(lease.playbackId) ?? 0)) return json({ ok: true });
            latestReport.set(lease.playbackId, reportSeq);
          }
          updateDownloadHold(lease.playbackId, !body.stop && status === "buffering");
          if (!isProgressStatus(status)) return json({ ok: true });
          admission.recordDelivery(lease.playbackId, {
            ...(positionSec !== undefined ? { positionSec, ...(durationSec > 0 ? { durationSec } : {}) } : {}),
            status,
          });
          // Ended, pagehide and Stop may all report the same completion.
          if (status !== "ended") completed.delete(lease.playbackId);
          if (positionSec !== undefined && !completed.has(lease.playbackId)) {
            opts.onViewerProgress?.(lease.movieId, lease.playbackId, positionSec, durationSec || undefined, status, body.stop);
            if (status === "ended") completed.add(lease.playbackId);
          }
          return json({ ok: true });
        } finally {
          if (body.stop) admission.release(sid, body.token);
        }
      }
    }

    const token = r.streamToken!;
    const lease = admission.renew(session, token, id);
    if (!lease.ok) return deny();
    const direct = r.kind === "media" || r.kind === "file";
    if (r.kind === "hls") {
      const quality = r.query.get("quality");
      const video = r.query.get("video");
      const audio = r.query.get("audio");
      const transcode = video === "h264" || quality === "720p" || quality === "1080p" || parseCustomBitrateMbps(quality) !== null;
      // Among HLS requests only the master playlist may give the transcode slot back.
      // Variant and segment requests only upgrade, so adaptive switching cannot thrash the slot.
      if (transcode || r.hlsPath === "master.m3u8") {
        const change = admission.setTranscode(session, token, transcode);
        if (!change.ok) return change.error === "busy" ? busy(change.retryAfterSec) : deny();
      }
      const variantAudio = r.hlsPath?.match(/^a\d+-(copy|aac|flac)\//)?.[1];
      admission.recordDelivery(token, {
        delivery: transcode ? "transcode" : "remux",
        ...(quality ? { quality } : (!transcode ? { quality: "original" } : {})),
        ...(video === "h264" ? { videoCodec: "H.264" } : {}),
        ...((variantAudio || audio) ? { audioFormat: (variantAudio || audio || "").toUpperCase() } : {}),
      });
    }
    let range: PlaybackRange | null = null;
    const openRange = (): boolean => {
      const opened = admission.openRange(session, token, id);
      if (!opened.ok) {
        if (opened.error === "busy") busy(opened.retryAfterSec); else deny();
        return false;
      }
      range = opened.range;
      res.once("close", () => opened.range.close());
      return true;
    };
    let requestedAt = performance.now();
    let readyMs = 0;
    try {
      let open: (signal: AbortSignal) => Readable | Promise<Readable>;
      let limiters: PlaybackLimiters = { egress: opts.limiters.egress };
      let meterSource = false;
      if (direct) {
        const source = await (r.kind === "file" ? catalog.openOriginal(id) : catalog.openMedia(id));
        if (!source || !catalog.isShared(id)) return missing();
        const span = parseByteRange(h.range, source.size);
        res.setHeader("Accept-Ranges", "bytes");
        if (span.type === "unsatisfiable") {
          res.writeHead(416, { "Content-Range": "bytes */" + source.size }).end();
          return;
        }
        const { start, end } = span.type === "partial" ? span : { start: 0, end: source.size - 1 };
        if (span.type === "partial") {
          res.statusCode = 206;
          res.setHeader("Content-Range", `bytes ${start}-${end}/${source.size}`);
        }
        // A metadata-only HEAD must never evict a range the player is still reading.
        if (method === "HEAD" || source.size === 0) {
          res.writeHead(res.statusCode, { "Content-Length": end - start + 1, "Content-Type": source.contentType }).end();
          return;
        }
        // Local files do not draw on the Drive source budget; only egress applies.
        if (!source.local) {
          limiters = opts.limiters;
          meterSource = true;
        }
        if (!openRange()) return;
        // A direct quality switch reuses the lease without requesting another HLS master.
        // Only a valid media GET commits the switch, never a HEAD or rejected range.
        if (lease.transcode) {
          opts.cancelClient(token);
          admission.setTranscode(session, token, false);
        }
        admission.recordDelivery(token, { delivery: "direct", quality: "original" });
        admission.markPlayerStarted(token); // Preloads are HLS only.
        open = async (signal) => {
          const stream = await source.createStream(start, end, signal);
          if (!res.destroyed) {
            res.setHeader("Content-Type", source.contentType);
            res.setHeader("Content-Length", end - start + 1);
          }
          return stream;
        };
      } else {
        if (!openRange()) return;
        requestedAt = performance.now();
        const call = { signal: range!.signal, client: token, owner: sid };
        const subPage = r.kind === "subs" ? r.query.get("page") : null;
        const result = r.kind === "hls"
          ? await catalog.streaming.hls(id, r.hlsPath!, new URLSearchParams([...r.query]), call)
          : await catalog.streaming.subtitle(id, r.trackId!, {
            ...call,
            subtitleFormat: r.subtitleFormat ?? "vtt",
            ...(subPage !== null ? { subtitlePage: Number(subPage) } : {}),
          });
        if (!result) return missing();
        if (call.signal.aborted || !catalog.isShared(id)) {
          if (!Buffer.isBuffer(result.body)) result.body.destroy();
          return missing();
        }
        res.setHeader("Content-Type", result.contentType);
        if (Buffer.isBuffer(result.body)) res.setHeader("Content-Length", result.body.length);
        open = () => Buffer.isBuffer(result.body) ? Readable.from([result.body]) : result.body;
        readyMs = performance.now() - requestedAt;
      }
      if (!range) return missing();
      const onDone = isWebShareProfiling() ? profileDelivery(r.kind, r.hlsPath, requestedAt, readyMs) : undefined;
      const outcome = await deliverPlaybackRange({ range, destination: res, open, limiters, meterSource, ...(onDone ? { onDone } : {}) });
      if (outcome === "failed" && !res.destroyed) fail(503, "unavailable");
    } finally { (range as PlaybackRange | null)?.close(); }
  }

  const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 15000 }, (req, res) => {
    void handle(req, res).catch(err => {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (err instanceof ViewerApiError) return sendJson(res, err.status, { ok: false, error: err.code });
      sendJson(res, 503, { ok: false, error: "unavailable" });
    });
  });
  server.maxConnections = 256;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 47102, "127.0.0.1", resolve);
  }).catch(err => { clearInterval(sweep); throw err; });
  return {
    port: (server.address() as import("node:net").AddressInfo).port,
    /** Drive bytes read by HLS inputs, which are not tied to one response. */
    recordSourceBytes: (n: number) => admission.addSourceBytes(n),
    stats: () => admission.stats(),
    snapshot: () => admission.snapshot(),
    stopPlayback: (playbackId: string) => admission.stopPlayback(playbackId),
    close() {
      closed = true;
      clearInterval(sweep);
      admission.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
