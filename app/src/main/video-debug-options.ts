import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { isLabEnabled } from "./labs";

/**
 * Diagnostic rendering overrides for the Windows player, for A/B tests of HDR and tone-mapping
 * behaviour on the shipped libmpv. Off unless the file exists. One `name=value` per line, `#` starts
 * a comment. The file is read again before every movie loads, so edits apply on the next Play.
 * Only the rendering options below are accepted, so the file cannot loosen the player's safety
 * options or make it read other files.
 */
export const DEBUG_OPTIONS_FILE = "mpv-debug-options.txt";

const flag = /^(yes|no)$/;
const number = (min: number, max: number) => (value: string) =>
  /^\d+(\.\d+)?$/.test(value) && Number(value) >= min && Number(value) <= max;
const oneOf = (...values: string[]) => (value: string) => values.includes(value);
const word = /^[a-z0-9_.-]{1,32}$/;

type Check = RegExp | ((value: string) => boolean);

/** Options mpv only reads when it creates the video output. They are also passed at launch. */
const LAUNCH_OPTIONS: Readonly<Record<string, Check>> = {
  "d3d11-output-csp": oneOf("auto", "srgb", "linear", "pq", "bt.2020"),
  "d3d11-output-format": oneOf("auto", "rgba8", "bgra8", "rgb10_a2", "rgba16f"),
  "d3d11-flip": flag,
  "swapchain-depth": oneOf("1", "2", "3", "4", "5", "6", "7", "8"),
};

const RUNTIME_OPTIONS: Readonly<Record<string, Check>> = {
  "hdr-compute-peak": oneOf("auto", "yes", "no"),
  "hdr-peak-percentile": number(0, 100),
  "hdr-peak-decay-rate": number(0, 1000),
  "hdr-scene-threshold-low": number(0, 20),
  "hdr-scene-threshold-high": number(0, 20),
  "hdr-contrast-recovery": number(0, 2),
  "hdr-contrast-smoothness": number(1, 100),
  "allow-delayed-peak-detect": flag,
  "target-colorspace-hint": oneOf("auto", "yes", "no"),
  "target-colorspace-hint-mode": oneOf("target", "source", "source-dynamic"),
  "target-peak": (value) => value === "auto" || (/^\d+$/.test(value) && Number(value) >= 10 && Number(value) <= 10000),
  "target-contrast": (value) => value === "auto" || value === "inf" || (/^\d+$/.test(value) && Number(value) >= 10 && Number(value) <= 1000000),
  "target-trc": word,
  "target-prim": word,
  "tone-mapping": oneOf("auto", "clip", "mobius", "reinhard", "hable", "gamma", "linear", "spline", "bt.2390", "bt.2446a", "st2094-40", "st2094-10"),
  "tone-mapping-param": (value) => value === "default" || number(0, 100)(value),
  "tone-mapping-max-boost": number(1, 10),
  "gamut-mapping-mode": word,
  "inverse-tone-mapping": flag,
  "icc-profile-auto": flag,
  "hwdec": oneOf("no", "auto", "auto-safe", "auto-copy", "d3d11va", "d3d11va-copy", "nvdec", "nvdec-copy"),
  // Only the format filter: it can drop Dolby Vision, HDR10+ or film-grain metadata.
  "vf": (value) => value === "" || /^format=[a-z0-9]+=[a-z0-9.-]+(:[a-z0-9]+=[a-z0-9.-]+)*$/.test(value),
  "deband": flag,
  "scale": word,
  "dscale": word,
  "cscale": word,
  "scale-antiring": number(0, 1),
  "dither": oneOf("fruit", "ordered", "error-diffusion", "no"),
  "dither-depth": oneOf("no", "auto", "8", "10"),
  "video-sync": oneOf("audio", "display-resample", "display-resample-vdrop", "display-resample-desync", "display-tempo", "display-vdrop", "display-adrop", "display-desync", "desync"),
  "interpolation": flag,
  // framedrop=no shows whether start-up "frames dropped=" are mpv's own late-frame drops.
  "framedrop": oneOf("no", "vo", "decoder", "decoder+vo"),
  ...LAUNCH_OPTIONS,
};

export function debugOptionsPath(): string {
  return path.join(getDataDir(), DEBUG_OPTIONS_FILE);
}

let lastReport = "";

/** The valid overrides in file order (last one wins), or an empty map when there is no file. */
export function readDebugOptions(): Map<string, string> {
  const options = new Map<string, string>();
  if (process.platform !== "win32" || !isLabEnabled("diagnostics")) return options;
  let text: string;
  try {
    text = fs.readFileSync(debugOptionsPath(), "utf8");
  } catch {
    return options;
  }
  const rejected: string[] = [];
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim().replace(/^--/, "");
    if (!line) continue;
    const separator = line.indexOf("=");
    const name = (separator < 0 ? line : line.slice(0, separator)).trim();
    const value = separator < 0 ? "" : line.slice(separator + 1).trim().replace(/^"(.*)"$/, "$1");
    const check = RUNTIME_OPTIONS[name];
    if (separator < 0 || !check || !(check instanceof RegExp ? check.test(value) : check(value))) {
      rejected.push(line.slice(0, 80));
      continue;
    }
    options.set(name, value);
  }
  const report = `${[...options].map(([name, value]) => `${name}=${value}`).join(" ")} | rejected: ${rejected.join(", ") || "none"}`;
  if (report !== lastReport) {
    lastReport = report;
    diagnosticLog("app", `[playback] ${new Date().toISOString()} debug video options from ${debugOptionsPath()}: ${report}`);
  }
  return options;
}

/** Launch arguments for the overrides mpv only reads when it creates the video output. */
export function debugLaunchArgs(): string[] {
  return [...readDebugOptions()].filter(([name]) => name in LAUNCH_OPTIONS).map(([name, value]) => `--${name}=${value}`);
}
