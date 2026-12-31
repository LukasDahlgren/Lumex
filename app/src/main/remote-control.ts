/**
 * Sharing control between the owner's computers, through the sync server they all sign in to.
 *
 * Host side: reports this computer's sharing state and carries out what another computer asks. It does
 * nothing until the owner allows it on this computer. The choice stays here and is never synced, so no
 * other computer can grant itself control.
 * Panel side: lists the computers that allow it and sends them the actions in HostAction.
 */
import path from "node:path";
import type { RemoteControlStatus } from "../shared/types";
import type { HostAction, HostSharing, RemoteHostSharing, SharingPanelActionResult } from "../shared/sharing-panel";
import { getDataDir } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import { isLabEnabled, labDisabledError } from "./labs";
import { isHostAction, parseHostDetails, parseRemoteHosts, parseSharingPanelAction } from "./sharing-panel-state";

export type RemoteAction = HostAction;

export interface RemoteControlConfig {
  url: string;
  token: string;
  deviceId: string;
  deviceName: string;
  request?: typeof fetch;
  settingsFile?: string;
}

/** What the host side needs from the sharing services. */
export interface RemoteControlHost {
  getSharing: () => HostSharing;
  act: (action: RemoteAction) => Promise<SharingPanelActionResult>;
}

const IDLE_REPORT_MS = 10_000;
const WATCHED_REPORT_MS = 1_500;
const ERROR_RETRY_MS = 15_000;
const UNSUPPORTED_RETRY_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 5_000;
/** Longer than the server keeps an uncollected command, so giving up means it will not happen later. */
const ANSWER_TIMEOUT_MS = 25_000;
const ANSWER_POLL_MS = 1_000;
const MAX_RESULTS = 10;

class UnsupportedServerError extends Error {}

let config: RemoteControlConfig | null = null;
let host: RemoteControlHost | null = null;
let timer: NodeJS.Timeout | null = null;
let reporting = false;
let problem: string | undefined;
let results: Array<{ id: string; ok: boolean; message?: string }> = [];
let hosts: RemoteHostSharing[] = [];

const settingsFile = () => config?.settingsFile ?? path.join(getDataDir(), "remote-control.json");
const isAllowed = () => readJsonFile<{ allowed?: unknown }>(settingsFile())?.allowed === true;
/** Unit tests pass a mock `request`; production calls are gated by the `remoteHost` Labs toggle. */
const isActive = () => Boolean(config?.request) || isLabEnabled("remoteHost");

async function call(route: string, body?: unknown): Promise<unknown> {
  if (!config) throw new Error("Cloud sync is not set up.");
  const response = await (config.request ?? fetch)(`${config.url}/api/remote-control/${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${config.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 404) throw new UnsupportedServerError("Update your sync server to control sharing between computers.");
  // The app checks an action before sending it, so a refused one is newer than the server.
  if (response.status === 422 && route === "command") throw new UnsupportedServerError("Update your sync server to do this from here.");
  if (response.status === 409) throw new Error("That computer is not available right now.");
  if (!response.ok) throw new Error("The sync server could not do that.");
  return response.json();
}

// ---------- This computer as a host ----------

function schedule(delayMs: number): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!config || !host || !isActive() || !isAllowed()) return;
  timer = setTimeout(() => void report(), delayMs);
  timer.unref();
}

/** Text limits match the sync server, which refuses the whole report otherwise. */
function reportState(source: RemoteControlHost) {
  const sharing = source.getSharing();
  const { switches, streams, bitsPerSecond } = sharing;
  const trim = (value: string, max: number) => [...value].slice(0, max).join("");
  return {
    switches: Object.fromEntries(Object.entries(switches).map(([name, s]) =>
      [name, { ...s, ...(s.error ? { error: trim(s.error, 300) } : {}) }])),
    streams: streams.slice(0, 50).map((s) => ({ ...s, title: trim(s.title, 300), device: trim(s.device, 100) })),
    bitsPerSecond,
    ...parseHostDetails(sharing),
    results,
  };
}

async function runCommand(raw: unknown): Promise<void> {
  const { id, action: rawAction } = (raw ?? {}) as { id?: unknown; action?: unknown };
  if (typeof id !== "string" || !host) return;
  const action = parseSharingPanelAction(rawAction);
  let result: SharingPanelActionResult;
  if (!isAllowed()) result = { ok: false, message: "That computer no longer allows this." };
  else if (!isHostAction(action)) result = { ok: false, message: "That computer needs a newer Lumex." };
  else {
    try {
      result = await host.act(action);
    } catch (err) {
      result = { ok: false, message: err instanceof Error ? err.message : "That did not work." };
    }
  }
  results = [...results, { id, ok: result.ok, ...(result.message ? { message: result.message.slice(0, 300) } : {}) }].slice(-MAX_RESULTS);
}

async function report(): Promise<void> {
  const current = config;
  if (!current || !host || reporting || !isActive() || !isAllowed()) return;
  reporting = true;
  let next = IDLE_REPORT_MS;
  try {
    const reply = await call("report", { deviceId: current.deviceId, deviceName: current.deviceName, state: reportState(host) }) as
      { watched?: unknown; commands?: unknown };
    if (config !== current) return; // The connection changed meanwhile.
    problem = undefined;
    if (reply.watched === true) next = WATCHED_REPORT_MS;
    const commands = Array.isArray(reply.commands) ? reply.commands : [];
    for (const command of commands) await runCommand(command);
    if (commands.length) next = 0; // Answer right away.
    // Turned off while this report was on its way: it put this computer back on the list.
    if (!isAllowed()) await call("remove", { deviceId: current.deviceId });
  } catch (err) {
    problem = err instanceof UnsupportedServerError ? err.message : "Could not reach your sync server.";
    next = err instanceof UnsupportedServerError ? UNSUPPORTED_RETRY_MS : ERROR_RETRY_MS;
  } finally {
    reporting = false;
    // A replaced connection could not report while this one was busy.
    schedule(config === current ? next : 0);
  }
}

export function getRemoteControlStatus(): RemoteControlStatus {
  if (!isActive()) return { available: false, allowed: false };
  const allowed = isAllowed();
  return { available: config !== null, allowed, ...(allowed && problem ? { problem } : {}) };
}

export async function setRemoteControlAllowed(allowed: unknown): Promise<RemoteControlStatus> {
  if (!isActive()) throw new Error(labDisabledError("remoteHost"));
  if (typeof allowed !== "boolean") throw new Error("Invalid value.");
  if (allowed && !config) throw new Error("Set up cloud sync first.");
  writeJsonAtomic(settingsFile(), { allowed });
  problem = undefined;
  if (allowed) {
    await report();
  } else {
    schedule(0); // Clears the timer.
    // If this fails, the server forgets this computer by itself within a minute.
    if (config) await call("remove", { deviceId: config.deviceId }).catch(() => undefined);
  }
  return getRemoteControlStatus();
}

export function registerRemoteControlHost(next: RemoteControlHost): void {
  host = next;
  schedule(0);
}

export function startRemoteControl(next: RemoteControlConfig): void {
  config = next;
  schedule(0);
}

/** Suspends or resumes remote control when the `remoteHost` Labs toggle changes, without touching remote-control.json. */
export function syncRemoteControlLabState(): void {
  if (!isActive()) {
    if (timer) clearTimeout(timer);
    timer = null;
    hosts = [];
    results = [];
    problem = undefined;
    return;
  }
  schedule(0);
}

export function stopRemoteControl(): void {
  config = null;
  if (timer) clearTimeout(timer);
  timer = null;
  hosts = [];
  results = [];
  problem = undefined;
}

// ---------- The panel, controlling another computer ----------

export function getRemoteHosts(): RemoteHostSharing[] {
  return isActive() ? hosts : [];
}

/**
 * Hosts report more often while something keeps asking, unless `watch` is false. A failed refresh rejects
 * and keeps the previous list.
 */
export async function refreshRemoteHosts({ watch = true }: { watch?: boolean } = {}): Promise<void> {
  if (!isActive()) {
    hosts = [];
    return;
  }
  const current = config;
  if (!current) return;
  const reply = await call(`hosts?excludeDevice=${encodeURIComponent(current.deviceId)}${watch ? "" : "&watch=false"}`) as { hosts?: unknown };
  if (config !== current) return;
  hosts = parseRemoteHosts(reply.hosts);
}

/** Resolves once the other computer says how it went. */
export async function sendRemoteAction(deviceId: string, action: RemoteAction): Promise<SharingPanelActionResult> {
  if (!isActive()) return { ok: false, message: labDisabledError("remoteHost") };
  const { id } = await call("command", { deviceId, action }) as { id?: unknown };
  const deadline = Date.now() + ANSWER_TIMEOUT_MS;
  while (config && isActive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, ANSWER_POLL_MS));
    await refreshRemoteHosts().catch(() => undefined);
    const result = hosts.find((h) => h.deviceId === deviceId)?.results.find((r) => r.id === id);
    if (result) return { ok: result.ok, ...(result.message ? { message: result.message } : {}) };
  }
  return { ok: false, message: "The other computer did not answer." };
}
