// Shader cache for the sandboxed Windows player.
//
// mpv compiles its shaders before it can draw the first frame: 0.7-1.7 s with High quality video
// (RTX 3070, 3840x2160, 2026-12-21), against about 0.04 s when they are cached. Every player gets a
// fresh sandbox workspace, so nothing was ever cached between launches.
//
// Trust: a player that has opened someone's movie never writes the saved cache. Only the warm-up
// does (`LumexPlayer.exe --lumex-shader-warmup`), a sandboxed run that plays the small clips bundled in
// assets/shader-warmup in a window that is never shown. Every player gets its own copy inside its
// workspace, which is deleted with it. mpv looks shaders up by content, so an outdated cache only
// means compiling as before.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";

const MARKER = "lumex-shader-cache.json";
/** Raise this when the player's warm-up draws something new, so saved caches are filled again. */
const WARMUP_VERSION = 2;
/** A full warm-up writes about 60 files and 15 MiB; far more than that is not our cache. */
const MAX_FILES = 512;
const MAX_BYTES = 128 * 1024 * 1024;
/** Combinations of display, quality and libmpv kept in one cache before it starts over. */
const MAX_KEYS = 8;
const FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

/**
 * mpv writes `shader_<16 hex digits>` under a temporary name (six more characters) and then renames it.
 * The sandbox does not let the player rename or delete, so its files keep the temporary name.
 */
const UNRENAMED_RE = /^([a-z]+_[0-9a-f]{16})[A-Za-z0-9]{6}$/;

export const PLAYER_SHADER_DIR = "shaders";

function cacheDir(): string {
  return path.join(getDataDir(), "gpu-cache", "player-shaders");
}

/** The cache files in `dir`, or null when it holds anything unexpected. */
function listCache(dir: string): string[] | null {
  let bytes = 0;
  const names: string[] = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === MARKER) continue;
      if (!entry.isFile() || !FILE_RE.test(entry.name)) return null;
      bytes += fs.statSync(path.join(dir, entry.name)).size;
      names.push(entry.name);
      if (names.length > MAX_FILES || bytes > MAX_BYTES) return null;
    }
  } catch {
    return null;
  }
  return names;
}

function readKeys(): string[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(cacheDir(), MARKER), "utf8"));
    const keys = (raw as { keys?: unknown } | null)?.keys;
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

/** Identifies what decides the shaders: libmpv, the clips, the rendering options and the display. */
export function shaderCacheKey(library: string, clipsDir: string, options: readonly string[], display: string): string {
  const lib = fs.statSync(library);
  const hash = createHash("sha256");
  hash.update(JSON.stringify([WARMUP_VERSION, lib.size, Math.round(lib.mtimeMs), options, display]));
  for (const name of fs.readdirSync(clipsDir).sort()) hash.update(name).update(fs.readFileSync(path.join(clipsDir, name)));
  return hash.digest("hex");
}

export function hasShaderCache(key: string): boolean {
  return readKeys().includes(key);
}

/**
 * Copies the saved cache into a new player's workspace and returns the mpv option that uses it.
 * `tmp` is the folder the sandbox launcher makes writable for the player.
 */
export function stageShaderCache(workspace: string): string[] {
  try {
    if (!readKeys().length) return [];
    const names = listCache(cacheDir());
    if (!names?.length) return [];
    const target = path.join(workspace, "tmp", PLAYER_SHADER_DIR);
    fs.mkdirSync(target, { recursive: true });
    for (const name of names) fs.copyFileSync(path.join(cacheDir(), name), path.join(target, name));
    return [`--gpu-shader-cache-dir=${target}`];
  } catch {
    return []; // The player compiles its shaders, as without a cache.
  }
}

/** Saves what a finished warm-up produced. It started from the saved cache, so this only adds to it. */
export function saveShaderCache(source: string, key: string): number {
  const names = listCache(source);
  if (!names?.length) return 0;
  const target = cacheDir();
  const staging = `${target}.new`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const saved = new Set<string>();
  for (const name of names) {
    const real = UNRENAMED_RE.exec(name)?.[1] ?? name;
    if (saved.has(real)) continue;
    saved.add(real);
    fs.copyFileSync(path.join(source, name), path.join(staging, real));
  }
  const keys = [...readKeys().filter((other) => other !== key), key];
  fs.writeFileSync(path.join(staging, MARKER), JSON.stringify({ keys }));
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(staging, target);
  return saved.size;
}

/** Starts over once the cache has collected many displays or versions, so it cannot grow forever. */
export function trimShaderCache(): void {
  if (readKeys().length >= MAX_KEYS) fs.rmSync(cacheDir(), { recursive: true, force: true });
}
