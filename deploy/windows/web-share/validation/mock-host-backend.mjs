#!/usr/bin/env node
/**
 * Mock Lumex Desktop playback listener for Phase 2 Windows hosting offline validation.
 * Binds strictly to loopback (default 127.0.0.1:47102) and requires the separate
 * Gateway -> Lumex service key (`X-Lumex-Service-Key`).
 */
import crypto from "node:crypto";
import http from "node:http";
import { fileURLToPath } from "node:url";

const SAMPLE_MEDIA = Buffer.from(
  "LUMEX-OFFLINE-MEDIA-FIXTURE-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-END",
  "utf8",
);

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

function parseSingleRange(rangeHeader, totalSize) {
  if (!rangeHeader) return { kind: "full" };
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (!match[1] && !match[2])) return { kind: "full" };
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || totalSize <= 0) {
      return { kind: "unsatisfiable" };
    }
    return { kind: "partial", start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start >= totalSize) {
    return { kind: "unsatisfiable" };
  }
  const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
  if (!Number.isSafeInteger(end) || end < start) return { kind: "full" };
  return { kind: "partial", start, end };
}

export function createMockHostBackend({
  host = "127.0.0.1",
  port = 47102,
  serviceKey,
} = {}) {
  if (!serviceKey || serviceKey.length < 16) {
    throw new Error("createMockHostBackend requires a non-empty serviceKey (min 16 chars)");
  }

  let offline = false;
  const receivedRequests = [];
  let mediaStreamStarts = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://${host}:${port}`);
    const record = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      headers: { ...req.headers },
      remoteAddress: req.socket.remoteAddress,
    };
    receivedRequests.push(record);

    if (offline) {
      return sendJson(res, 503, { ok: false, error: "unavailable" });
    }

    // 1. Require dedicated Gateway -> Lumex service credential (loopback alone is insufficient).
    const providedKey = req.headers["x-lumex-service-key"];
    if (typeof providedKey !== "string" || !timingSafeEqualStr(providedKey, serviceKey)) {
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }

    // 2. Reject leaked browser credentials or edge keys (gateway must never forward them).
    for (const forbidden of ["cookie", "authorization", "x-lumex-edge-key", "x-lumex-csrf"]) {
      if (req.headers[forbidden] !== undefined) {
        return sendJson(res, 400, {
          ok: false,
          error: "bad_request",
          detail: `forbidden_forwarded_header:${forbidden}`,
        });
      }
    }

    // 3. Require authenticated viewer session context headers from gateway.
    const sessionId = req.headers["x-lumex-session-id"];
    const profileId = req.headers["x-lumex-profile-id"];
    const role = req.headers["x-lumex-role"];
    const expiresAt = Number(req.headers["x-lumex-session-expires"]);
    if (!sessionId || profileId !== "shared" || role !== "viewer" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return sendJson(res, 401, { ok: false, error: "unauthenticated" });
    }

    if (req.method === "GET" && url.pathname === "/") {
      const html = "<!doctype html><html><body>Lumex Web Share Shell</body></html>";
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(Buffer.byteLength(html)),
      });
      return res.end(html);
    }

    if (req.method === "GET" && url.pathname === "/player") {
      const html = "<!doctype html><html><body>Lumex Embedded Player</body></html>";
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Length": String(Buffer.byteLength(html)),
      });
      return res.end(html);
    }

    if (req.method === "GET" && url.pathname === "/assets/app.js") {
      const known = req.headers["if-none-match"] === '"v1"';
      res.writeHead(known ? 304 : 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, no-cache", ETag: '"v1"' });
      return res.end(known ? undefined : "// player file\n".repeat(200));
    }

    if (req.method === "GET" && url.pathname === "/api/library") {
      return sendJson(res, 200, {
        movies: [
          {
            id: "fixture-movie-1",
            title: "Offline Staging Fixture",
            overview: "Long enough to be compressed. ".repeat(20),
            year: 2026,
            playable: true,
            delivery: "original",
            favorite: false,
            inWatchlist: false,
          },
        ],
        watchlist: [],
      });
    }

    if (req.method === "POST" && (url.pathname === "/api/favorite" || url.pathname === "/api/watchlist")) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (typeof parsed.movieId !== "string" || typeof parsed.on !== "boolean") {
            return sendJson(res, 400, { ok: false, error: "bad_request" });
          }
          return sendJson(res, 200, { ok: true, movieId: parsed.movieId, on: parsed.on });
        } catch {
          return sendJson(res, 400, { ok: false, error: "bad_request" });
        }
      });
      return;
    }

    const mediaMatch = /^\/s\/([A-Za-z0-9_-]{16,128})\/(media|file)\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
    if ((req.method === "GET" || req.method === "HEAD") && mediaMatch) {
      const range = parseSingleRange(req.headers.range, SAMPLE_MEDIA.length);
      if (range.kind === "unsatisfiable") {
        res.writeHead(416, {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${SAMPLE_MEDIA.length}`,
          "Cache-Control": "no-store",
          "Content-Length": "0",
        });
        return res.end();
      }
      if (req.method === "HEAD") {
        // HEAD must never start a playback stream.
        const len = range.kind === "partial" ? range.end - range.start + 1 : SAMPLE_MEDIA.length;
        const headers = {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "Content-Length": String(len),
        };
        if (range.kind === "partial") {
          headers["Content-Range"] = `bytes ${range.start}-${range.end}/${SAMPLE_MEDIA.length}`;
        }
        res.writeHead(range.kind === "partial" ? 206 : 200, headers);
        return res.end();
      }

      mediaStreamStarts += 1;
      if (range.kind === "partial") {
        const slice = SAMPLE_MEDIA.subarray(range.start, range.end + 1);
        res.writeHead(206, {
          "Content-Type": "video/mp4",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${range.start}-${range.end}/${SAMPLE_MEDIA.length}`,
          "Cache-Control": "no-store",
          "Content-Length": String(slice.length),
        });
        return res.end(slice);
      }

      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "Content-Length": String(SAMPLE_MEDIA.length),
      });
      return res.end(SAMPLE_MEDIA);
    }

    if (req.method === "GET" && /^\/s\/[A-Za-z0-9_-]{16,128}\/hls\/[A-Za-z0-9_-]{1,128}\/master\.m3u8$/.test(url.pathname)) {
      const playlist = "#EXTM3U\n#EXT-X-VERSION:7\n";
      res.writeHead(200, {
        "Content-Type": "application/vnd.apple.mpegurl",
        "Cache-Control": "no-store",
        "Content-Length": String(Buffer.byteLength(playlist)),
      });
      return res.end(playlist);
    }

    if (req.method === "GET" && /^\/s\/[A-Za-z0-9_-]{16,128}\/subs\/[A-Za-z0-9_-]{1,128}\/[A-Za-z0-9_-]{1,32}\.vtt$/.test(url.pathname)) {
      const vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nStaging caption\n";
      res.writeHead(200, {
        "Content-Type": "text/vtt; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(Buffer.byteLength(vtt)),
      });
      return res.end(vtt);
    }

    return sendJson(res, 404, { ok: false, error: "not_found" });
  });

  return {
    server,
    sampleMedia: SAMPLE_MEDIA,
    receivedRequests,
    getMediaStreamStarts: () => mediaStreamStarts,
    setOffline: (next) => {
      offline = Boolean(next);
    },
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const addr = server.address();
      return { host: addr.address, port: addr.port };
    },
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = process.env.LUMEX_BACKEND_HOST || "127.0.0.1";
  const port = Number(process.env.LUMEX_BACKEND_PORT || 47102);
  const serviceKey = process.env.LUMEX_BACKEND_SERVICE_KEY || "";
  if (!serviceKey) {
    console.error("LUMEX_BACKEND_SERVICE_KEY is required.");
    process.exit(1);
  }
  const backend = createMockHostBackend({ host, port, serviceKey });
  const bound = await backend.start();
  console.log(`Mock Lumex host backend listening on http://${bound.host}:${bound.port}`);
}
