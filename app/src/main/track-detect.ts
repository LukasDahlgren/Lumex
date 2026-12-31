/**
 * Finds the language of audio and text subtitle tracks that have no usable tag. Sandboxed FFmpeg
 * decodes short clips to raw PCM and Lumex reads a few subtitle lines; the local `media-ai` service only
 * sees those samples. Nothing here decides what is deleted: confident answers become overrides for
 * track-policy.ts, the rest is left for the user (track-review.ts).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { AsyncSemaphore } from "./async-semaphore";
import { diagnosticLog } from "./diagnostic-log";
import { MAC_WORKER_CPU_PERCENT, MAC_WORKER_MEMORY_MIB, watchMacWorkerMemory } from "./mac-worker-limits";
import { extractMatroskaSubtitle, readMatroskaSubtitleIndex, type MatroskaSubtitleIndex } from "./matroska-subtitles";
import type { AudioLanguageResult, LanguageGuess, MediaAiClient, PcmClip, TextLanguageResult } from "./media-ai-client";
import { launchRemuxTool, REMUX_ALLOCATION_ARGS, REMUX_FORMATS, type ValidatedRemuxStreams } from "./remux-input";
import {
  classifyAudioTrack, classifySubtitleTrack, DEFAULT_KEEP_LANGUAGES, normalizeLanguageCode, trackLanguage,
  type RemuxTrack, type TrackOverride,
} from "./track-policy";
import type { TrackSource } from "./track-source";
import type { TrackLanguages } from "../shared/types";
import { readMatroskaLayout } from "./web-share-hls-matroska";
import { readRange } from "./web-share-hls-workers";

export const PCM_RATE = 16_000;
const PCM_BYTES_PER_SEC = PCM_RATE * 2;
export const CLIP_SEC = 20;
const CLIP_POSITIONS = [0.15, 0.45, 0.7];
const WORKER_TIMEOUT_MS = 60_000;
const WORKER_CPU_SEC = 120;
/** Tracks decoded side by side from one read of a remote movie. */
const TRACKS_PER_WINDOW = 4;
/** Most that is read for one clip position. Clips lie between video, so 20 s of a 4K remux is about 150 MB. */
const MAX_WINDOW_BYTES = 256 * 1024 * 1024;
/** Read from the start of a remote file that has no usable seek index. */
const UNINDEXED_BYTES = 128 * 1024 * 1024;
const SAMPLE_CUES = 30;
export const REVIEW_LINES = 10;
const MAX_SAMPLE_TEXT_BYTES = 256 * 1024;

const windowSlots = new AsyncSemaphore(3);
const localSlots = new AsyncSemaphore(4);
const textSlots = new AsyncSemaphore(3);

export interface UncertainTrack {
  type: "audio" | "sub";
  ordinal: number;
  guesses: LanguageGuess[];
  speechSeconds?: number;
  clips?: PcmClip[];
  sampleLines?: string[];
  forced?: true;
  sdh?: true;
}

export interface TrackDetection {
  overrides: { audio: Record<number, TrackOverride>; subtitles: Record<number, TrackOverride> };
  /** Tracks the service heard or read, but could not name with confidence. */
  uncertain: UncertainTrack[];
  /** Tracks that could not be sampled or sent. They are kept as they are. */
  failed: Array<{ type: "audio" | "sub"; ordinal: number; error: string }>;
}

// ---------- which tracks ----------

export function unknownAudio(streams: Pick<ValidatedRemuxStreams, "audio">): RemuxTrack[] {
  return streams.audio.filter((track) => {
    const { commentary, audioDescription } = classifyAudioTrack(track);
    return !commentary && !audioDescription && !trackLanguage(track);
  });
}

export function unknownSubtitles(streams: Pick<ValidatedRemuxStreams, "subtitles">): RemuxTrack[] {
  return streams.subtitles.filter((track) => !classifySubtitleTrack(track).commentary && !trackLanguage(track));
}

/** Kept tracks that look identical: same language and no role, so one is probably forced or SDH. */
export function unclearSubtitleRoles(streams: Pick<ValidatedRemuxStreams, "subtitles">, originalLanguage?: string,
  keepLanguages: TrackLanguages = DEFAULT_KEEP_LANGUAGES): RemuxTrack[] {
  const original = normalizeLanguageCode(originalLanguage);
  const groups = new Map<string, RemuxTrack[]>();
  for (const track of streams.subtitles) {
    const { commentary, forced, sdh } = classifySubtitleTrack(track);
    const language = trackLanguage(track);
    if (commentary || forced || sdh || !language || (language !== original && !keepLanguages.subtitles.includes(language))) continue;
    groups.set(language, [...groups.get(language) ?? [], track]);
  }
  return [...groups.values()].filter((group) => group.length > 1).flat();
}

export function hasUnknownTracks(streams: ValidatedRemuxStreams): boolean {
  return unknownAudio(streams).length > 0 || unknownSubtitles(streams).length > 0;
}

// ---------- sandboxed samples ----------

/** Where clips start, moved inside short files and never overlapping much. */
export function clipPositions(durationSec: number, clipSec = CLIP_SEC): number[] {
  const last = Math.max(0, durationSec - clipSec);
  const positions: number[] = [];
  for (const fraction of CLIP_POSITIONS) {
    const position = Math.min(durationSec * fraction, last);
    if (!positions.length || position - positions.at(-1)! >= clipSec / 2) positions.push(position);
  }
  return positions;
}

function inputArgs(protocol: "pipe" | "fd", startSec: number): string[] {
  return [
    "-hide_banner", "-nostdin", "-loglevel", "error", ...REMUX_ALLOCATION_ARGS, "-max_streams", "128", "-threads", "2",
    "-protocol_whitelist", protocol === "fd" ? "pipe,fd" : "pipe", "-format_whitelist", REMUX_FORMATS,
    ...(protocol === "fd" ? ["-ss", startSec.toFixed(3), "-i", "fd:"] : ["-i", "pipe:0"]),
  ];
}

/** One audio track as raw 16 kHz mono PCM. A piped input cannot seek, so `startSec` is decoded and dropped there. */
export function buildPcmArgs(opts: { ordinal: number; input: "pipe" | "fd"; startSec?: number; clipSec?: number }): string[] {
  const { ordinal, input, startSec = 0, clipSec = CLIP_SEC } = opts;
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 127) throw new Error("Invalid audio track");
  return [
    ...inputArgs(input, startSec), "-map", `0:a:${ordinal}`, "-vn", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
    ...(input === "pipe" && startSec > 0 ? ["-ss", startSec.toFixed(3)] : []), "-t", String(clipSec),
    "-ac", "1", "-ar", String(PCM_RATE), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
  ];
}

const execFileAsync = promisify(execFile);
const pcmSupport = new Map<string, Promise<boolean>>();

/** FFmpeg builds from before raw PCM output was added cannot make clips. Cached per binary. */
function canExtractPcm(ffmpegBin: string): Promise<boolean> {
  let check = pcmSupport.get(ffmpegBin);
  if (!check) {
    check = (async () => {
      const launch = launchRemuxTool(ffmpegBin, ["-hide_banner", "-h", "muxer=s16le"]);
      try {
        const { stdout } = await execFileAsync(launch.command, launch.args,
          { env: launch.env, windowsHide: true, timeout: 10_000, killSignal: "SIGKILL" });
        return stdout.includes("Muxer s16le");
      } catch {
        return false;
      } finally {
        launch.cleanup();
      }
    })();
    pcmSupport.set(ffmpegBin, check);
  }
  return check;
}

interface SampleWorker {
  proc: ChildProcess;
  /** Everything FFmpeg wrote, up to the limit. Never rejects; a failed worker just has less output. */
  output: Promise<Buffer>;
  /** False once the worker needs no more input. */
  running(): boolean;
}

function startSampler(ffmpegBin: string, args: string[], stdin: "pipe" | number, maxBytes: number, signal: AbortSignal): SampleWorker {
  const launch = launchRemuxTool(ffmpegBin, args, undefined, WORKER_CPU_SEC);
  let proc: ChildProcess;
  try {
    proc = spawn(launch.command, launch.args, {
      stdio: [stdin, "pipe", "ignore"], env: launch.env, windowsHide: true, killSignal: "SIGKILL",
      signal: AbortSignal.any([signal, AbortSignal.timeout(WORKER_TIMEOUT_MS)]),
    });
  } catch (error) {
    launch.cleanup();
    throw error;
  }
  watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.remux, MAC_WORKER_CPU_PERCENT.remux, { cpuLimitSec: WORKER_CPU_SEC });
  const chunks: Buffer[] = [];
  let size = 0;
  let running = true;
  proc.stdin?.on("error", () => {}); // FFmpeg closes its input once the clip is complete.
  proc.stdout!.on("data", (chunk: Buffer) => {
    if (size >= maxBytes) return;
    chunks.push(chunk.subarray(0, maxBytes - size));
    size += chunk.length;
    if (size >= maxBytes) proc.kill("SIGKILL");
  });
  const output = new Promise<Buffer>((resolve) => {
    const finish = () => {
      running = false;
      launch.cleanup();
      resolve(Buffer.concat(chunks));
    };
    let closed = false;
    const once = () => { if (!closed) { closed = true; finish(); } };
    proc.once("close", once);
    // A worker that never started has no "close".
    proc.on("error", () => { if (proc.pid === undefined) once(); });
  });
  return { proc, output, running: () => running && proc.stdin?.writable !== false };
}

/** Writes one read of the movie to every worker, at the pace of the slowest. */
async function feedSamplers(workers: SampleWorker[], header: Buffer | undefined, body: AsyncIterable<Buffer>): Promise<void> {
  const write = (worker: SampleWorker, chunk: Buffer) => new Promise<void>((resolve) => {
    const stdin = worker.proc.stdin!;
    if (!worker.running() || stdin.write(chunk)) return resolve();
    const done = () => {
      stdin.off("drain", done);
      stdin.off("close", done);
      resolve();
    };
    stdin.once("drain", done);
    stdin.once("close", done);
  });
  try {
    if (header) for (const worker of workers) await write(worker, header);
    for await (const chunk of body) {
      const active = workers.filter((worker) => worker.running());
      if (!active.length) break;
      await Promise.all(active.map((worker) => write(worker, chunk)));
    }
  } finally {
    for (const { proc } of workers) proc.stdin!.end();
  }
}

type Clips = Map<number, PcmClip[]>;

function addClip(clips: Clips, ordinal: number, positionSec: number, pcm: Buffer): void {
  // Less than a second is no clip.
  if (pcm.length < PCM_BYTES_PER_SEC) return;
  const found = clips.get(ordinal) ?? [];
  found.push({ positionSec, pcm: pcm.subarray(0, pcm.length & ~1) });
  clips.set(ordinal, found.sort((a, b) => a.positionSec - b.positionSec));
}

/** Reads a stretch of a remote movie once and cuts a clip from it for every track (and start, when piped from the beginning). */
async function sampleWindow(
  ffmpegBin: string, source: TrackSource, header: Buffer | undefined, range: { start: number; end: number },
  wanted: Array<{ ordinal: number; positionSec: number; startSec: number }>, clips: Clips, signal: AbortSignal,
): Promise<void> {
  await windowSlots.run(async () => {
    signal.throwIfAborted();
    const stop = new AbortController();
    const readSignal = AbortSignal.any([signal, stop.signal]);
    const body = await source.createStream(range.start, range.end, readSignal);
    body.on("error", () => {});
    const workers: SampleWorker[] = [];
    try {
      for (const { ordinal, startSec } of wanted) {
        workers.push(startSampler(ffmpegBin, buildPcmArgs({ ordinal, input: "pipe", startSec }), "pipe", CLIP_SEC * PCM_BYTES_PER_SEC, readSignal));
      }
      // A read that breaks off still leaves whatever was decoded before it.
      await feedSamplers(workers, header, body as AsyncIterable<Buffer>).catch(() => {});
      body.destroy();
      const outputs = await Promise.all(workers.map(({ output }) => output));
      signal.throwIfAborted();
      outputs.forEach((pcm, i) => addClip(clips, wanted[i].ordinal, wanted[i].positionSec, pcm));
    } finally {
      body.destroy();
      stop.abort();
    }
  });
}

const batches = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

export async function extractAudioClips(
  ffmpegBin: string, source: TrackSource, ordinals: readonly number[], durationSec: number, signal: AbortSignal,
): Promise<Clips> {
  const clips: Clips = new Map();
  if (source.openLocal) {
    const { openLocal } = source;
    await Promise.all(ordinals.flatMap((ordinal) => clipPositions(durationSec).map((positionSec) => localSlots.run(async () => {
      signal.throwIfAborted();
      // Each worker seeks on its own handle; a shared one would share its position.
      const file = await openLocal();
      try {
        const args = buildPcmArgs({ ordinal, input: "fd", startSec: positionSec });
        addClip(clips, ordinal, positionSec, await startSampler(ffmpegBin, args, file.fd, CLIP_SEC * PCM_BYTES_PER_SEC, signal).output);
      } finally {
        await file.close();
      }
    }))));
    signal.throwIfAborted();
    return clips;
  }

  let layout: Awaited<ReturnType<typeof readMatroskaLayout>> | undefined;
  try {
    layout = await readMatroskaLayout(source, durationSec, (start, end) => readRange(source, start, end, signal));
  } catch {
    signal.throwIfAborted();
  }
  if (layout) {
    const { segments, headerFeed } = layout;
    const at = (sec: number) => segments[Math.max(0, segments.filter((segment) => segment.start <= sec).length - 1)];
    const results = await Promise.allSettled(clipPositions(durationSec).flatMap((positionSec) => batches(ordinals, TRACKS_PER_WINDOW).map((batch) => {
      const { byteStart } = at(positionSec);
      const end = Math.min(at(positionSec + CLIP_SEC + 10).byteEnd, byteStart + MAX_WINDOW_BYTES) - 1;
      return sampleWindow(ffmpegBin, source, headerFeed, { start: byteStart, end },
        batch.map((ordinal) => ({ ordinal, positionSec, startSec: 0 })), clips, signal);
    })));
    signal.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (!clips.size && failed) throw failed.reason;
    return clips;
  }

  // Without an index the only way in is from the start, so take clips from as far as a bounded read reaches.
  const reachedSec = Math.min(durationSec, durationSec * UNINDEXED_BYTES / source.size * 0.9);
  if (reachedSec < 60 && reachedSec < durationSec * 0.9) return clips;
  const wanted = ordinals.flatMap((ordinal) => clipPositions(reachedSec).map((positionSec) => ({ ordinal, positionSec, startSec: positionSec })));
  for (const batch of batches(wanted, TRACKS_PER_WINDOW * CLIP_POSITIONS.length)) {
    await sampleWindow(ffmpegBin, source, undefined, { start: 0, end: Math.min(source.size, UNINDEXED_BYTES) - 1 }, batch, clips, signal);
  }
  return clips;
}

/** Dialogue from SRT text, one entry per cue. */
export function srtLines(srt: string): string[] {
  return srt.replace(/\r\n?/g, "\n").split(/\n{2,}/).flatMap((entry) => {
    const lines = entry.split("\n");
    const timing = lines.findIndex((line) => line.includes("-->"));
    const text = lines.slice(timing + 1).join("\n").replace(/[^\P{Cc}\n]/gu, "").trim();
    return timing >= 0 && text ? [text.slice(0, 500)] : [];
  });
}

interface SubtitleSample { lines: string[]; totalCues?: number }

async function sampleSubtitle(
  ffmpegBin: string, source: TrackSource, index: MatroskaSubtitleIndex | undefined, ordinal: number, durationSec: number, signal: AbortSignal,
): Promise<SubtitleSample> {
  const number = index?.tracks.find((track) => track.ordinal === ordinal)?.number;
  const cues = number === undefined ? undefined : index!.cues.get(number);
  if (index && cues?.length) {
    const times = cues.map(({ time }) => time * index.timestampScale / 1e9).sort((a, b) => a - b);
    const first = Math.max(0, Math.min(Math.floor((times.length - SAMPLE_CUES) / 2), times.length - 1));
    const last = Math.min(times.length, first + SAMPLE_CUES) - 1;
    const srt = await extractMatroskaSubtitle((start, end) => readRange(source, start, end, signal), index, ordinal, signal,
      { start: times[first], end: times[last] + 0.001 });
    return { lines: srtLines(srt).slice(0, SAMPLE_CUES + 10), totalCues: times.length };
  }
  // Without an index, a remote movie would have to be read whole.
  if (!source.openLocal) throw new Error("The subtitle track is not indexed.");
  const file = await source.openLocal();
  try {
    const args = [
      ...inputArgs("fd", durationSec * 0.4), "-map", `0:s:${ordinal}`, "-vn", "-an", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
      "-t", "300", "-c:s", "srt", "-f", "srt", "pipe:1",
    ];
    const srt = await startSampler(ffmpegBin, args, file.fd, MAX_SAMPLE_TEXT_BYTES, signal).output;
    // The size of the whole track stays unknown, so nothing is said about it being forced.
    return { lines: srtLines(srt.toString("utf8")).slice(0, SAMPLE_CUES + 10) };
  } finally {
    await file.close();
  }
}

// ---------- detection ----------

/** Evenly spread lines for a person to read. */
export function reviewLines(lines: readonly string[]): string[] {
  const count = Math.min(REVIEW_LINES, lines.length);
  return Array.from({ length: count }, (_, i) => lines[Math.floor(i * lines.length / count)]);
}

export interface DetectOptions {
  client: Pick<MediaAiClient, "detectAudioLanguage" | "detectTextLanguage">;
  ffmpegBin: string;
  source: TrackSource;
  streams: ValidatedRemuxStreams;
  originalLanguage?: string;
  /** Which languages are worth telling apart; see TrackPolicyOptions. */
  keepLanguages?: TrackLanguages;
  signal: AbortSignal;
}

/** Errors affect only the track they happen on, except a cancelled `signal`, which rejects. */
export async function detectUnknownTracks(options: DetectOptions): Promise<TrackDetection> {
  const { client, ffmpegBin, source, streams, originalLanguage, keepLanguages = DEFAULT_KEEP_LANGUAGES, signal } = options;
  const detection: TrackDetection = { overrides: { audio: {}, subtitles: {} }, uncertain: [], failed: [] };
  const durationSec = streams.duration ?? 0;
  const fail = (type: "audio" | "sub", ordinal: number, error: unknown) => {
    signal.throwIfAborted();
    detection.failed.push({ type, ordinal, error: error instanceof Error ? error.message : String(error) });
  };

  const audio = unknownAudio(streams);
  const detectAudio = async () => {
    if (!audio.length) return;
    let clips: Clips;
    try {
      if (!durationSec) throw new Error("The movie's length is unknown.");
      if (!await canExtractPcm(ffmpegBin)) throw new Error("This FFmpeg build cannot make audio clips. Rebuild Lumex's FFmpeg.");
      clips = await extractAudioClips(ffmpegBin, source, audio.map(({ ordinal }) => ordinal), durationSec, signal);
    } catch (error) {
      for (const { ordinal } of audio) fail("audio", ordinal, error);
      return;
    }
    await Promise.all(audio.map(async ({ ordinal }) => {
      try {
        const found = clips.get(ordinal);
        if (!found) throw new Error("No audio could be decoded.");
        const hints = [...new Set([originalLanguage, ...keepLanguages.audio])].flatMap((lang) => lang ? [lang] : []);
        const result: AudioLanguageResult = await client.detectAudioLanguage(found, hints, signal);
        if (result.confident && result.lang) detection.overrides.audio[ordinal] = { lang: result.lang };
        else detection.uncertain.push({ type: "audio", ordinal, guesses: result.topCandidates, speechSeconds: result.speechSeconds, clips: found });
      } catch (error) {
        fail("audio", ordinal, error);
      }
    }));
  };

  const unknown = unknownSubtitles(streams);
  const subtitles = [...unknown, ...unclearSubtitleRoles(streams, originalLanguage, keepLanguages)];
  const detectSubtitles = async () => {
    if (!subtitles.length) return;
    let index: MatroskaSubtitleIndex | undefined;
    try {
      index = await readMatroskaSubtitleIndex((start, end) => readRange(source, start, end, signal), source.size, signal);
    } catch {
      signal.throwIfAborted();
    }
    await Promise.all(subtitles.map((track) => textSlots.run(async () => {
      const { ordinal } = track;
      const needsLanguage = unknown.includes(track);
      try {
        signal.throwIfAborted();
        const { lines, totalCues } = await sampleSubtitle(ffmpegBin, source, index, ordinal, durationSec, signal);
        if (!lines.length) throw new Error("No subtitle text could be read.");
        const result: TextLanguageResult = await client.detectTextLanguage(lines,
          totalCues === undefined ? {} : { totalCues, ...(durationSec ? { durationSec } : {}) }, signal);
        // What the file already says stays; the service can only add a role.
        const roles = classifySubtitleTrack(track);
        const forced = roles.forced || result.forced;
        const sdh = roles.sdh || result.sdh;
        if (!needsLanguage) {
          if (forced || sdh) detection.overrides.subtitles[ordinal] = { forced, sdh };
        } else if (result.confident && result.lang) detection.overrides.subtitles[ordinal] = { lang: result.lang, forced, sdh };
        else {
          detection.uncertain.push({
            type: "sub", ordinal, guesses: result.topCandidates, sampleLines: reviewLines(lines),
            ...(forced ? { forced: true } : {}), ...(sdh ? { sdh: true } : {}),
          });
        }
      } catch (error) {
        // A missing role is not worth reporting.
        if (needsLanguage) fail("sub", ordinal, error);
        else signal.throwIfAborted();
      }
    })));
  };

  await Promise.all([detectAudio(), detectSubtitles()]);
  signal.throwIfAborted();
  detection.uncertain.sort((a, b) => a.type.localeCompare(b.type) || a.ordinal - b.ordinal);
  return detection;
}

/** For the log: what happened to each track that had no language. */
export function logDetection(name: string, { overrides, uncertain, failed }: TrackDetection): void {
  const track = (type: string, ordinal: number | string) => `${type === "audio" ? "audio" : "subtitle"} ${Number(ordinal) + 1}`;
  const parts = [
    ...Object.entries(overrides.audio).map(([ordinal, { lang }]) => `${track("audio", ordinal)} is ${lang}`),
    ...Object.entries(overrides.subtitles).filter(([, { lang }]) => lang).map(([ordinal, { lang }]) => `${track("sub", ordinal)} is ${lang}`),
    ...uncertain.map(({ type, ordinal }) => `${track(type, ordinal)} needs review`),
    ...failed.map(({ type, ordinal, error }) => `${track(type, ordinal)} was not checked (${error})`),
  ];
  if (parts.length) diagnosticLog("app", `Track languages of ${name}: ${parts.join("; ")}.`);
}

/** 16 kHz mono WAV, which the desktop's own audio element plays. */
export function wavFile(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(PCM_RATE, 24);
  header.writeUInt32LE(PCM_BYTES_PER_SEC, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
