#!/usr/bin/env node
// Headless CPU benchmark for the Web Share HLS path (no Electron, no window, no Drive).
// A local MKV goes through WebShareHls (Matroska slicer → FFmpeg copy remux → fMP4 parser →
// session buffer) and then the bandwidth throttle. It is served over loopback HTTP to curl, as the
// gateway would read it. Reports main-process CPU seconds per GiB delivered.
//
//   npm run build:ts
//   node scripts/bench-web-share-hls.mjs <movie.mkv> [--segments N] [--mbps 300|0] [--sink] [--quality 1080p] [--sandbox]
//   node --cpu-prof --cpu-prof-dir=<dir> scripts/bench-web-share-hls.mjs <movie.mkv>
//
// --mbps 0 removes the egress cap. --sink skips HTTP and drains into memory.
// --drive reads the movie the way a Drive title is read: through Lumex's rclone playback proxy
// (openPlaybackRangeStream) and the 500 Mbps source limiter, with a fake `rclone serve http` child
// serving the file. The child's CPU is not counted, just like rclone's.
// FFmpeg CPU is not counted either (it is a child process). Without --sandbox it runs unsandboxed.
import childProcess from "node:child_process";
import os from "node:os";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const dist = path.join(appRoot, "dist", "main");
const { spawn } = childProcess;
const driveMode = process.argv.includes("--drive");
let rclone = null;
let driveTmp = null;
if (driveMode) {
  // Patch before any Lumex module loads: rclone.js spawns "rclone-fixture" through child_process.
  const config = require(path.join(dist, "config.js"));
  driveTmp = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-bench-drive-"));
  config.getDataDir = () => driveTmp;
  config.getResolvedBins = () => ({ rclone: "rclone-fixture" });
  const realSpawn = childProcess.spawn;
  const target = path.resolve(process.argv.slice(2).find((a) => !a.startsWith("--") && !/^\d+$/.test(a)) || "");
  childProcess.spawn = (cmd, a, o) => {
    if (cmd !== "rclone-fixture") return realSpawn(cmd, a, o);
    const port = a[a.indexOf("--addr") + 1].split(":").at(-1);
    return realSpawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const size = fs.statSync(${JSON.stringify(target)}).size;
      require("node:http").createServer((req, res) => {
        const m = /^bytes=(\\d+)-(\\d*)$/.exec(req.headers.range || "");
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Number(m[2]) : size - 1;
        res.writeHead(m ? 206 : 200, { "Content-Type": "video/x-matroska", "Content-Length": end - start + 1,
          "Last-Modified": "Mon, 07 Dec 2026 00:00:00 GMT", "Accept-Ranges": "bytes",
          ...(m ? { "Content-Range": "bytes " + start + "-" + end + "/" + size } : {}) });
        if (req.method === "HEAD") return res.end();
        fs.createReadStream(${JSON.stringify(target)}, { start, end, highWaterMark: 1 << 20 }).pipe(res);
      }).listen(${port}, "127.0.0.1");
    `], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  };
  rclone = require(path.join(dist, "rclone.js"));
}
const { WebShareHls } = require(path.join(dist, "web-share-hls.js"));
const { createPlaybackLimiters, throttlePlayback } = require(path.join(dist, "web-share-playback-bandwidth.js"));

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a));
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
if (!file || !fs.existsSync(file)) {
  console.error("Usage: node scripts/bench-web-share-hls.mjs <movie.mkv> [--segments N] [--mbps 300|0] [--sink]");
  process.exit(1);
}
const exe = (name) => (process.platform === "win32" ? `${name}.exe` : name);
const bin = (name) => process.env[`LUMEX_${name.toUpperCase()}_BIN`] || path.join(appRoot, "resources-bin", exe(name));
// Sandboxed GPU transcodes only run zero-copy with a warm CUDA cache, as the app has after start-up.
if (process.platform === "win32" && args.includes("--sandbox")) {
  const cuda = require(path.join(dist, "cuda-jit-cache.js"));
  if (!cuda.cudaJitCacheReady(bin("ffmpeg"))) console.error(`[bench] CUDA cache warm: ${await cuda.warmCudaJitCache(bin("ffmpeg"))}`);
}
const maxSegments = Number(opt("segments", "1000"));
const mbps = Number(opt("mbps", "300"));
const useSink = args.includes("--sink");
// --quality 1080p|720p exercises the GPU transcode path instead of the copy remux.
const quality = opt("quality", "");
const streamQuery = () => new URLSearchParams(quality ? { quality } : {});

const size = fs.statSync(file).size;
const relPath = path.basename(file);
const sourceLimiter = createPlaybackLimiters({ sourceMbps: 500 }).source;
if (driveMode) {
  const ensured = await rclone.ensureStreamServer(relPath, 300);
  if (!ensured.ok) throw new Error(`stream server: ${ensured.error}`);
}
const openPlaybackRangeStream = rclone?.openPlaybackRangeStream;
const hls = new WebShareHls({
  openSource: async (id) => {
    if (id !== "bench") return null;
    if (!driveMode) {
      return { size, name: relPath, local: true, createStream: (s, e) => fs.createReadStream(file, { start: s, end: e, highWaterMark: Number(process.env.BENCH_SRC_HWM || 1024 * 1024) }) };
    }
    // Same as openHlsSource's Drive branch plus the viewer's source limiter (web-share-host.ts).
    return { size, name: relPath, local: false, version: "bench", async createStream(s, e) {
      const bounded = e !== undefined && e < size - 1;
      if (!bounded) rclone.allowPlaybackPrefetch?.(relPath);
      const body = await openPlaybackRangeStream(relPath, s, bounded ? e : undefined, bounded ? { size, readOnlyCache: true } : { size });
      return throttlePlayback(body, { limiters: { source: sourceLimiter } });
    } };
  },
  ffmpegPath: bin("ffmpeg"),
  ffprobePath: bin("ffprobe"),
  // --sandbox uses the real media sandbox, as the app does (and, on Windows, the split GPU workers).
  ...(args.includes("--sandbox") ? {} : { launch: (command, a) => ({ command, args: a, env: process.env, cleanup() {} }) }),
});
const limiters = createPlaybackLimiters(mbps > 0 ? { aggregateMbps: mbps } : { aggregateMbps: 1e6 });

async function readAll(result) {
  if (Buffer.isBuffer(result.body)) return result.body;
  const chunks = [];
  for await (const c of result.body) chunks.push(c);
  return Buffer.concat(chunks);
}

const master = (await readAll(await hls.hls("bench", "master.m3u8", streamQuery()))).toString();
const variant = /^(a\d+-(?:copy|aac|flac)|noaudio)\/index\.m3u8(?:\?\S*)?$/m.exec(master)?.[1];
if (!variant) throw new Error("No variant in master playlist");
const playlist = (await readAll(await hls.hls("bench", `${variant}/index.m3u8`, streamQuery()))).toString();
const segments = [...playlist.matchAll(/^(\d+)\.m4s(?:\?\S*)?$/gm)].map((m) => Number(m[1])).slice(0, maxSegments);
const durations = [...playlist.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]));
await readAll(await hls.hls("bench", `${variant}/init.mp4`, streamQuery()));

async function openSegment(n) {
  const result = await hls.hls("bench", `${variant}/${n}.m4s`, streamQuery(), { client: "bench" });
  return throttlePlayback(result.body, { limiters, ...(process.env.BENCH_CHUNK ? { chunkBytes: Number(process.env.BENCH_CHUNK) } : {}) });
}

let server;
let port = 0;
if (!useSink) {
  server = http.createServer(async (req, res) => {
    const n = Number(/\/(\d+)$/.exec(req.url || "")?.[1]);
    try {
      const body = await openSegment(n);
      res.writeHead(200, { "Content-Type": "video/mp4" });
      await pipeline(body, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500).end(String(err));
      else res.destroy();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
}

function fetchWithCurl(n) {
  return new Promise((resolve, reject) => {
    const curl = spawn(process.platform === "win32" ? "curl.exe" : "curl",
      ["-s", "-o", process.platform === "win32" ? "NUL" : "/dev/null", "-w", "%{size_download}", `http://127.0.0.1:${port}/${n}`]);
    let out = "";
    curl.stdout.on("data", (d) => { out += d; });
    curl.on("error", reject);
    curl.on("close", (code) => (code === 0 ? resolve(Number(out)) : reject(new Error(`curl exited ${code}`))));
  });
}

async function drainInProcess(n) {
  let bytes = 0;
  await pipeline(await openSegment(n), new Writable({ write(c, _e, cb) { bytes += c.length; cb(); } }));
  return bytes;
}

const cpu0 = process.cpuUsage();
const t0 = performance.now();
let bytes = 0;
let mediaSec = 0;
for (const n of segments) {
  bytes += useSink ? await drainInProcess(n) : await fetchWithCurl(n);
  mediaSec += durations[n] || 0;
}
const wallMs = performance.now() - t0;
let pipeline_ = "";
try {
  const logDir = driveTmp ? path.join(driveTmp, "diagnostics") : path.join(appRoot, "..", "diagnostics");
  const lines = fs.readFileSync(path.join(logDir, "app.log"), "utf8").split("\n").filter((l) => l.includes("pipeline-start kind=session movie=bench"));
  pipeline_ = (lines.at(-1) || "").replace(/^.*encoder=/, "encoder=");
} catch { /* no log */ }
const cpu = process.cpuUsage(cpu0);
const cpuSec = (cpu.user + cpu.system) / 1e6;
const gib = bytes / 2 ** 30;
console.log(JSON.stringify({
  segments: segments.length,
  mediaSec: Math.round(mediaSec * 10) / 10,
  mib: Math.round(bytes / 2 ** 20),
  wallSec: Math.round(wallMs / 100) / 10,
  mbps: Math.round((bytes * 8) / wallMs / 1000),
  speedX: Math.round((mediaSec * 1000 / wallMs) * 100) / 100,
  cpuSec: Math.round(cpuSec * 100) / 100,
  userSec: Math.round(cpu.user / 1e4) / 100,
  systemSec: Math.round(cpu.system / 1e4) / 100,
  cpuPct: Math.round((cpuSec * 1000 / wallMs) * 100),
  cpuSecPerGiB: Math.round((cpuSec / gib) * 100) / 100,
  mode: useSink ? "sink" : "http+curl",
  source: driveMode ? "drive-proxy" : "local",
  pipeline: pipeline_,
  quality: quality || "original",
  egressCapMbps: mbps > 0 ? mbps : "none",
}));
hls.close();
server?.close();
if (rclone) {
  rclone.stopStreamServer();
  rclone.closePlaybackProxy();
  fs.rmSync(driveTmp, { recursive: true, force: true });
}
