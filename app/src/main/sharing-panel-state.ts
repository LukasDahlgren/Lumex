/** Turns live sharing activity into the menu bar panel's view. Pure, so it can be tested without Electron. */
import type { DlnaState, SharingActivity, SharingActivityClient } from "../shared/types";
import type { WebShareState } from "../shared/web-share-protocol";
import type { RemoteHostSharing, SharingPanelAction, SharingPanelState, SharingPanelStream, SharingPanelSwitch } from "../shared/sharing-panel";

export interface PanelMovie {
  title: string;
  resolution?: string | null;
  hdr?: string | null;
}

export interface SharingPanelInput {
  activity: SharingActivity;
  dlna: DlnaState;
  web: WebShareState;
  browserOn: boolean;
  /** Switches with a change still in flight. */
  busy: ReadonlySet<SharingPanelSwitch>;
  movie: (relPath: string) => PanelMovie | null;
}

const WATCHING = new Set(["playing", "paused", "buffering", "loading"]);
const STATUS_LABEL: Record<string, string> = {
  playing: "Playing",
  paused: "Paused",
  buffering: "Buffering",
  loading: "Loading",
};

const TV_NAMES: Array<[RegExp, string]> = [
  [/samsung|tizen/i, "Samsung TV"],
  [/webos|\blge?\b/i, "LG TV"],
  [/bravia|sony/i, "Sony TV"],
  [/philips/i, "Philips TV"],
  [/panasonic|viera/i, "Panasonic TV"],
  [/hisense|vidaa/i, "Hisense TV"],
];

function tvName(ip: string, userAgent: string | undefined, dlna: DlnaState): string {
  const label = dlna.allowedIps?.find((d) => d.ip === ip)?.label;
  return label || TV_NAMES.find(([re]) => re.test(userAgent || ""))?.[1] || `TV at ${ip}`;
}

/** "20mbps" -> "20 Mbps"; "original" says nothing about a converted stream. */
function targetLabel(quality: string | undefined): string | undefined {
  if (!quality || quality === "original") return undefined;
  const mbps = /^(\d{1,3})mbps$/.exec(quality);
  return mbps ? `${mbps[1]} Mbps` : quality;
}

function movieFields(relPath: string | undefined, movie: SharingPanelInput["movie"]) {
  const found = relPath ? movie(relPath) : null;
  return {
    title: found?.title || relPath?.split("/").pop()?.replace(/\.[a-z0-9]{2,4}$/i, ""),
    ...(found?.resolution ? { resolution: found.resolution } : {}),
    ...(found?.hdr ? { hdr: found.hdr } : {}),
  };
}

function clientStream(c: SharingActivityClient, input: SharingPanelInput): SharingPanelStream | null {
  const status = c.player?.status;
  if (!(c.activeStreams > 0 || (status && WATCHING.has(status))) || !c.relPath) return null;
  const { title, ...specs } = movieFields(c.relPath, input.movie);
  return {
    id: `${c.source}:${c.key}`,
    source: c.source === "dlna" ? "dlna" : "tv",
    title: title || "Movie",
    device: c.source === "dlna" ? tvName(c.key, c.userAgent, input.dlna) : c.name || "Unnamed device",
    status: (status && STATUS_LABEL[status]) || "Streaming",
    delivery: c.delivery ?? "direct",
    ...specs,
    bitsPerSecond: c.bitsPerSecond,
    ...(c.player ? { positionSec: c.player.positionSec } : {}),
    ...(c.player?.durationSec ? { durationSec: c.player.durationSec } : {}),
  };
}

export function buildSharingPanelState(input: SharingPanelInput): SharingPanelState {
  const { activity, dlna, web, browserOn, busy } = input;
  const streams: SharingPanelStream[] = [];
  for (const s of activity.browser?.streams ?? []) {
    // A movie page loads ahead before anyone presses Play.
    if (s.preloading || s.status === "ended") continue;
    const { title, ...specs } = movieFields(s.relPath, input.movie);
    const target = s.delivery === "transcode" ? targetLabel(s.quality) : undefined;
    streams.push({
      id: `browser:${s.playbackId}`,
      source: "browser",
      title: s.title || title || "Movie",
      device: "Browser",
      status: (s.status && STATUS_LABEL[s.status]) || "Streaming",
      delivery: s.delivery,
      ...specs,
      ...(target ? { target } : {}),
      bitsPerSecond: s.bitsPerSecond,
      ...(s.positionSec !== undefined ? { positionSec: s.positionSec } : {}),
      ...(s.durationSec ? { durationSec: s.durationSec } : {}),
      playbackId: s.playbackId,
    });
  }
  for (const c of activity.clients) {
    const stream = clientStream(c, input);
    if (stream) streams.push(stream);
  }
  return {
    computers: [],
    computer: "",
    switches: {
      browser: { on: browserOn, busy: busy.has("browser") },
      tv: { on: web.running, busy: busy.has("tv"), ...(web.error ? { error: web.error } : {}) },
      dlna: {
        on: dlna.status === "running" || dlna.status === "starting",
        busy: busy.has("dlna") || dlna.status === "starting" || dlna.status === "stopping",
        ...(dlna.error ? { error: dlna.error } : {}),
      },
    },
    ...(web.running && web.pairingCode ? { pairingCode: web.pairingCode } : {}),
    pending: (dlna.pendingDevices ?? []).map((d) => ({ ip: d.ip, name: tvName(d.ip, d.userAgent, dlna) })),
    streams,
    bitsPerSecond: activity.totals.bitsPerSecond,
  };
}

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DELIVERIES = new Set(["direct", "remux", "transcode"]);

const record = (raw: unknown): Record<string, unknown> =>
  (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {});
const text = (raw: unknown, max = 300): string => (typeof raw === "string" ? raw.slice(0, max) : "");
const amount = (raw: unknown): number => (typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0);

function parseStream(raw: unknown): SharingPanelStream | null {
  const s = record(raw);
  const { source } = s;
  if (!text(s.id) || !DELIVERIES.has(text(s.delivery)) || (source !== "browser" && source !== "tv" && source !== "dlna")) return null;
  const optional = Object.fromEntries((["resolution", "hdr", "target", "playbackId"] as const)
    .flatMap((key) => (text(s[key]) ? [[key, text(s[key])]] : [])));
  return {
    id: text(s.id),
    source,
    title: text(s.title) || "Movie",
    device: text(s.device),
    status: text(s.status),
    delivery: s.delivery as SharingPanelStream["delivery"],
    ...optional,
    bitsPerSecond: amount(s.bitsPerSecond),
    ...(typeof s.positionSec === "number" ? { positionSec: amount(s.positionSec) } : {}),
    ...(amount(s.durationSec) ? { durationSec: amount(s.durationSec) } : {}),
  };
}

/** What the sync server says about the owner's other computers, reduced to the fields the panel uses. */
export function parseRemoteHosts(raw: unknown): RemoteHostSharing[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const { deviceId, deviceName, state: rawState } = record(item);
    if (typeof deviceId !== "string" || !DEVICE_ID_RE.test(deviceId)) return [];
    const state = record(rawState);
    const switchState = (name: SharingPanelSwitch) => {
      const s = record(record(state.switches)[name]);
      return { on: s.on === true, busy: s.busy === true, ...(text(s.error) ? { error: text(s.error) } : {}) };
    };
    return [{
      deviceId,
      deviceName: text(deviceName, 80) || "Another computer",
      switches: { browser: switchState("browser"), tv: switchState("tv"), dlna: switchState("dlna") },
      streams: (Array.isArray(state.streams) ? state.streams : []).flatMap((s) => parseStream(s) ?? []),
      bitsPerSecond: amount(state.bitsPerSecond),
      results: (Array.isArray(state.results) ? state.results : []).map(record)
        .map((r) => ({ id: text(r.id), ok: r.ok === true, ...(text(r.message) ? { message: text(r.message) } : {}) })),
    }];
  });
}

/** The panel is its own page, so what it sends is checked before anything acts on it. */
export function parseSharingPanelAction(raw: unknown): SharingPanelAction | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  switch (a.type) {
    case "switch":
      return (a.name === "browser" || a.name === "tv" || a.name === "dlna") && typeof a.on === "boolean"
        ? { type: "switch", name: a.name, on: a.on } : null;
    case "stop-stream":
      return typeof a.playbackId === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(a.playbackId)
        ? { type: "stop-stream", playbackId: a.playbackId } : null;
    case "answer-tv":
      return typeof a.ip === "string" && (a.decision === "allow-once" || a.decision === "remember" || a.decision === "block")
        ? { type: "answer-tv", ip: a.ip, decision: a.decision } : null;
    case "choose-computer":
      return typeof a.id === "string" && (a.id === "" || DEVICE_ID_RE.test(a.id)) ? { type: "choose-computer", id: a.id } : null;
    case "open-sharing":
    case "open-lumex":
    case "quit":
      return { type: a.type };
    default:
      return null;
  }
}
