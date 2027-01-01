// The only browser entry point on the host. Uses a narrow catalog, never the paired-device handlers.
import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ASSET_CACHE_CONTROL, IMAGE_CACHE_CONTROL, parseByteRange, resolveStaticPath, sendCacheable, sendJson, setSecurityHeaders, WEB_SHARE_CSP,
} from "./web-share-http";
import { WebShareViewerService, ViewerApiError, type WebShareViewerServiceOptions } from "./web-share-viewer";
import {
  checkViewerRequestShape, matchViewerRoute, roleCan, validateViewerSession,
  VIEWER_COPY_URL_MAX_BODY_BYTES, VIEWER_MAX_BODY_BYTES,
} from "./web-share-viewer-policy";
import { WebSharePlaybackAdmission, type PlaybackRange } from "./web-share-playback-admission";
import type { ConversionSlots } from "./conversion-slots";
import { deliverPlaybackRange, PlaybackWorkLimiter } from "./web-share-playback-stream";
import type { PlaybackLimiters } from "./web-share-playback-bandwidth";
import { isWebShareProfiling, profileEvent } from "./web-share-profile";
import { parseCustomBitrateMbps } from "./web-share-hls-playlist";
import { holdDownloadsForPlayback } from "./playback-bandwidth";
import { ConversionRefusedError } from "./conversion-policy";

type ViewerProgressStatus = "playing" | "paused" | "ended";
const isProgressStatus = (status: unknown): status is ViewerProgressStatus =>
  status === "playing" || status === "paused" || status === "ended";

export interface ViewerOptions extends WebShareViewerServiceOptions {
  pagesDir: string;
  limiters: PlaybackLimiters;
  /** Browser playbacks at once, and the conversion slots shared with DLNA. */
  maxStreams?: number;
  conversions?: ConversionSlots;
  cancelClient(id: string): void;
  /** A token was released: the host may keep a preload-sized pipeline briefly for the same viewer's Play. */
  handOffClient?(id: string, owner: string): void;
  onViewerProgress?(id: string, token: string, position: number, duration: number | undefined, status: ViewerProgressStatus, stop: boolean): void;
  onViewerPlayed?(id: string): void;
  onViewerEnd?(id: string, token: string): void;
}

/** One way in to the viewer, with its own loopback port and service key. */
interface ChannelState {
  key: string;
  closed: boolean;
  /** Requests signed at or before this time are refused, after a "revoke all" on this channel. */
  cutoff: number;
  /** Session of every playback that came in through this channel. */
  active: Map<string, string>;
}

export interface ViewerChannel {
  port: number;
  /** Ends the playbacks of these sessions and refuses requests already signed for them. */
  revokeSessions(ids: string[]): void;
  /** Stops listening and ends this channel's playbacks. Other channels keep playing. */
  close(): void;
}

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".png": "image/png", ".ttf": "font/ttf", ".webmanifest": "application/manifest+json",
};
const skew = 30_000;
const MAX_USED_PROOFS = 10_000;
/** Longer than a disconnected TV keeps its conversion slot (dlna-proxy.ts). */
const CONVERSION_WAIT_MS = 3500;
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

async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const size = Number(req.headers["content-length"] || 0);
  if (!Number.isSafeInteger(size) || size < 0 || size > max || req.headers["transfer-encoding"]) {
    throw new ViewerApiError(400, "bad_request");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** The viewer itself. It answers nobody until a channel is opened. */
export function createViewer(opts: ViewerOptions) {
  const { catalog } = opts;
  const service = new WebShareViewerService(opts);
  const admission = new WebSharePlaybackAdmission({ newId: () => crypto.randomBytes(24).toString("base64url"), maxRangesPerPlayback: 5,
    config: { maxStreams: opts.maxStreams }, conversions: opts.conversions });
  // Real playback took a preload's slot. The preload keeps its token, so Play can still continue it.
  admission.onConversionTaken((playbackId) => opts.cancelClient(playbackId));
  const probes = new PlaybackWorkLimiter({ perKey: 3, total: 6 });
  const channels = new Set<ChannelState>();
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
    for (const channel of channels) channel.active.delete(playbackId);
    opts.onViewerEnd?.(movieId, playbackId);
    // An explicit release may be the detail-page preload giving way to Play: the host keeps a
    // short pipeline for the same viewer session's next token (it decides which ones qualify).
    if (reason === "released" && owner && opts.handOffClient) opts.handOffClient(playbackId, owner);
    else opts.cancelClient(playbackId);
  });
  const used = new Map<string, number>();
  const revoked = new Map<string, number>();
  let closed = false;
  const sweep = setInterval(() => {
    for (const map of [used, revoked]) for (const [k, until] of map) if (until < Date.now()) map.delete(k);
  }, skew);
  sweep.unref();

  function revokeSessions(ids: Iterable<string>): void {
    for (const id of ids) {
      revoked.set(id, Date.now() + skew * 2);
      admission.revokeSession(id);
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, channel: ChannelState) {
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
    if (closed || channel.closed || req.socket.remoteAddress !== "127.0.0.1" || h.host !== "127.0.0.1:" + req.socket.localPort ||
        h.cookie || h.authorization || h.origin || Object.keys(req.headersDistinct).some(k => k.startsWith("x-lumex-") && req.headersDistinct[k]!.length !== 1)) return deny();
    const header = (name: string) => String(h["x-lumex-gateway-" + name] || "");
    const time = Number(header("time"));
    const proof = header("proof");
    if (!Number.isSafeInteger(time) || Math.abs(Date.now() - time) > skew || !/^[\w-]{43}$/.test(proof)) return deny();
    const valid = (parts: string[]) => {
      const expected = crypto.createHmac("sha256", channel.key).update(parts.join("\n")).digest("base64url");
      return crypto.timingSafeEqual(Buffer.from(proof), Buffer.from(expected)) && Math.abs(Date.now() - time) <= skew;
    };
    if (method === "POST" && target === "/__gateway/revoke") {
      const raw = await readBody(req, 32768);
      if (!valid(["lumex-gateway-revoke-v1", String(time), digest(raw)])) return deny();
      const notice = parseJson(raw);
      if (notice.all === true) channel.cutoff = Math.max(channel.cutoff, time);
      const ids = notice.all === true ? [...channel.active.values()] : notice.sessionIds;
      if (!Array.isArray(ids) || !ids.every(id => /^[a-f0-9]{32}$/.test(id))) return deny();
      revokeSessions(ids);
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
    if (!valid(signed) || time <= channel.cutoff || revoked.has(sid) || closed || channel.closed) return deny();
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
      case "stream": {
        if (!await catalog.isMoviePlayable(id) || abort.signal.aborted || revoked.has(sid) || time <= channel.cutoff || channel.closed) return missing();
        const result = admission.tryAcquire(session, id, false);
        if (!result.ok) return result.error === "busy" ? busy(result.retryAfterSec) : deny();
        channel.active.set(result.playbackId, sid);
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
      // Decided before the slot is taken. A player that continues a preload's token asks for its own playlist.
      if (r.hlsPath === "master.m3u8") {
        if (r.query.has("preload")) admission.markPreload(token);
        else admission.claim(token);
      }
      const transcode = video === "h264" || quality === "720p" || quality === "1080p" || parseCustomBitrateMbps(quality) !== null;
      // Among HLS requests only the master playlist may give the transcode slot back.
      // Variant and segment requests only upgrade, so adaptive switching cannot thrash the slot.
      if (transcode || r.hlsPath === "master.m3u8") {
        let change = admission.setTranscode(session, token, transcode, true);
        const giveUpAt = Date.now() + CONVERSION_WAIT_MS;
        while (!change.ok && change.error === "busy" && admission.isConversionSettling(token) && Date.now() < giveUpAt) {
          await sleep(50);
          if (abort.signal.aborted) return;
          change = admission.setTranscode(session, token, transcode, true);
        }
        if (!change.ok) {
          if (change.error !== "busy") return deny();
          admission.recordBusy(); // Once per request, however often it tried.
          return busy(change.retryAfterSec);
        }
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
        let result;
        try {
          result = r.kind === "hls"
          ? await catalog.streaming.hls(id, r.hlsPath!, new URLSearchParams([...r.query].filter(([key]) => key !== "preload")), call)
          : await catalog.streaming.subtitle(id, r.trackId!, {
            ...call,
            subtitleFormat: r.subtitleFormat ?? "vtt",
            ...(subPage !== null ? { subtitlePage: Number(subPage) } : {}),
          });
        } catch (error) {
          if (error instanceof ConversionRefusedError) return fail(409, "cannot_convert");
          throw error;
        }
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

  return {
    async openChannel({ key, port = 47102 }: { key: string; port?: number }): Promise<ViewerChannel> {
      if (!/^[!-~]{32,}$/.test(key)) throw new Error("Missing login gateway service key");
      const channel: ChannelState = { key, closed: false, cutoff: 0, active: new Map() };
      const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 15000 }, (req, res) => {
        void handle(req, res, channel).catch(err => {
          if (res.destroyed) return;
          if (res.headersSent) return res.destroy();
          if (err instanceof ViewerApiError) return sendJson(res, err.status, { ok: false, error: err.code });
          sendJson(res, 503, { ok: false, error: "unavailable" });
        });
      });
      server.maxConnections = 256;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      channels.add(channel);
      return {
        port: (server.address() as import("node:net").AddressInfo).port,
        revokeSessions,
        close() {
          if (channel.closed) return;
          channel.closed = true;
          revokeSessions(new Set(channel.active.values()));
          channels.delete(channel);
          server.close();
          server.closeAllConnections();
        },
      };
    },
    /** Drive bytes read by HLS inputs, which are not tied to one response. */
    recordSourceBytes: (n: number) => admission.addSourceBytes(n),
    stats: () => admission.stats(),
    setMaxStreams: (maxStreams: number) => admission.setMaxStreams(maxStreams),
    snapshot: () => admission.snapshot(),
    stopPlayback: (playbackId: string) => admission.stopPlayback(playbackId),
    /** Ends every playback. Close the channels too: this does not stop them listening. */
    close() {
      closed = true;
      clearInterval(sweep);
      admission.close();
    },
  };
}

/** A viewer with a single channel, closed together. */
export async function listenViewer({ key, port, ...options }: ViewerOptions & { key: string; port?: number }) {
  const viewer = createViewer(options);
  try {
    const channel = await viewer.openChannel({ key, port });
    return { ...viewer, port: channel.port, close() { viewer.close(); channel.close(); } };
  } catch (err) {
    viewer.close();
    throw err;
  }
}
