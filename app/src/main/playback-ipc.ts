import { diagnosticLog } from "./diagnostic-log";
import { tracePlayback } from "./playback-trace";
import { isPlaybackVolume } from "./playback-volume";
import { isSubtitlePosition } from "./subtitle-position";
import { isPictureValue, PICTURE_KEYS, type PictureKey } from "./video-picture";
import type { MpvInheritedIpc } from "./mpv-inherited-ipc";
import type { HelperStatus } from "./native-mac-player";
import { sanitizeChapters, type ChapterEntry } from "./skip-markers";
import type { OverlayTrack } from "../shared/types";

export function parseMpvTrackList(raw: unknown): OverlayTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: OverlayTrack[] = [];
  for (const item of raw.slice(0, 128)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "number" || !Number.isSafeInteger(rec.id) || rec.id < 0) continue;
    if (rec.type !== "audio" && rec.type !== "sub") continue;
    const track: OverlayTrack = { id: rec.id, type: rec.type };
    if (typeof rec.title === "string" && rec.title.trim()) track.title = rec.title.slice(0, 160);
    if (typeof rec.lang === "string" && rec.lang.trim()) track.lang = rec.lang.slice(0, 32);
    if (typeof rec.codec === "string" && rec.codec.trim()) track.codec = rec.codec.slice(0, 48);
    if (typeof rec["demux-channels"] === "string" && rec["demux-channels"].trim()) track.channels = rec["demux-channels"].slice(0, 32);
    if (typeof rec.selected === "boolean") track.selected = rec.selected;
    if (typeof rec.default === "boolean") track.default = rec.default;
    if (typeof rec.forced === "boolean") track.forced = rec.forced;
    if (rec.external === true) track.external = true;
    out.push(track);
  }
  return out;
}

/** Observe playback over the Windows player's private mpv connection. */
export function observePlayback(inherited: MpvInheritedIpc, callbacks: {
  settings?: (status: Partial<HelperStatus>) => void;
  volume?: (value: number) => void;
  ready?: () => void;
  /** Each mpv playback-restart: the first one after loading is the first rendered frame. */
  restarted?: () => void;
  quitRequested?: () => void;
  playerRestored?: () => void;
  /** mpv's chapter-list, read once the file opened. */
  chapters?: (chapters: ChapterEntry[]) => void;
  /** The viewer pressed Skip Intro / Skip Credits / Up Next in the player. */
  skip?: (kind: "intro" | "credits" | "up-next") => void;
  /** The viewer asked to set a marker at the current position. */
  mark?: (kind: "intro-end" | "credits-start") => void;
  /** The viewer renamed an audio or subtitle track in its menu; an empty name restores the original label. */
  renameTrack?: (type: "audio" | "sub", id: string, name: string) => void;
  /** The viewer selected an item, dismissed (Esc), or clicked Close in the in-player Up Next row. */
  upNextSelect?: (id: string) => void;
  upNextDismiss?: () => void;
  upNextClose?: () => void;
  loaded: () => void;
  progress: (position: number, duration: number | null, ended: boolean, final: boolean) => void;
  /** `starting` is true while the player holds a new movie paused until it can play smoothly. */
  state?: (state: { positionSec: number; durationSec: number | null; paused: boolean; starting: boolean; connected: boolean; loaded: boolean; ended: boolean; eof?: boolean }) => void;
  cache?: (seconds: number | undefined, eof: boolean) => void;
  buffering?: (waiting: boolean) => void;
}): () => void {
  let stopped = false;
  let position: number | null = null;
  let duration: number | null = null;
  let lastSave = 0;
  let loaded = false;
  let finished = false;
  let paused = false;
  let starting = false;
  let connected = false;
  let ended = false;
  let eof = false;
  // The shared connection can still deliver state from the previous movie while switching.
  let started = false;
  const notify = () => {
    try { callbacks.state?.({ positionSec: position ?? 0, durationSec: duration, paused, starting, connected, loaded, ended, eof }); } catch { /* UI must not interrupt playback. */ }
  };
  const save = (force = false, ended = false, final = false) => {
    if (position === null || (!force && Date.now() - lastSave < 10_000)) return;
    lastSave = Date.now();
    finished ||= ended;
    try { callbacks.progress(position, duration, finished, final); } catch { /* A disk error must not stop playback. */ }
  };
  const markLoaded = () => {
    if (loaded) return;
    loaded = true;
    try { callbacks.loaded(); } catch { /* Keep playback running if persistence fails. */ }
  };
  const baseObservers: ReadonlyArray<readonly [number, string]> = [
    [1, "playback-time"], [2, "duration"], [3, "pause"], [4, "volume"], [24, "user-data/lumex-starting"],
  ];
  const settingsObservers: ReadonlyArray<readonly [number, string]> = callbacks.settings
    ? [
        [9, "aid"],
        // The Windows player publishes the visible subtitle here; sid is only one of its two slots.
        [10, "user-data/lumex-sub"],
        [11, "sub-scale"],
        [12, "track-list"],
        [16, "user-data/lumex-sub-brightness"],
        [17, "sub-pos"],
        [14, "user-data/lumex-sub-yellow"],
        [15, "user-data/lumex-sub-background"],
        [20, "brightness"],
        [21, "contrast"],
        [22, "gamma"],
        [23, "saturation"],
      ]
    : [];
  const observers = [...baseObservers, ...settingsObservers];
  if (callbacks.cache) observers.push([19, "demuxer-cache-state"]);
  if (callbacks.buffering) observers.push([13, "paused-for-cache"]);
  if (callbacks.chapters) observers.push([25, "chapter-list"]);
  const handleEvent = (event: Record<string, unknown>) => {
    if (typeof event.event === "string" && ["start-file", "file-loaded", "seek", "playback-restart", "video-reconfig", "audio-reconfig", "end-file"].includes(event.event)) {
      const reason = typeof event.reason === "string" ? ` (${event.reason})` : "";
      tracePlayback(`mpv ${event.event}${reason}`);
    }
    if (event.event === "playback-restart" && started && loaded) {
      try { callbacks.restarted?.(); } catch { /* Diagnostics must not interrupt playback. */ }
    }
    if (event.event === "client-message" && Array.isArray(event.args) && event.args.length === 1) {
      if (event.args[0] === "lumex-quit-app") callbacks.quitRequested?.();
      if (event.args[0] === "lumex-player-restored") callbacks.playerRestored?.();
      try {
        if (event.args[0] === "lumex-up-next-dismiss") callbacks.upNextDismiss?.();
        if (event.args[0] === "lumex-up-next-close") callbacks.upNextClose?.();
      } catch { /* UI must not interrupt playback. */ }
    }
    if (event.event === "client-message" && Array.isArray(event.args) && event.args.length === 2 && started && loaded) {
      const [name, value] = event.args;
      try {
        if (name === "lumex-skip" && (value === "intro" || value === "credits" || value === "up-next")) callbacks.skip?.(value);
        if (name === "lumex-mark" && (value === "intro-end" || value === "credits-start")) callbacks.mark?.(value);
        if (name === "lumex-up-next-select" && typeof value === "string" && /^[0-9]{1,2}$/.test(value)) callbacks.upNextSelect?.(value);
      } catch { /* UI must not interrupt playback. */ }
    }
    if (event.event === "client-message" && Array.isArray(event.args) && event.args.length === 4 && event.args[0] === "lumex-rename-track" && started && loaded) {
      const [, type, id, name] = event.args;
      if ((type === "audio" || type === "sub") && typeof id === "string" && /^[0-9]{1,6}$/.test(id) && typeof name === "string") {
        try { callbacks.renameTrack?.(type, id, name); } catch { /* UI must not interrupt playback. */ }
      }
    }
    if (event.event === "client-message" && Array.isArray(event.args) && event.args[0] === "lumex-hold" && typeof event.args[1] === "string") {
      tracePlayback(`player hold: ${event.args[1].slice(0, 240)}`);
    }
    if (event.event === "start-file") { started = true; ended = false; eof = false; loaded = false; position = null; duration = null; notify(); }
    if (event.event === "file-loaded" && started) {
      markLoaded();
      notify();
    }
    if (event.event === "property-change") {
      const patch: Partial<HelperStatus> = {};
      if (event.name === "volume" && isPlaybackVolume(event.data)) callbacks.volume?.(event.data);
      if (started && event.name === "playback-time" && typeof event.data === "number" && Number.isFinite(event.data) && event.data >= 0) {
        position = event.data;
        if (loaded) save();
      }
      if (started && event.name === "duration" && typeof event.data === "number" && Number.isFinite(event.data) && event.data > 0) {
        duration = event.data;
      }
      if (event.name === "pause" && typeof event.data === "boolean") {
        paused = event.data;
        if (paused && !starting) save(true);
      }
      if (event.name === "user-data/lumex-starting") starting = event.data === true || event.data === "yes";
      if (event.name === "aid" && (typeof event.data === "string" || typeof event.data === "number" || typeof event.data === "boolean")) {
        patch.audioTrack = event.data === false ? "no" : String(event.data);
      }
      if (event.name === "user-data/lumex-sub" && (typeof event.data === "string" || typeof event.data === "number" || typeof event.data === "boolean")) {
        patch.subtitleTrack = event.data === false ? "no" : String(event.data);
      }
      if (event.name === "sub-scale" && typeof event.data === "number" && Number.isFinite(event.data)) {
        patch.subScale = event.data;
      }
      if (event.name === "track-list") {
        patch.tracks = parseMpvTrackList(event.data);
      }
      if (event.name === "chapter-list" && started) {
        try { callbacks.chapters?.(sanitizeChapters(event.data).slice(0, 256)); } catch { /* UI must not interrupt playback. */ }
      }
      if (event.name === "paused-for-cache" && typeof event.data === "boolean") {
        if (started && !ended) callbacks.buffering?.(event.data);
      }
      if (started && !ended && event.name === "demuxer-cache-state") {
        const cache = event.data as Record<string, unknown> | undefined;
        const seconds = cache?.["cache-duration"];
        callbacks.cache?.(typeof seconds === "number" && Number.isFinite(seconds) ? seconds : undefined, cache?.eof === true);
      }
      if (event.name === "user-data/lumex-sub-brightness" && typeof event.data === "number") patch.subBrightness = event.data;
      if (event.name === "sub-pos" && isSubtitlePosition(event.data)) patch.subPos = event.data;
      if (event.name === "user-data/lumex-sub-yellow" && typeof event.data === "boolean") patch.subYellow = event.data;
      if (event.name === "user-data/lumex-sub-background" && typeof event.data === "boolean") patch.subBackground = event.data;
      if ((PICTURE_KEYS as readonly string[]).includes(event.name as string) && isPictureValue(event.data)) {
        patch[event.name as PictureKey] = event.data;
      }
      if (started && loaded && !ended) callbacks.settings?.(patch);
      notify();
    }
    if (event.event === "end-file" && started) {
      ended = true;
      eof = event.reason === "eof";
      const reason = typeof event.reason === "string" ? event.reason : "unknown";
      const fileError = typeof event.file_error === "string" && event.file_error ? ` error=${event.file_error}` : "";
      const pos = position !== null ? position.toFixed(1) : "?";
      const dur = duration !== null ? duration.toFixed(1) : "?";
      diagnosticLog("app", `[playback] ${new Date().toISOString()} mpv end-file reason=${reason}${fileError} pos=${pos}/${dur}`);
      save(true, event.reason === "eof", true);
      notify();
    }
  };
  const disconnected = () => {
    if (started && !stopped && !ended) {
      const pos = position !== null ? position.toFixed(1) : "?";
      const dur = duration !== null ? duration.toFixed(1) : "?";
      diagnosticLog("app", `[playback] ${new Date().toISOString()} mpv ipc disconnected pos=${pos}/${dur}`);
    }
    connected = false;
    notify();
    if (!ended && !stopped) save(true, false, true);
  };
  inherited.on("event", handleEvent);
  inherited.once("disconnect", disconnected);
  connected = true;
  notify();
  const subscriptions = observers.map(([id, name]) =>
    inherited.command(["observe_property", id, name], 5000));
  void Promise.all(subscriptions).then(() => {
    if (!stopped) callbacks.ready?.();
  }).catch(() => { if (!stopped) disconnected(); });
  return () => {
    stopped = true;
    inherited.off("event", handleEvent);
    inherited.off("disconnect", disconnected);
    if (!ended) save(true, false, true);
    for (const [id] of observers) void inherited.command(["unobserve_property", id]).catch(() => {});
  };
}
