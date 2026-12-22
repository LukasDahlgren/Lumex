#!/usr/bin/env node
// Headless seek benchmark for the desktop player with real Drive movies (no Electron, no window, no sound).
// Runs the bundled mpv with the app's buffer settings against Lumex's own playback proxy, plays from the
// middle of each movie, and times every seek from the command to:
//   picture  the first frame at the new position (mpv's playback-restart)
//   settled  the last buffering pause in the 4 s after that has ended
//
//   npm run build:ts
//   node scripts/bench-seek.mjs [--movies 3] [--at 0.4] [--trace]
//   node scripts/bench-seek.mjs --host https://lumex.example.com
//   node scripts/bench-seek.mjs --separate-skips
//   LUMEX_DIRECT_DRIVE=0 node scripts/bench-seek.mjs    (every read through rclone, to compare)
//
// Quick 10 s skips are joined the way the players do it (native/skip-join.h). --separate-skips sends
// every one to mpv, to compare. Times count from the last press.
//
// --host plays from another machine's Browser access through the app's remote-host proxy. It asks for the
// Browser access password, never stores it, sends no watch progress, and signs out at the end.
//
// Reads roughly 1-2 GB per movie, into memory only. Titles are never printed. Not covered: the native
// player's own window, video output and media pipe, which add drawing time on top of these numbers.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const load = (name) => require(path.join(appRoot, "dist", "main", name));
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const showTrace = args.includes("--trace");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => performance.now();
const SETTLE_WATCH_MS = 4000;
const JOIN_MS = 300;
const host = opt("host", "");
const minBytes = Number(opt("min-gb", "5")) * 1e9;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-bench-seek-"));
load("config.js").getDataDir = () => dataDir;
// The proxy's trace lines carry file names only as byte ranges; collect them per seek.
process.env.LUMEX_TRACE_PLAYBACK = "1";
let traceLines = [];
const realInfo = console.info;
console.info = (...line) => {
  const text = line.join(" ");
  if (text.startsWith("[playback-trace]")) traceLines.push({ at: now(), text: text.replace(/^\[playback-trace\] \S+ (\[\+\d+ms\] )?/, "") });
  else realInfo(...line);
};
const rclone = host ? null : load("rclone.js");
const memory = load("playback-memory.js").playbackMemoryPlan();
const { MPV_SAFETY_ARGS } = load("media-safety.js");

class Mpv {
  constructor() {
    const id = crypto.randomBytes(8).toString("hex");
    this.pipe = process.platform === "win32" ? `\\\\.\\pipe\\lumex-bench-${id}` : path.join(dataDir, `${id}.sock`);
    this.pending = new Map();
    this.listeners = new Set();
    this.props = {};
    this.nextId = 1;
  }

  async start(url, startSec) {
    const bundled = path.join(appRoot, "resources-bin", process.platform === "win32" ? "mpv.exe" : "mpv");
    this.proc = spawn(fs.existsSync(bundled) ? bundled : "mpv", [
      ...MPV_SAFETY_ARGS,
      "--vo=null", "--ao=null", "--force-window=no", "--terminal=no", "--hwdec=auto-copy-safe", "--aid=auto",
      // Same buffer settings as buildPlayerLaunch in src/main/player.ts.
      "--cache=yes", "--cache-on-disk=no", `--cache-secs=${memory.readaheadSecs}`, `--demuxer-readahead-secs=${memory.readaheadSecs}`,
      `--demuxer-max-bytes=${memory.forwardMiB}MiB`, `--demuxer-max-back-bytes=${memory.backMiB}MiB`, "--demuxer-donate-buffer=no",
      "--stream-buffer-size=512KiB", "--resume-playback=no", "--demuxer-mkv-subtitle-preroll=yes",
      "--demuxer-mkv-subtitle-preroll-secs=4", "--demuxer-mkv-subtitle-preroll-secs-index=4",
      `--start=${startSec}`, `--input-ipc-server=${this.pipe}`, url,
    ], { stdio: "ignore", windowsHide: true });
    this.proc.once("exit", (code) => { this.exited = code ?? "signal"; });
    for (let i = 0; !this.socket; i += 1) {
      if (this.exited !== undefined) throw new Error(`mpv exited (${this.exited})`);
      if (i > 100) throw new Error("mpv did not open its control pipe");
      await sleep(50);
      this.socket = await new Promise((resolve) => {
        const socket = net.connect(this.pipe, () => resolve(socket));
        socket.once("error", () => resolve(undefined));
      });
    }
    this.socket.on("error", () => {});
    let rest = "";
    this.socket.setEncoding("utf8").on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) if (line) this.receive(JSON.parse(line));
    });
    for (const name of ["paused-for-cache", "time-pos", "duration", "file-size"]) {
      void this.command("observe_property", this.nextId, name);
    }
  }

  receive(message) {
    if (message.request_id !== undefined && !message.event) {
      const done = this.pending.get(message.request_id);
      this.pending.delete(message.request_id);
      done?.(message);
      return;
    }
    if (message.event === "property-change") this.props[message.name] = message.data;
    for (const listener of [...this.listeners]) listener(message, now());
  }

  command(...command) {
    const request_id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(request_id, resolve);
      this.socket.write(`${JSON.stringify({ command, request_id })}\n`);
    });
  }

  waitFor(matches, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const finish = (action) => { clearTimeout(timer); this.listeners.delete(listener); action(); };
      const listener = (message, at) => { if (matches(message)) finish(() => resolve(at)); };
      const timer = setTimeout(() => finish(() => reject(new Error(`timed out: ${label}`))), timeoutMs);
      this.listeners.add(listener);
    });
  }

  async stop() {
    this.socket?.destroy();
    if (this.proc && this.exited === undefined) {
      const gone = new Promise((resolve) => this.proc.once("exit", resolve));
      this.proc.kill();
      await gone;
    }
  }
}

/** Runs `commands` as one viewer action and times it from the first command. */
async function timeSeek(mpv, movie, label, commands, gapMs = 0, sinceLastPress = 0) {
  movie.keepWarm();
  const state = (await mpv.command("get_property", "demuxer-cache-state")).data ?? {};
  const from = mpv.props["time-pos"];
  const range = (state["seekable-ranges"] ?? []).find((r) => from >= r.start - 1 && from <= r.end + 1);
  traceLines = [];
  const pauses = [];
  let lastRestart = 0;
  const watch = (message, at) => {
    if (message.event === "playback-restart") lastRestart = at;
    if (message.event === "property-change" && message.name === "paused-for-cache") pauses.push({ at, on: message.data === true });
  };
  mpv.listeners.add(watch);
  const t0 = now();
  let sentAt = t0;
  for (const [i, command] of commands.entries()) {
    if (i && gapMs) await sleep(gapMs);
    sentAt = now();
    await mpv.command(...command);
  }
  // A restart from an earlier command in the burst does not count.
  if (lastRestart < sentAt) await mpv.waitFor((m) => m.event === "playback-restart", 40_000, label);
  const picture = lastRestart - sentAt + sinceLastPress;
  await sleep(SETTLE_WATCH_MS);
  mpv.listeners.delete(watch);
  const after = pauses.filter((p) => p.at >= sentAt);
  const lastOff = after.filter((p) => !p.on).at(-1)?.at ?? 0;
  const stillPaused = after.at(-1)?.on === true;
  const settled = stillPaused ? Infinity : Math.max(lastRestart, lastOff) - sentAt + sinceLastPress;
  const gets = traceLines.filter((l) => /^stream (cache )?GET .* response:/.test(l.text)).map((l) => Number(/response: (\d+)ms/.exec(l.text)?.[1]));
  const row = {
    label, picture, settled, gets,
    ahead: range ? range.end - from : 0,
    behind: range ? from - range.start : 0,
  };
  console.error(`  ${label.padEnd(34)} picture ${String(Math.round(picture)).padStart(5)} ms   settled ${stillPaused ? "  >4 s" : `${String(Math.round(settled)).padStart(5)} ms`}   buffered -${row.behind.toFixed(0)}/+${row.ahead.toFixed(0)} s   ${host ? "" : `Drive reads: ${gets.length ? gets.map((g) => `${g} ms`).join(", ") : "none"}`}`);
  if (showTrace) for (const line of traceLines) console.error(`      +${Math.round(line.at - t0)} ms  ${line.text}`);
  return row;
}

/**
 * One press of a 10 s skip button every `gapMs`, with the rules in native/skip-join.h: a skip after
 * another one that leaves the buffer waits for the presses to stop, then one seek goes to the final spot.
 */
async function timeSkips(mpv, movie, label, delta, count, mode) {
  const gapMs = 250;
  const separate = Array.from({ length: count }, () => ["seek", String(delta), mode]);
  if (args.includes("--separate-skips")) return timeSeek(mpv, movie, label, separate, gapMs);
  const state = (await mpv.command("get_property", "demuxer-cache-state")).data ?? {};
  const buffered = (t) => (state["seekable-ranges"] ?? []).some((r) => t >= r.start && t <= r.end - 0.5);
  const from = mpv.props["time-pos"];
  const sentAtOnce = separate.findIndex((_, i) => i > 0 && !buffered(from + delta * (i + 1)));
  if (sentAtOnce < 0) return timeSeek(mpv, movie, label, separate, gapMs);
  const waited = (count - sentAtOnce - 1) * gapMs + JOIN_MS;
  for (const command of separate.slice(0, sentAtOnce)) { await mpv.command(...command); await sleep(gapMs); }
  await sleep(waited);
  const target = Math.max(0, from + delta * count);
  return timeSeek(mpv, movie, label, [["seek", String(target), mode === "relative" ? "absolute+keyframes" : "absolute+exact"]], 0, JOIN_MS);
}

/** Let mpv fill its read-ahead like it would during normal watching. */
async function watchFor(mpv, ms) {
  await sleep(ms);
  if (mpv.exited !== undefined) throw new Error("mpv exited during playback");
}

async function benchMovie(movie, index, at) {
  const stream = await movie.open();
  const mpv = new Mpv();
  running = mpv;
  try {
    await mpv.start(stream.url, `${Math.round(at * 100)}%`);
    await mpv.waitFor((m) => m.event === "playback-restart", 60_000, "first frame");
    await watchFor(mpv, 12_000);
    const { duration, "file-size": size } = mpv.props;
    if (!(size >= minBytes)) return null; // Too small to stand for a real movie; try the next one.
    console.error(`movie ${index}: ${(size / 1e9).toFixed(0)} GB, ${(size * 8 / duration / 1e6).toFixed(0)} Mbps average`);
    // The macOS player's 10 s skips land on a keyframe; the Windows ones are exact.
    const skip = process.platform === "darwin" ? "relative" : "relative+exact";
    const rel = (sec) => ["seek", String(sec), skip];
    const abs = (sec) => ["seek", String(sec), "absolute+keyframes"];
    const rows = [];
    const step = async (...a) => { rows.push({ movie: index, ...(await timeSeek(mpv, movie, ...a)) }); };
    const burst = async (label, delta, presses) => { rows.push({ movie: index, ...(await timeSkips(mpv, movie, label, delta, presses, skip)) }); };
    await step("forward 10 s", [rel(10)]);
    await watchFor(mpv, 4000);
    await step("back 10 s", [rel(-10)]);
    await watchFor(mpv, 8000);
    await burst("back 10 s x3, quickly", -10, 3);
    await watchFor(mpv, 8000);
    await burst("forward 10 s x6, quickly", 10, 6);
    await watchFor(mpv, 8000);
    const before = mpv.props["time-pos"];
    await step("timeline click, 20 min ahead", [abs(before + 1200)]);
    await watchFor(mpv, 4000);
    await step("click back to where I was", [abs(before)]);
    await watchFor(mpv, 4000);
    await step("timeline click, 10 min back", [abs(before - 600)]);
    await watchFor(mpv, 4000);
    await step("click 3 spots, quickly", [abs(before + 1800), abs(before + 2100), abs(before + 2000)], 500);
    return rows;
  } finally {
    await mpv.stop();
    running = undefined;
    stream.release();
  }
}

/** Drive movies read directly, from the installed app's library list. */
function openLocalSource() {
  const library = opt("library", path.join(process.env.APPDATA || path.join(os.homedir(), "Library", "Application Support"), "Lumex", "library-cache.json"));
  const { files } = JSON.parse(fs.readFileSync(library, "utf8"));
  // The app knows its library here too; jumps read their first bytes straight from Drive only then.
  rclone.updatePrefetchPriorities(new Set(), new Set(), files);
  const movies = files
    .filter((f) => /\.mkv$/i.test(f.Name) && f.Size >= minBytes)
    .map((f) => ({
      keepWarm: () => rclone.allowPlaybackPrefetch(f.Path),
      async open() {
        const serve = await rclone.ensureStreamServer("", 600);
        if (!serve.ok) throw new Error(serve.error);
        rclone.allowPlaybackPrefetch(f.Path);
        const streams = rclone.createPlayerStreams();
        return { url: streams.register(f.Path, "movie"), release: streams.release };
      },
    }));
  return { movies, close: () => { rclone.stopStreamServer(); rclone.closePlaybackProxy(); } };
}

function askPassword() {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      let text = "";
      process.stdin.setEncoding("utf8").on("data", (c) => { text += c; }).on("end", () => resolve(text.replace(/\r?\n$/, "")));
      return;
    }
    process.stderr.write("Browser access password (hidden): ");
    let text = "";
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n" || c === "\u0003") {
          process.stdin.off("data", onData).setRawMode(false).pause();
          process.stderr.write("\n");
          if (c === "\u0003") reject(new Error("Cancelled"));
          else resolve(text);
          return;
        }
        text = c === "\u007f" || c === "\b" ? text.slice(0, -1) : text + c;
      }
    };
    process.stdin.setRawMode(true).setEncoding("utf8").resume().on("data", onData);
  });
}

/** Median time of a TCP connection, which is one network round trip. */
async function roundTripMs(origin) {
  const { hostname, port, protocol } = new URL(origin);
  const times = [];
  for (let i = 0; i < 7; i += 1) {
    const t0 = now();
    await new Promise((resolve, reject) => {
      const socket = net.connect(Number(port) || (protocol === "https:" ? 443 : 80), hostname, () => { times.push(now() - t0); socket.destroy(); resolve(); });
      socket.once("error", reject);
    });
  }
  return times.sort((a, b) => a - b)[3];
}

/** Movies of another machine, through the same client and loopback proxy as the app. */
async function openRemoteSource() {
  const { RemoteHostManager } = load("remote-host.js");
  const manager = new RemoteHostManager({
    dataDir: () => dataDir,
    // Without a secret store the sign-in cookie is never written to disk.
    secretStore: { isAvailable: () => false, encrypt: () => "", decrypt: () => "" },
    allowInsecureForTests: /^http:\/\/127\.0\.0\.1[:/]/.test(host),
  });
  const connected = await manager.connect(host, await askPassword());
  const close = async () => { await manager.disconnect(); manager.close(); };
  if (!connected.ok) {
    await close();
    throw new Error(connected.error);
  }
  console.error(`network round trip to the host: ${(await roundTripMs(host)).toFixed(1)} ms`);
  const library = await manager.refreshLibrary();
  const playable = library.movies.filter((m) => m.playable && !m.episode && m.durationSec > 4800);
  const uhd = playable.filter((m) => m.badges?.some((badge) => /4K/i.test(badge)));
  const movies = (uhd.length >= 3 ? uhd : playable).map((m) => ({
    keepWarm() {},
    async open() {
      const result = await manager.createPlayerStreams(m.id);
      if (!result.ok) throw new Error(result.error);
      return { url: result.streams.url, release: result.streams.release };
    },
  }));
  return { movies, close };
}

let running;
let source;
const rows = [];
async function cleanUp() {
  await running?.stop();
  await source?.close();
  await sleep(500);
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
process.once("SIGINT", () => { void cleanUp().finally(() => process.exit(130)); });
try {
  source = host ? await openRemoteSource() : openLocalSource();
  const { movies } = source;
  console.error(`${process.platform}, ${Math.round(os.totalmem() / 1024 ** 3)} GB memory, player buffer ${memory.forwardMiB} MiB ahead / ${memory.backMiB} MiB back`);
  const count = Math.min(movies.length, Number(opt("movies", "3")));
  let done = 0;
  for (let i = 0; i < count; i += 1) {
    // A few neighbours stand in when a movie is too small.
    for (let offset = 0; offset < 4; offset += 1) {
      const movie = movies[(Math.floor((i + 0.5) * movies.length / count) + offset) % movies.length];
      if (movie.used) continue;
      movie.used = true;
      try {
        const result = await benchMovie(movie, done + 1, Number(opt("at", "0.4")));
        if (!result) continue;
        rows.push(...result);
        done += 1;
      } catch (error) {
        console.error(`movie ${done + 1}: ${error.message}`);
      }
      break;
    }
  }
} catch (error) {
  console.error(error.message);
} finally {
  await cleanUp();
}
if (!rows.length) {
  console.error("No seeks were measured.");
  process.exit(1);
}
const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
console.table([...new Set(rows.map((r) => r.label))].map((label) => {
  const group = rows.filter((r) => r.label === label);
  return {
    seek: label, samples: group.length,
    pictureMs: Math.round(median(group.map((r) => r.picture))),
    worstPictureMs: Math.round(Math.max(...group.map((r) => r.picture))),
    settledMs: Math.round(median(group.map((r) => r.settled))),
    ...(host ? {} : { fromBuffer: `${group.filter((r) => !r.gets.length).length}/${group.length}` }),
  };
}));
process.exit(0);
