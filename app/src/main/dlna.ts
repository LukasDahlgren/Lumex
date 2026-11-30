import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { DlnaState } from "../shared/types";
import { getResolvedBins, REMOTE } from "./config";
import { diagnosticLog } from "./diagnostic-log";

let state: DlnaState = { status: "stopped", name: "GWatch" };
let server: ChildProcess | null = null;

export function getDlnaState(): DlnaState {
  return state;
}

export function startDlnaServer(requestedName: unknown, onState: (state: DlnaState) => void): void {
  if (server) return;

  const name = typeof requestedName === "string" ? requestedName.trim() || "GWatch" : "GWatch";
  if (name.length > 64 || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(name)) {
    throw new Error("Enter a name of up to 64 characters without control characters.");
  }
  // rclone's device description inserts the friendly name into a plain-text XML template.
  const xmlName = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

  const publish = (status: DlnaState["status"], error?: string) => {
    state = { status, name, error };
    onState(state);
  };
  const rclone = getResolvedBins(true).rclone;
  if (!rclone) {
    publish("stopped", "rclone was not found. Install rclone to start TV Sharing.");
    return;
  }

  const child = spawn(rclone, [
    "serve", "dlna", REMOTE, `--name=${xmlName}`, "--read-only",
    "--buffer-size", "128M", "--vfs-read-chunk-size", "64M",
    "--vfs-read-chunk-size-limit", "2G", "--dir-cache-time", "24h",
    "--poll-interval", "0", "-v",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  server = child;
  publish("starting");

  let error = "";
  const startup = setTimeout(() => {
    if (state.status !== "starting") return;
    error ||= "TV Sharing did not start within 15 seconds.";
    child.kill();
  }, 15_000);

  createInterface({ input: child.stderr }).on("line", (line) => {
    diagnosticLog("app", `[DLNA] ${line}`);
    if (/\b(?:ERROR\s*:|CRITICAL\s*:|Failed to)/i.test(line)) error = line;
    if (state.status === "starting" && !child.killed && line.includes("Started SSDP on ")) {
      clearTimeout(startup);
      publish("running");
    }
  });
  child.on("error", (err) => { error = err.message; });
  child.once("close", (code) => {
    clearTimeout(startup);
    server = null;
    const failure = state.status === "stopping" ? undefined : error || `TV Sharing stopped unexpectedly (code ${code ?? "unknown"}).`;
    publish("stopped", failure);
  });
}

export function stopDlnaServer(onState?: (state: DlnaState) => void): void {
  if (!server || state.status === "stopping") return;
  if (!server.kill()) return;
  state = { status: "stopping", name: state.name };
  onState?.(state);
}
