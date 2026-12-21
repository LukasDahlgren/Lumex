#!/usr/bin/env node
// Headless start-up benchmark for Web Share with real Drive movies (no Electron, no window).
// Every sample is a fresh process, like the first Play after Lumex restarts. It reports the time from
// the master request to the first segment's first and last byte, for the host cache:
//   off    straight from Drive
//   bytes  movie bytes on disk, but inspection and init made again
//   full   inspection and init on disk too
//
//   npm run build:ts
//   node scripts/bench-web-share-start.mjs [--movies 3] [--runs 2] [--modes original,h264] [--at 0.4]
//
// It fills its own temporary cache (about 140 MB per movie from Drive) and deletes it afterwards. The
// movies come from the installed app's library list; titles are never printed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const appRoot = path.resolve(path.dirname(self), "..");
const require = createRequire(import.meta.url);
const load = (name) => require(path.join(appRoot, "dist", "main", name));
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const bin = (name) => path.join(appRoot, "resources-bin", process.platform === "win32" ? `${name}.exe` : name);
const now = () => performance.now();

async function openCache(dir) {
  const secret = await load("shared-cache.js").librarySecret();
  if (!secret) throw new Error("No encrypted library to derive the cache key from");
  return load("web-share-host-cache.js").HostCache.open(path.join(dir, "cache"), secret, 20 * 1024 ** 3);
}

/** Same steps as openHlsSource in web-share-host.ts. */
function driveOpener(movie) {
  const rclone = load("rclone.js");
  return async (start, end, signal) => {
    const serve = await rclone.ensureStreamServer("", 300);
    if (!serve.ok) throw new Error(serve.error);
    const bounded = end < movie.Size;
    if (!bounded) rclone.allowPlaybackPrefetch(movie.Path);
    return rclone.openPlaybackRangeStream(movie.Path, start, bounded ? end - 1 : undefined, { size: movie.Size, signal, ...(bounded ? { readOnlyCache: true } : {}) });
  };
}

async function child(job) {
  load("config.js").getDataDir = () => job.dir;
  const { openCachedRange } = load("web-share-host-cache.js");
  const { WebShareHls } = load("web-share-hls.js");
  const rclone = load("rclone.js");
  const cache = await openCache(job.dir);
  const { movie } = job;
  const version = cache.versionOf(movie.Path, movie.Size, movie.ModTime);
  const drive = driveOpener(movie);
  const collect = async (body) => {
    if (Buffer.isBuffer(body)) return body;
    const parts = [];
    for await (const c of body) parts.push(c);
    return Buffer.concat(parts);
  };
  try {
    if (job.step === "fill") {
      const { HostCacheFiller } = load("web-share-host-cache-fill.js");
      const filler = new HostCacheFiller(cache, {
        blocked: () => false, limiter: { take: async () => {} },
        movies: () => [{ version, name: movie.Name, size: movie.Size, resumeSec: job.resumeSec, open: drive }],
      });
      await filler.run();
      return { ...filler.status, durationKnown: true };
    }
    const cached = job.cache !== "off";
    const open = (s, e, signal) => (cached && openCachedRange(cache, version, s, e + 1, drive, signal)) || drive(s, e + 1, signal);
    const hls = new WebShareHls({
      ffmpegPath: bin("ffmpeg"), ffprobePath: bin("ffprobe"), maxConcurrentWorkers: 2, maxShortWorkers: 2,
      async openSource() {
        return {
          size: movie.Size, name: movie.Name, local: false, version: "bench", createStream: open,
          ...(job.cache === "full" ? { derived: { read: (n) => cache.readDerived(version, n), write: (n, d) => { void cache.writeDerived(version, n, d); } } } : {}),
        };
      },
    });
    // Sharing has been on for a while: rclone and the one-time encoder checks are ready.
    await rclone.ensureStreamServer("", 300);
    await new Promise((r) => setTimeout(r, 12_000));
    const query = () => new URLSearchParams(job.mode === "h264" ? { video: "h264", quality: "1080p" } : {});
    const get = async (p) => hls.hls("bench", p, query(), { client: "bench-client" });
    const t0 = now();
    const master = String(await collect((await get("master.m3u8")).body));
    const masterMs = now() - t0;
    const variant = /^([^/\s]+)\/index\.m3u8/m.exec(master)[1];
    const playlist = String(await collect((await get(`${variant}/index.m3u8`)).body));
    await collect((await get(`${variant}/init.mp4`)).body);
    let at = 0;
    let index = 0;
    for (const m of playlist.matchAll(/#EXTINF:([\d.]+),\n(\d+)\.m4s/g)) {
      if (at > job.resumeSec) break;
      index = Number(m[2]);
      at += Number(m[1]);
    }
    const body = (await get(`${variant}/${index}.m4s`)).body;
    let firstMs = 0;
    let bytes = 0;
    for await (const c of body) { firstMs ||= now() - t0; bytes += c.length; }
    const result = { masterMs, firstMs, doneMs: now() - t0, bytes };
    await new Promise((r) => setTimeout(r, 1500)); // let derived results reach the disk
    hls.close();
    return result;
  } finally {
    rclone.stopStreamServer();
    rclone.closePlaybackProxy();
  }
}

if (process.env.LUMEX_BENCH_JOB) {
  const result = await child(JSON.parse(process.env.LUMEX_BENCH_JOB)).catch((err) => ({ error: err.message }));
  process.send(result, () => process.exit(0));
} else {
  const run = (job) => new Promise((resolve) => {
    const proc = spawn(process.execPath, [self], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env: { ...process.env, LUMEX_BENCH_JOB: JSON.stringify(job) } });
    let result = { error: "exited early" };
    const timer = setTimeout(() => proc.kill(), 180_000);
    proc.on("message", (m) => { result = m; });
    proc.on("close", () => { clearTimeout(timer); resolve(result); });
  });
  const library = opt("library", path.join(process.env.APPDATA || path.join(os.homedir(), "Library", "Application Support"), "Lumex", "library-cache.json"));
  const files = JSON.parse(fs.readFileSync(library, "utf8")).files.filter((f) => /\.mkv$/i.test(f.Name) && f.Size > 5e9 && f.ModTime);
  const count = Math.min(files.length, Number(opt("movies", "3")));
  const movies = Array.from({ length: count }, (_, i) => files[Math.floor((i + 0.5) * files.length / count)]);
  const runs = Number(opt("runs", "2"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-bench-start-"));
  const rows = [];
  try {
    for (const [i, movie] of movies.entries()) {
      const resumeSec = Math.round(6000 * Number(opt("at", "0.4")));
      const filled = await run({ step: "fill", dir, movie, resumeSec });
      if (filled.ready !== 1) { console.error(`movie ${i + 1}: fill failed ${filled.error ?? ""}`); continue; }
      for (const mode of opt("modes", "original,h264").split(",")) {
        // Unmeasured: leaves this mode's inspection and init on disk, as an earlier Play would.
        await run({ dir, movie, resumeSec, mode, cache: "full" });
        for (let n = 0; n < runs; n += 1) {
          for (const cache of ["off", "bytes", "full"]) {
            const r = await run({ dir, movie, resumeSec, mode, cache });
            rows.push({ movie: i + 1, mode, cache, ...r });
            console.error(`movie ${i + 1} (${Math.round(movie.Size / 1e9)} GB) ${mode} ${cache}: ${r.error ?? `master ${Math.round(r.masterMs)} first ${Math.round(r.firstMs)} done ${Math.round(r.doneMs)} ms, ${(r.bytes / 1e6).toFixed(1)} MB`}`);
          }
        }
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  const median = (list) => { const s = [...list].sort((a, b) => a - b); return Math.round((s[Math.floor((s.length - 1) / 2)] + s[Math.ceil((s.length - 1) / 2)]) / 2); };
  const table = [];
  for (const mode of new Set(rows.map((r) => r.mode))) {
    for (const cache of ["off", "bytes", "full"]) {
      const good = rows.filter((r) => r.mode === mode && r.cache === cache && !r.error);
      if (good.length) table.push({ mode, cache, samples: good.length, masterMs: median(good.map((r) => r.masterMs)), firstByteMs: median(good.map((r) => r.firstMs)), segmentMs: median(good.map((r) => r.doneMs)) });
    }
  }
  console.table(table);
}
