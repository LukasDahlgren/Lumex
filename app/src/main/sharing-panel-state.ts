/** Turns live sharing activity into the menu bar panel's view. Pure, so it can be tested without Electron. */
import type { BrowserAccessMode, DlnaState, SharingActivity, SharingActivityClient, TransferJob } from "../shared/types";
import { WEB_SHARE_BROWSER_DEFAULTS } from "../shared/web-share-browser";
import { normalizeMac } from "./lan-mac";
import type {
  HostAction, HostSharing, RemoteHostSharing, SharingAwayKind, SharingLimit, SharingPanelAction, SharingPanelStream, SharingPanelSwitch, SharingPanelTransfer, SharingSwitchState,
} from "../shared/sharing-panel";

export interface PanelMovie {
  title: string;
  resolution?: string | null;
  hdr?: string | null;
  posterUrl?: string | null;
}

export interface SharingPanelInput {
  activity: SharingActivity;
  dlna: DlnaState;
  browserOn: boolean;
  /** Switches with a change still in flight. */
  busy: ReadonlySet<SharingPanelSwitch>;
  movie: (relPath: string) => PanelMovie | null;
  limit: SharingLimit;
  /** Who can reach browser streaming on this computer ("tailscale" or "public"), when known. */
  accessMode?: BrowserAccessMode;
  /** What this computer is reading from the cloud drive right now. */
  driveBitsPerSecond: number;
  /** At home and Away from home, when this Lumex has those switches. */
  home?: { on: boolean; error?: string };
  away?: { on: boolean; error?: string };
  awayKind?: SharingAwayKind;
}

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
  const posterUrl = httpsUrl(found?.posterUrl);
  return {
    title: found?.title || relPath?.split("/").pop()?.replace(/\.[a-z0-9]{2,4}$/i, ""),
    ...(found?.resolution ? { resolution: found.resolution } : {}),
    ...(found?.hdr ? { hdr: found.hdr } : {}),
    ...(posterUrl ? { posterUrl } : {}),
  };
}

function clientStream(c: SharingActivityClient, input: SharingPanelInput): SharingPanelStream | null {
  if (!(c.activeStreams > 0) || !c.relPath) return null;
  const { title, ...specs } = movieFields(c.relPath, input.movie);
  return {
    id: `${c.source}:${c.key}`,
    source: "dlna",
    title: title || "Movie",
    device: tvName(c.key, c.userAgent, input.dlna),
    status: "Streaming",
    delivery: c.delivery ?? "direct",
    ...specs,
    bitsPerSecond: c.bitsPerSecond,
  };
}

export function buildSharingPanelState(input: SharingPanelInput): HostSharing {
  const { activity, dlna, browserOn, busy } = input;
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
      device: s.deviceName || "Browser",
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
  const publicUrl = (input.away?.on ?? browserOn) ? httpsUrl(activity.browser?.publicUrl) : undefined;
  const way = (name: "home" | "away", value: { on: boolean; error?: string } | undefined): SharingSwitchState | undefined =>
    value ? { on: value.on, busy: busy.has(name), ...(value.error ? { error: value.error } : {}) } : undefined;
  const home = way("home", input.home);
  const away = way("away", input.away);
  return {
    switches: {
      browser: { on: browserOn, busy: busy.has("browser") },
      // The removed TV app's switch. Fleet and Lumex versions that still have it read this.
      tv: { on: false, busy: false },
      dlna: {
        on: dlna.status === "running" || dlna.status === "starting",
        busy: busy.has("dlna") || dlna.status === "starting" || dlna.status === "stopping",
        ...(dlna.error ? { error: dlna.error } : {}),
      },
    },
    ...(home ? { home } : {}),
    ...(away ? { away } : {}),
    ...(input.awayKind === "tailscale" || input.awayKind === "domain" ? { awayKind: input.awayKind } : {}),
    pending: (dlna.pendingDevices ?? []).map((d) => ({ ip: d.ip, name: tvName(d.ip, d.userAgent, dlna) })),
    streams,
    bitsPerSecond: activity.totals.bitsPerSecond,
    limit: input.limit,
    health: {
      driveBitsPerSecond: input.driveBitsPerSecond,
      conversions: activity.conversions?.active ?? activity.browser?.totals.activeTranscodes ?? 0,
      maxConversions: activity.conversions?.max ?? activity.browser?.limits.maxTranscodes ?? WEB_SHARE_BROWSER_DEFAULTS.maxTranscodes,
    },
    ...(input.accessMode === "tailscale" || input.accessMode === "public" ? { accessMode: input.accessMode } : {}),
    ...(publicUrl ? { publicUrl } : {}),
  };
}

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DELIVERIES = new Set(["direct", "remux", "transcode"]);
const LAN_IP_RE = /^(?:10\.(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])|172\.(?:1[6-9]|2[0-9]|3[01])|192\.168)\.(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
const MAX_PENDING = 20;

const record = (raw: unknown): Record<string, unknown> =>
  (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {});
const text = (raw: unknown, max = 300): string => (typeof raw === "string" ? raw.slice(0, max) : "");
const amount = (raw: unknown): number => (typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0);

function httpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 300 || !/^https:\/\/\S+$/.test(raw)) return undefined;
  try {
    const { username, password } = new URL(raw);
    return username || password ? undefined : raw;
  } catch {
    return undefined;
  }
}

/** The same values the TVs (DLNA) settings accept. */
export function parseSharingLimit(raw: unknown): SharingLimit | null {
  const { maxBitrateMbps: mbps, maxResolution } = record(raw);
  if (typeof mbps !== "number" || !Number.isInteger(mbps) || (mbps !== 0 && (mbps < 8 || mbps > 200))) return null;
  if (maxResolution !== 0 && maxResolution !== 720 && maxResolution !== 1080) return null;
  return { maxBitrateMbps: mbps, maxResolution };
}

function parseHealth(raw: unknown): HostSharing["health"] {
  const { driveBitsPerSecond, conversions, maxConversions } = record(raw);
  const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1000;
  return typeof driveBitsPerSecond === "number" && count(conversions) && count(maxConversions)
    ? { driveBitsPerSecond: Math.min(amount(driveBitsPerSecond), 10 ** 12), conversions, maxConversions } : undefined;
}

function parseMacs(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : []).flatMap((mac) => normalizeMac(mac) ?? []).slice(0, 4);
}

/**
 * The parts of a report that came after its first version, within the sync server's limits. A host uses it
 * on what it sends too: the server refuses a whole report for one bad field.
 */
function parseWay(raw: unknown): SharingSwitchState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const s = record(raw);
  if (typeof s.on !== "boolean") return undefined;
  return { on: s.on, busy: s.busy === true, ...(text(s.error) ? { error: text(s.error) } : {}) };
}

export function parseHostDetails(raw: unknown): Pick<HostSharing, "pending" | "limit" | "health" | "accessMode" | "publicUrl" | "macs" | "home" | "away" | "awayKind"> {
  const state = record(raw);
  const limit = parseSharingLimit(state.limit);
  const health = parseHealth(state.health);
  const accessMode = state.accessMode === "tailscale" || state.accessMode === "public" ? state.accessMode : undefined;
  const publicUrl = httpsUrl(state.publicUrl);
  const macs = parseMacs(state.macs);
  const home = parseWay(state.home);
  const away = parseWay(state.away);
  const awayKind = state.awayKind === "tailscale" || state.awayKind === "domain" ? state.awayKind : undefined;
  return {
    pending: (Array.isArray(state.pending) ? state.pending : []).map(record)
      .filter((d) => LAN_IP_RE.test(text(d.ip))).slice(0, MAX_PENDING)
      .map((d) => ({ ip: text(d.ip), name: [...text(d.name)].slice(0, 100).join("") || `TV at ${text(d.ip)}` })),
    ...(limit ? { limit } : {}),
    ...(health ? { health } : {}),
    ...(accessMode ? { accessMode } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(macs.length ? { macs } : {}),
    ...(home ? { home } : {}),
    ...(away ? { away } : {}),
    ...(awayKind ? { awayKind } : {}),
  };
}

function parseStream(raw: unknown): SharingPanelStream | null {
  const s = record(raw);
  const { source } = s;
  if (!text(s.id) || !DELIVERIES.has(text(s.delivery)) || (source !== "browser" && source !== "tv" && source !== "dlna")) return null;
  const optional = Object.fromEntries((["resolution", "hdr", "target", "playbackId"] as const)
    .flatMap((key) => (text(s[key]) ? [[key, text(s[key])]] : [])));
  const posterUrl = httpsUrl(s.posterUrl);
  return {
    id: text(s.id),
    source,
    title: text(s.title) || "Movie",
    device: text(s.device),
    status: text(s.status),
    delivery: s.delivery as SharingPanelStream["delivery"],
    ...optional,
    ...(posterUrl ? { posterUrl } : {}),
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
    const switchState = (name: "browser" | "tv" | "dlna") => {
      const s = record(record(state.switches)[name]);
      return { on: s.on === true, busy: s.busy === true, ...(text(s.error) ? { error: text(s.error) } : {}) };
    };
    return [{
      deviceId,
      deviceName: text(deviceName, 80) || "Another computer",
      switches: { browser: switchState("browser"), tv: switchState("tv"), dlna: switchState("dlna") },
      streams: (Array.isArray(state.streams) ? state.streams : []).flatMap((s) => parseStream(s) ?? []),
      bitsPerSecond: amount(state.bitsPerSecond),
      ...parseHostDetails(state),
      results: (Array.isArray(state.results) ? state.results : []).map(record)
        .map((r) => ({ id: text(r.id), ok: r.ok === true, ...(text(r.message) ? { message: text(r.message) } : {}) })),
    }];
  });
}

const TRANSFER_KIND_LABEL: Record<string, string> = {
  copyurl: "URL download",
  copy: "Upload",
  upload: "Upload",
  move: "Move",
  "import-cloud": "Cloud import",
  download: "Download",
  clean: "Clean",
  subtitles: "Subtitles",
};

const TRANSFER_STATUS_RANK: Record<SharingPanelTransfer["status"], number> = {
  running: 0,
  paused: 1,
  queued: 2,
};

function transferTitle(filename: string | undefined): string {
  const base = String(filename || "").split(/[\\/]/).pop()?.trim() ?? "";
  const stripped = base.replace(/\.[a-z0-9]{2,4}$/i, "").trim();
  return (stripped || base || "Transfer").slice(0, 140);
}

function transferPercent(job: TransferJob): number | undefined {
  if (job.conversion && typeof job.conversion.fraction === "number" && Number.isFinite(job.conversion.fraction)) {
    return Math.round(Math.min(1, Math.max(0, job.conversion.fraction)) * 100);
  }
  const raw = job.stats?.percentage ?? job.stats?.percent;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.round(Math.min(100, Math.max(0, raw)));
  }
  const bytes = job.stats?.bytes ?? 0;
  const total = job.stats?.totalBytes ?? 0;
  if (bytes > 0 && total > 0 && Number.isFinite(bytes) && Number.isFinite(total)) {
    return Math.round(Math.min(100, Math.max(0, (bytes / total) * 100)));
  }
  return undefined;
}

/** Active user-facing transfers for the menu bar panel (running, paused, queued). */
export function buildPanelTransfers(jobs: Record<string, TransferJob>): SharingPanelTransfer[] {
  const active: Array<{ item: SharingPanelTransfer; startedAt: number }> = [];
  for (const [id, job] of Object.entries(jobs || {})) {
    if (!job) continue;
    if (job.status !== "running" && job.status !== "paused" && job.status !== "queued") continue;
    const percent = transferPercent(job);
    const speed = job.status === "running"
      ? (amount(job.stats?.speed) || amount(job.sourceStats?.speed))
      : 0;
    const rawEta = job.status === "running" ? (job.conversion?.eta ?? job.stats?.eta) : null;
    const etaSec = typeof rawEta === "number" && Number.isFinite(rawEta) && rawEta > 0 ? Math.round(rawEta) : undefined;
    const deviceName = job.remote && typeof job.deviceName === "string" && job.deviceName.trim()
      ? job.deviceName.trim().slice(0, 80)
      : undefined;
    active.push({
      startedAt: typeof job.startedAt === "number" && Number.isFinite(job.startedAt) ? job.startedAt : Number.MAX_SAFE_INTEGER,
      item: {
        id: job.id || id,
        title: job.filename || job.stats?.name
          ? transferTitle(job.filename || job.stats?.name || undefined)
          : job.kind === "copyurl" ? "Fetching name…" : transferTitle(undefined),
        kind: (job.kind && TRANSFER_KIND_LABEL[job.kind]) || "Transfer",
        status: job.status,
        ...(percent !== undefined ? { percent } : {}),
        ...(speed > 0 ? { bytesPerSecond: speed } : {}),
        ...(etaSec !== undefined ? { etaSec } : {}),
        ...(deviceName ? { deviceName } : {}),
      },
    });
  }
  active.sort((a, b) => TRANSFER_STATUS_RANK[a.item.status] - TRANSFER_STATUS_RANK[b.item.status]
    || a.startedAt - b.startedAt
    || a.item.title.localeCompare(b.item.title));
  return active.map((entry) => entry.item);
}

/** Whether one computer may ask this of another. The rest is only for the panel's own Mac. */
export function isHostAction(action: SharingPanelAction | null): action is HostAction {
  return action?.type === "switch" || action?.type === "stop-stream" || action?.type === "answer-tv" || action?.type === "set-limit" ||
    action?.type === "set-access-mode" || action?.type === "wake";
}

/** The panel is its own page, so what it sends is checked before anything acts on it. */
export function parseSharingPanelAction(raw: unknown): SharingPanelAction | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  switch (a.type) {
    case "switch":
      return (a.name === "browser" || a.name === "tv" || a.name === "dlna" || a.name === "home" || a.name === "away") && typeof a.on === "boolean"
        ? { type: "switch", name: a.name, on: a.on } : null;
    case "wake": {
      const macs = parseMacs(a.macs);
      return macs.length ? { type: "wake", macs } : null;
    }
    case "stop-stream":
      return typeof a.playbackId === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(a.playbackId)
        ? { type: "stop-stream", playbackId: a.playbackId } : null;
    case "answer-tv":
      return typeof a.ip === "string" && LAN_IP_RE.test(a.ip) && (a.decision === "allow-once" || a.decision === "remember" || a.decision === "block")
        ? { type: "answer-tv", ip: a.ip, decision: a.decision } : null;
    case "set-limit": {
      const limit = parseSharingLimit(a);
      return limit && { type: "set-limit", ...limit };
    }
    case "set-access-mode":
      return a.mode === "tailscale" || a.mode === "public" ? { type: "set-access-mode", mode: a.mode } : null;
    case "choose-computer":
      return typeof a.id === "string" && (a.id === "" || DEVICE_ID_RE.test(a.id)) ? { type: "choose-computer", id: a.id } : null;
    case "forget-host":
    case "copy-link":
    case "open-sharing":
    case "open-lumex":
    case "quit":
      return { type: a.type };
    default:
      return null;
  }
}
