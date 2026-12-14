import { nativeImage } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type {
  DlnaDeviceDecision,
  DlnaPendingDevice,
  DlnaSettings,
  DlnaShareMode,
  DlnaStartOptions,
  DlnaState,
  DlnaStopReason,
  MediaMeta,
} from "../shared/types";
import {
  buildVfsPlaybackArgs, createRcloneEnv, findFfmpeg, findFfprobe, getDlnaCacheDir, getResolvedBins,
  REMOTE, utcNowIso, VIDEO_EXTS,
} from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { createEphemeralRcAuth, trackRcDriveReads } from "./rclone/rc-stats";
import { sharingActivity } from "./sharing-activity";
import { createMacResolver, isApprovedFor, isBlockedFor, isMacChangedFor, learnMissingMac } from "./lan-mac";
import { protectWindowsPrivatePath } from "./windows-private-paths";
import {
  DlnaProxy,
  isRfc1918Ipv4,
  normalizeClientIp,
  sanitizeMediaRelPath,
} from "./dlna-proxy";
import { resolveDisplay, resolveMoviePoster } from "./media";
import { getProgress } from "./cloud-sync";
import { getResumeStart } from "./resume-position";
import { sidecarSrtPaths } from "./sidecar-subtitles";
import {
  getDlnaSettings as readStoreDlnaSettings,
  getLibrarySnapshot,
  getMetaCache,
  getSanitizedDrivePaths,
  updateDlnaSettings as writeStoreDlnaSettings,
} from "./store";

const RESOLUTION_LABEL_HEIGHT: Record<string, number> = { "4K": 2160, "1440p": 1440, "1080p": 1080, "720p": 720 };
let libraryMetaIndex: { builtAt: number; byPath: Map<string, MediaMeta> } | null = null;

/** Library metadata (duration, resolution) keyed by Drive path, rebuilt at most once a minute. */
function lookupLibraryMeta(relPath: string): MediaMeta | null {
  if (!libraryMetaIndex || Date.now() - libraryMetaIndex.builtAt > 60_000) {
    const byPath = new Map<string, MediaMeta>();
    // A Deep Cleaned copy gets a new cache entry under the same name, often without a duration
    // (streamed MKVs have none); fill its gaps from the older entries.
    for (const [key, meta] of Object.entries(getMetaCache())) {
      const name = key.split("|", 1)[0];
      if (!name || !meta || meta.error) continue;
      const merged: MediaMeta = { ...(byPath.get(name) ?? {}) };
      for (const [field, value] of Object.entries(meta)) {
        if (value !== null && value !== undefined) (merged as Record<string, unknown>)[field] = value;
      }
      byPath.set(name, merged);
    }
    libraryMetaIndex = { builtAt: Date.now(), byPath };
  }
  return libraryMetaIndex.byPath.get(relPath) ?? null;
}

const VPN_OR_VIRTUAL_IFACE_RE = /^(?:utun|tun|tap|wg|ppp|zt|tailscale|docker|br-|veth|virbr|vmnet|bridge|awdl|llw|anpi|lo)/i;
const PREFERRED_LAN_IFACE_RE = /^(?:en0|en1|eth0|wi-fi|wifi|ethernet)/i;
const DLNA_DEFAULT_PORT = 7879;
const NETWORK_CHECK_INTERVAL_MS = 5_000;
const IDLE_CHECK_INTERVAL_MS = 10_000;

export const DLNA_MEDIA_FILTER_ARGS = [
  "--exclude", ".*",
  "--exclude", "**/.**",
  "--include", "*.mkv",
  "--include", "*.mp4",
  "--include", "*.avi",
  "--include", "*.mov",
  "--include", "*.m4v",
  "--include", "*.webm",
  "--include", "*.ts",
  "--include", "*.m2ts",
  "--include", "*.wmv",
  "--include", "*.srt",
  "--exclude", "*",
];

let state: DlnaState = { status: "stopped", name: "Lumex" };
let server: ChildProcess | null = null;
let proxy: DlnaProxy | null = null;
let filesFromTempPath: string | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let networkTimer: NodeJS.Timeout | null = null;
let lastStateCallback: ((s: DlnaState) => void) | null = null;
let lastActivityAt = Date.now();
let pendingStopReason: DlnaStopReason | undefined;
let startGeneration = 0;

/** "Allow once" approvals for this share: IP -> MAC seen when allowed (null when unknown). */
const sessionAllowedIps = new Map<string, string | null>();
/** Cached ARP lookups so approvals can be bound to a device's MAC as well as its IP. */
const resolveClientMac = createMacResolver();

function sessionAllowedEntries(): Array<{ ip: string; mac?: string }> {
  return Array.from(sessionAllowedIps, ([ip, mac]) => (mac ? { ip, mac } : { ip }));
}

/**
 * Pick a private RFC 1918 LAN IPv4 address so DLNA never binds 0.0.0.0 across VPNs or public interfaces.
 */
export function selectPrivateLanAddress(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null {
  const candidates: Array<{ name: string; address: string; preferred: boolean }> = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!entries || VPN_OR_VIRTUAL_IFACE_RE.test(name)) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (entry.internal || (family !== "IPv4" && family !== "4")) continue;
      if (!isRfc1918Ipv4(entry.address)) continue;
      candidates.push({
        name,
        address: entry.address,
        preferred: PREFERRED_LAN_IFACE_RE.test(name),
      });
    }
  }
  candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred));
  return candidates[0]?.address ?? null;
}

function getEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function writeFilesFromTemp(paths: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-dlna-"));
  if (process.platform === "win32") {
    try { protectWindowsPrivatePath(dir, "directory"); } catch { /* best-effort */ }
  } else {
    try { fs.chmodSync(dir, 0o700); } catch { /* best-effort */ }
  }
  const filePath = path.join(dir, "files-from.txt");
  fs.writeFileSync(filePath, `${paths.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

function cleanupFilesFromTemp(): void {
  if (!filesFromTempPath) return;
  const target = filesFromTempPath;
  filesFromTempPath = null;
  try {
    fs.rmSync(path.dirname(target), { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}

function clearWatchTimers(): void {
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
  if (networkTimer) {
    clearInterval(networkTimer);
    networkTimer = null;
  }
}

function buildStateSnapshot(overrides: Partial<DlnaState> = {}): DlnaState {
  const settings = readStoreDlnaSettings();
  const next: DlnaState = {
    ...state,
    ...overrides,
    allowedIps: settings.allowedIps,
    blockedIps: settings.blockedIps,
    sessionAllowedIps: Array.from(sessionAllowedIps.keys()),
    pendingDevices: proxy ? proxy.getPendingDevices() : [],
    activeStreams: proxy ? proxy.getActiveStreams() : 0,
  };
  return next;
}

function publishState(overrides: Partial<DlnaState> = {}, onState?: (s: DlnaState) => void): DlnaState {
  state = buildStateSnapshot(overrides);
  const cb = onState || lastStateCallback;
  cb?.(state);
  return state;
}

export function getDlnaState(): DlnaState {
  return buildStateSnapshot();
}

export function getDlnaSettings(): DlnaSettings {
  return readStoreDlnaSettings();
}

export function updateDlnaSettings(patch: Partial<DlnaSettings>, onState?: (s: DlnaState) => void): DlnaSettings {
  const previous = readStoreDlnaSettings();
  const updated = writeStoreDlnaSettings(patch);
  // Only push changed caps, so saving unrelated settings keeps a single-movie share's own limits.
  if (
    updated.maxBitrateMbps !== previous.maxBitrateMbps ||
    updated.maxResolution !== previous.maxResolution
  ) {
    proxy?.setTranscodeLimits(updated.maxBitrateMbps, updated.maxResolution);
  }
  if ("startAtSeconds" in patch) {
    proxy?.setStartAtSeconds(updated.startAtSeconds ?? 0);
  }
  publishState(
    {
      requireApproval: updated.requireApproval,
      idleTimeoutMinutes: updated.idleTimeoutMinutes,
      maxBitrateMbps: updated.maxBitrateMbps,
      maxResolution: updated.maxResolution,
      startAtSeconds: updated.startAtSeconds,
      resumeFromProgress: updated.resumeFromProgress,
    },
    onState,
  );
  return updated;
}

/**
 * Name of the IPv4 loopback interface to confine rclone's SSDP to ("lo0" on macOS), or null.
 * rclone runs its own SSDP announcer on every interface by default and advertises a rootDesc on
 * its 127.0.0.1-only port, which LAN clients cannot reach. On Windows rclone (v1.70.3) refuses
 * "Loopback Pseudo-Interface 1" because Go doesn't flag it MULTICAST, and has no flag to turn SSDP
 * off, so there it keeps announcing and the proxy uses its own UUID instead (`distinctUuid`).
 */
export function selectLoopbackInterfaceName(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") return null;
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (entries?.some((e) => e.internal && e.address === "127.0.0.1")) return name;
  }
  return null;
}

export function buildRcloneDlnaArgs(opts: {
  internalPort: number;
  xmlName: string;
  filesFromPath?: string;
  ssdpInterface?: string | null;
}): string[] {
  const args = [
    "serve",
    "dlna",
    REMOTE,
    `--addr=127.0.0.1:${opts.internalPort}`,
    `--name=${opts.xmlName}`,
    "--read-only",
    ...buildVfsPlaybackArgs(),
    "--dir-cache-time", "24h",
    "--poll-interval", "0",
    "-v",
  ];
  // Keep rclone's SSDP off the LAN; the proxy's responder is the only announcer clients should see.
  if (opts.ssdpInterface) args.push(`--interface=${opts.ssdpInterface}`);
  if (opts.filesFromPath) {
    args.push("--files-from-raw", opts.filesFromPath);
  } else {
    args.push(...DLNA_MEDIA_FILTER_ARGS);
  }
  return args;
}

export function respondDlnaDevice(
  rawIp: string,
  decision: DlnaDeviceDecision,
  label?: string,
  onState?: (s: DlnaState) => void,
): DlnaState {
  const ip = normalizeClientIp(rawIp);
  if (!ip || ip === "127.0.0.1") {
    throw new Error("Invalid LAN device IP address.");
  }

  const pendingList: DlnaPendingDevice[] = proxy ? proxy.getPendingDevices() : [];
  const pendingEntry = pendingList.find((d) => d.ip === ip);
  const cleanLabel = typeof label === "string" && label.trim() ? label.trim().slice(0, 64) : undefined;
  const userAgent = pendingEntry?.userAgent;
  // Bind the decision to the hardware address the device was seen with, when the ARP cache had it.
  const mac = pendingEntry?.mac;

  const settings = readStoreDlnaSettings();
  const allowed = settings.allowedIps.filter((d) => d.ip !== ip);
  const blocked = settings.blockedIps.filter((d) => d.ip !== ip);

  if (decision === "allow-once") {
    sessionAllowedIps.set(ip, mac ?? null);
    writeStoreDlnaSettings({ blockedIps: blocked });
    proxy?.removePendingDevice(ip);
  } else if (decision === "remember") {
    sessionAllowedIps.delete(ip);
    allowed.push({
      ip,
      ...(mac ? { mac } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
      ...(userAgent ? { userAgent } : {}),
      addedAt: utcNowIso(),
    });
    writeStoreDlnaSettings({ allowedIps: allowed, blockedIps: blocked });
    proxy?.removePendingDevice(ip);
  } else if (decision === "block") {
    sessionAllowedIps.delete(ip);
    blocked.push({
      ip,
      ...(mac ? { mac } : {}),
      ...(cleanLabel ? { label: cleanLabel } : {}),
      ...(userAgent ? { userAgent } : {}),
      blockedAt: utcNowIso(),
    });
    writeStoreDlnaSettings({ allowedIps: allowed, blockedIps: blocked });
    proxy?.removePendingDevice(ip);
  } else if (decision === "remove") {
    sessionAllowedIps.delete(ip);
    writeStoreDlnaSettings({ allowedIps: allowed, blockedIps: blocked });
    proxy?.removePendingDevice(ip);
  } else {
    throw new Error("Invalid device decision.");
  }

  return publishState({}, onState);
}

export function startDlnaServer(
  requestedOptions: unknown,
  onState: (state: DlnaState) => void,
): void {
  if (server || proxy || state.status === "starting" || state.status === "stopping") return;
  lastStateCallback = onState;

  const settings = readStoreDlnaSettings();
  const opts: DlnaStartOptions =
    typeof requestedOptions === "string"
      ? { name: requestedOptions }
      : requestedOptions && typeof requestedOptions === "object"
        ? (requestedOptions as DlnaStartOptions)
        : {};

  const name = typeof opts.name === "string" ? opts.name.trim() || settings.name || "Lumex" : settings.name || "Lumex";
  if (name.length > 64 || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(name)) {
    throw new Error("Enter a name of up to 64 characters without control characters.");
  }
  const xmlName = name.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

  const requireApproval = typeof opts.requireApproval === "boolean" ? opts.requireApproval : settings.requireApproval;
  const idleTimeoutMinutes =
    typeof opts.idleTimeoutMinutes === "number" && Number.isFinite(opts.idleTimeoutMinutes)
      ? opts.idleTimeoutMinutes <= 0
        ? 0
        : Math.max(5, Math.min(240, Math.trunc(opts.idleTimeoutMinutes)))
      : settings.idleTimeoutMinutes;
  const maxResolution = opts.maxResolution ?? settings.maxResolution ?? 0;
  const maxBitrateMbps =
    typeof opts.maxBitrateMbps === "number" && Number.isFinite(opts.maxBitrateMbps)
      ? opts.maxBitrateMbps <= 0
        ? 0
        : Math.max(8, Math.min(200, Math.trunc(opts.maxBitrateMbps)))
      : (settings.maxBitrateMbps ?? 0);
  const startAtSeconds =
    typeof opts.startAtSeconds === "number" && Number.isFinite(opts.startAtSeconds) && opts.startAtSeconds > 0
      ? Math.min(86_400, Math.round(opts.startAtSeconds * 1000) / 1000)
      : opts.startAtSeconds === 0
        ? 0
        : (settings.startAtSeconds ?? 0);
  const resumeFromProgress =
    typeof opts.resumeFromProgress === "boolean"
      ? opts.resumeFromProgress
      : Boolean(settings.resumeFromProgress);

  let targetIp: string | undefined;
  if (typeof opts.targetIp === "string" && opts.targetIp.trim()) {
    const normalizedTarget = normalizeClientIp(opts.targetIp.trim());
    if (!normalizedTarget || normalizedTarget === "127.0.0.1") {
      publishState({
        status: "stopped",
        name,
        error: "Invalid target TV IP address.",
        stopReason: "error",
      }, onState);
      return;
    }
    targetIp = normalizedTarget;
  }

  let mode: DlnaShareMode = "all";
  let singleMoviePath: string | undefined;
  let singleMovieTitle: string | undefined;
  let allowedPaths: Set<string> | undefined;
  let filesFromList: string[] | undefined;
  const deepCleanedOnly = settings.deepCleanedOnly || opts.deepCleanedOnly === true;
  const cleanedOnly = settings.cleanedOnly || opts.cleanedOnly === true;

  if (typeof opts.singleMoviePath === "string" && opts.singleMoviePath.trim()) {
    const clean = sanitizeMediaRelPath(opts.singleMoviePath.trim());
    if (!clean || !VIDEO_EXTS.has(path.extname(clean).toLowerCase())) {
      publishState({
        status: "stopped",
        name,
        error: "Invalid movie path selected for single-movie TV Sharing.",
        stopReason: "error",
      }, onState);
      return;
    }
    mode = "single-movie";
    singleMoviePath = clean;
    singleMovieTitle = typeof opts.singleMovieTitle === "string" && opts.singleMovieTitle.trim()
      ? opts.singleMovieTitle.trim().slice(0, 120)
      : path.basename(clean);
    filesFromList = [clean];
  } else if (opts.selectedOnly === true || (opts.selectedOnly === undefined && settings.selectedOnly)) {
    mode = "selected";
    const rawSelected = Array.isArray(opts.selectedPaths) ? opts.selectedPaths : (settings.selectedPaths ?? []);
    const selected: string[] = [];
    const seen = new Set<string>();
    for (const item of rawSelected) {
      if (typeof item !== "string") continue;
      const clean = sanitizeMediaRelPath(item.trim());
      if (!clean || !VIDEO_EXTS.has(path.extname(clean).toLowerCase()) || seen.has(clean)) continue;
      seen.add(clean);
      selected.push(clean);
    }
    if (selected.length === 0) {
      publishState({
        status: "stopped",
        name,
        mode,
        error: "No movies are picked for TV Sharing yet. Right-click a movie or pick movies in Settings.",
        stopReason: "error",
      }, onState);
      return;
    }
    filesFromList = selected;
  }

  if (cleanedOnly || deepCleanedOnly) {
    if (mode === "all") mode = deepCleanedOnly ? "deep-cleaned-only" : "cleaned-only";
    const cleanedPaths = new Set(getSanitizedDrivePaths(deepCleanedOnly));
    filesFromList = filesFromList
      ? filesFromList.filter((moviePath) => cleanedPaths.has(moviePath))
      : [...cleanedPaths].filter((moviePath) =>
        sanitizeMediaRelPath(moviePath) === moviePath && VIDEO_EXTS.has(path.extname(moviePath).toLowerCase()));
    if (filesFromList.length === 0) {
      publishState({
        status: "stopped",
        name,
        mode,
        error: deepCleanedOnly
          ? "No Deep Cleaned movies are available in this sharing selection. Deep Clean (re-encode) a movie first or disable Deep Cleaned only in Settings."
          : mode === "single-movie"
          ? "This movie must be cleaned before sharing it with 'Cleaned movies only' enabled."
          : mode === "selected"
            ? "None of the movies picked for TV Sharing are marked as cleaned."
            : "No movies are marked as cleaned yet. Clean a movie first or disable 'Cleaned movies only'.",
        stopReason: "error",
      }, onState);
      return;
    }
  }
  if (filesFromList) {
    // Sidecar subtitles of the shared movies; the proxy serves only .srt files in this set.
    filesFromList = [...filesFromList, ...sidecarSrtPaths(filesFromList, getLibrarySnapshot().files)];
    allowedPaths = new Set(filesFromList);
  }

  const bins = getResolvedBins(true);
  const rclone = bins.rclone;
  if (!rclone) {
    publishState({
      status: "stopped",
      name,
      mode,
      error: "rclone was not found. Install rclone to start TV Sharing.",
      stopReason: "error",
    }, onState);
    return;
  }

  const lanIp = selectPrivateLanAddress();
  if (!lanIp) {
    publishState({
      status: "stopped",
      name,
      mode,
      error: "No private LAN network interface found for TV Sharing.",
      stopReason: "error",
    }, onState);
    return;
  }

  pendingStopReason = undefined;
  const generation = ++startGeneration;
  sessionAllowedIps.clear();
  resolveClientMac.clear();
  sharingActivity.clearSource("dlna");
  lastActivityAt = Date.now();

  publishState({
    status: "starting",
    name,
    error: undefined,
    stopReason: undefined,
    lanIp,
    port: undefined,
    mode,
    singleMoviePath,
    singleMovieTitle,
    requireApproval,
    idleTimeoutMinutes,
    maxBitrateMbps,
    maxResolution,
    startAtSeconds,
    resumeFromProgress,
    targetIp,
  }, onState);

  void (async () => {
    try {
      const internalPort = await getEphemeralLoopbackPort();
      // Loopback rc with per-process credentials so the 24h Drive meter counts TV Sharing reads.
      const rcAddr = `127.0.0.1:${await getEphemeralLoopbackPort()}`;
      if (generation !== startGeneration || state.status !== "starting") return;
      if (filesFromList) {
        filesFromTempPath = writeFilesFromTemp(filesFromList);
      }

      // TV Sharing streams from memory only. Remove the disk cache older builds left behind.
      fs.rm(getDlnaCacheDir(), { recursive: true, force: true, maxRetries: 2 }, () => {});

      const ssdpInterface = selectLoopbackInterfaceName();
      const args = buildRcloneDlnaArgs({
        internalPort,
        xmlName,
        filesFromPath: filesFromTempPath || undefined,
        ssdpInterface,
      });

      const { rcUser, rcPass, rcAuthHeader } = createEphemeralRcAuth();
      const child = spawn(rclone, [...args, "--rc", "--rc-addr", rcAddr], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        env: createRcloneEnv({ RCLONE_VFS_HANDLE_CACHING: "0", RCLONE_RC_USER: rcUser, RCLONE_RC_PASS: rcPass }),
      });
      server = child;
      trackRcDriveReads(child, rcAddr, rcAuthHeader);

      let rcloneError = "";
      const startup = setTimeout(() => {
        if (state.status !== "starting") return;
        rcloneError ||= "TV Sharing did not start within 15 seconds.";
        child.kill();
      }, 15_000);

      let proxyStarted = false;
      const startProxy = async () => {
        if (proxyStarted || child.killed || state.status !== "starting") return;
        proxyStarted = true;
        clearTimeout(startup);
        try {
          const artwork = nativeImage.createFromPath(path.resolve(__dirname, "../../assets/icon.png"));
          const dlnaProxy = new DlnaProxy({
            deviceIcon: artwork.isEmpty() ? undefined : artwork.resize({ width: 120, height: 120 }).toPNG(),
            bindHost: lanIp,
            preferredPort: DLNA_DEFAULT_PORT,
            upstreamHost: "127.0.0.1",
            upstreamPort: internalPort,
            distinctUuid: !ssdpInterface,
            singleMoviePath,
            allowedPaths,
            deviceName: name,
            maxBitrateMbps,
            maxResolution,
            startAtSeconds,
            ffmpegBin: findFfmpeg(),
            ffprobeBin: findFfprobe(),
            resolveMediaDisplay: (relPath) => {
              const fileName = path.posix.basename(relPath);
              const { title, year } = resolveDisplay(relPath, fileName);
              const displayTitle = year ? `${title} (${year})` : title;
              const { poster } = resolveMoviePoster(relPath, fileName, true);
              const meta = lookupLibraryMeta(relPath);
              return {
                title: displayTitle,
                posterUrl: poster,
                durationSec: meta?.duration ?? null,
                width: meta?.width ?? null,
                height: meta?.height ?? (meta?.resolution ? RESOLUTION_LABEL_HEIGHT[meta.resolution] ?? null : null),
                audioCodec: meta?.audioCodec ?? null,
              };
            },
            shouldBurnImageSubtitles: () => readStoreDlnaSettings().burnImageSubtitles !== false,
            resolveMediaStartSeconds: (relPath) => {
              const enabled = state.resumeFromProgress ?? readStoreDlnaSettings().resumeFromProgress;
              if (!enabled) return 0;
              return getResumeStart(getProgress(relPath));
            },
            policy: {
              isRequireApproval: () => Boolean(targetIp) || (state.requireApproval ?? readStoreDlnaSettings().requireApproval),
              resolveMac: (ip) => resolveClientMac(ip),
              isAllowedIp: (ip, mac = null) => {
                if (targetIp) return ip === targetIp;
                if (isApprovedFor(sessionAllowedEntries(), ip, mac)) return true;
                const remembered = readStoreDlnaSettings().allowedIps;
                if (!isApprovedFor(remembered, ip, mac)) return false;
                // Approvals saved before MAC binding learn the device's MAC the next time it connects.
                const learned = learnMissingMac(remembered, ip, mac);
                if (learned) writeStoreDlnaSettings({ allowedIps: learned });
                return true;
              },
              isMacChanged: (ip, mac) =>
                !targetIp && isMacChangedFor([...sessionAllowedEntries(), ...readStoreDlnaSettings().allowedIps], ip, mac),
              isBlockedIp: (ip, mac = null) => isBlockedFor(readStoreDlnaSettings().blockedIps, ip, mac),
              onPendingDevice: () => {
                publishState({}, onState);
              },
              onActivity: () => {
                lastActivityAt = Date.now();
              },
              onActiveStreamsChange: () => {
                lastActivityAt = Date.now();
                publishState({}, onState);
              },
            },
          });
          proxy = dlnaProxy;
          const proxyPort = await dlnaProxy.start();
          if (state.status !== "starting" || server !== child || child.killed) {
            if (proxy === dlnaProxy) proxy = null;
            await dlnaProxy.stop();
            return;
          }

          // Start idle timeout & Wi-Fi/LAN IP change kill-switch timers
          clearWatchTimers();
          idleTimer = setInterval(() => {
            if (state.status !== "running") return;
            const timeoutMin = state.idleTimeoutMinutes ?? readStoreDlnaSettings().idleTimeoutMinutes;
            if (!timeoutMin || timeoutMin <= 0) return;
            if ((proxy?.getActiveStreams() ?? 0) > 0) {
              lastActivityAt = Date.now();
              return;
            }
            if (Date.now() - lastActivityAt >= timeoutMin * 60_000) {
              diagnosticLog("app", `[DLNA] Auto-stopping after ${timeoutMin} minutes of inactivity.`);
              stopDlnaServer(onState, "idle");
            }
          }, IDLE_CHECK_INTERVAL_MS);
          idleTimer.unref();

          networkTimer = setInterval(() => {
            if (state.status !== "running") return;
            const currentIp = selectPrivateLanAddress();
            if (!currentIp || currentIp !== lanIp) {
              diagnosticLog("app", `[DLNA] Network interface changed (${lanIp} -> ${currentIp ?? "none"}); stopping TV Sharing.`);
              stopDlnaServer(onState, "network-changed");
            }
          }, NETWORK_CHECK_INTERVAL_MS);
          networkTimer.unref();

          publishState({
            status: "running",
            lanIp,
            port: proxyPort,
            error: undefined,
            stopReason: undefined,
          }, onState);
        } catch (err) {
          rcloneError = (err as Error).message || "Failed to start DLNA security proxy.";
          child.kill();
        }
      };

      createInterface({ input: child.stderr }).on("line", (line) => {
        diagnosticLog("app", `[DLNA] ${line}`);
        if (/\b(?:ERROR\s*:|CRITICAL\s*:|Failed to)/i.test(line)) rcloneError = line;
        if (state.status === "starting" && !child.killed && line.includes("Serving HTTP on ")) {
          void startProxy();
        }
      });

      child.on("error", (err) => {
        rcloneError = err.message;
      });

      child.once("close", (code) => {
        clearTimeout(startup);
        clearWatchTimers();
        cleanupFilesFromTemp();
        sessionAllowedIps.clear();
        sharingActivity.clearSource("dlna");
        server = null;
        const activeProxy = proxy;
        proxy = null;
        if (activeProxy) {
          void activeProxy.stop();
        }
        const reason: DlnaStopReason =
          pendingStopReason || (state.status === "stopping" ? "user" : "error");
        pendingStopReason = undefined;
        const failure =
          reason === "user" || reason === "idle" || reason === "network-changed"
            ? undefined
            : rcloneError || `TV Sharing stopped unexpectedly (code ${code ?? "unknown"}).`;
        publishState({
          status: "stopped",
          error: failure,
          port: undefined,
          targetIp: undefined,
          stopReason: reason,
        }, onState);
      });
    } catch (err) {
      if (generation !== startGeneration) return;
      clearWatchTimers();
      cleanupFilesFromTemp();
      sessionAllowedIps.clear();
      publishState({
        status: "stopped",
        error: (err as Error).message || "Failed to start TV Sharing.",
        targetIp: undefined,
        stopReason: "error",
      }, onState);
    }
  })();
}

export function stopDlnaServer(onState?: (state: DlnaState) => void, reason: DlnaStopReason = "user"): void {
  if (!server && !proxy && state.status !== "starting") return;
  if (state.status === "stopping") return;
  startGeneration += 1;
  pendingStopReason = reason;
  clearWatchTimers();
  if (proxy) {
    const activeProxy = proxy;
    proxy = null;
    void activeProxy.stop();
  }
  if (server) {
    server.kill();
  } else {
    cleanupFilesFromTemp();
    sessionAllowedIps.clear();
    publishState({ status: "stopped", port: undefined, targetIp: undefined, stopReason: reason }, onState);
    return;
  }
  publishState({ status: "stopping", stopReason: reason }, onState);
}
