/**
 * Per-playback Skip Intro / Skip Credits state. Lumex owns the decisions; the native players only
 * draw the prompt, hide it after a few seconds, and report the viewer's choice back.
 */
import {
  detectChapterMarkers,
  resolveSkipMarkers,
  sanitizeChapters,
  skipPromptAt,
  type ChapterEntry,
  type ResolvedSkipMarkers,
  type SkipMarkers,
  type SkipPromptKind,
} from "./skip-markers";

/** "notice" is a short confirmation with no action, e.g. after setting a marker. */
export type NativePromptKind = SkipPromptKind | "notice";

export interface NativeSkipPrompt {
  kind: NativePromptKind;
  label: string;
}

export interface SkipPlayerAdapter {
  showPrompt(prompt: NativeSkipPrompt | null): void;
  seek(positionSec: number): void;
  setCompact(compact: boolean): void;
}

export interface SkipControllerOptions {
  /** Called whenever the credits window opens or closes. */
  onCompactChange?: (compact: boolean) => void;
  /** After the credits start on their own, how long Skip Credits stays before the player shrinks. */
  autoCompactDelayMs?: number;
  noticeMs?: number;
}

export interface SkipPlaybackState {
  positionSec: number;
  durationSec: number | null;
  starting?: boolean;
  loaded: boolean;
  ended: boolean;
}

const PROMPT_LABELS: Record<SkipPromptKind, string> = {
  intro: "Skip Intro",
  credits: "Skip Credits",
  "up-next": "Up Next",
};
// Larger jumps are seeks; only playing across the credits start opens the credits window by itself.
const NATURAL_STEP_SEC = 3;
const AUTO_COMPACT_DELAY_MS = 8000;
const NOTICE_MS = 2500;

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export class PlaybackSkipController {
  private manual: SkipMarkers | null = null;
  private auto: SkipMarkers = {};
  private chapters: ChapterEntry[] = [];
  private duration: number | null = null;
  private position: number | null = null;
  // "unset" until the first prompt goes out, so a reused player drops the previous movie's pill.
  private shownKind: NativePromptKind | null | "unset" = "unset";
  private noticeUntil = 0;
  private noticeTimer: NodeJS.Timeout | null = null;
  private autoCompactTimer: NodeJS.Timeout | null = null;
  private resolved: ResolvedSkipMarkers = {};
  private active = false;
  /** The credits window opened once this session; it never reopens by itself after that. */
  private creditsHandled = false;
  private disposed = false;
  compact = false;
  /** The viewer reached the credits (crossed them, skipped to them, or the window opened). */
  reachedCredits = false;

  constructor(private adapter: SkipPlayerAdapter, private options: SkipControllerOptions = {}) {}

  get markers(): ResolvedSkipMarkers { return { ...this.resolved }; }

  get positionSec(): number | null { return this.position; }

  /** Manual markers from the movie's override; they win over detected ones. */
  setManualMarkers(markers: SkipMarkers | null | undefined): void {
    this.manual = markers ? { ...markers } : null;
    this.recompute();
  }

  /** The chapter list mpv parsed on load; costs no extra reads. */
  setChapters(raw: unknown, durationSec?: number | null): void {
    this.chapters = sanitizeChapters(raw);
    if (typeof durationSec === "number" && durationSec > 0) this.duration = durationSec;
    this.auto = detectChapterMarkers(this.chapters, this.duration);
    this.recompute();
  }

  /** The markers detected from chapters, for display and caching. */
  get detectedMarkers(): SkipMarkers { return { ...this.auto }; }

  private recompute(): void {
    this.resolved = resolveSkipMarkers(this.manual, this.auto, this.duration);
    this.refreshPrompt();
  }

  update(state: SkipPlaybackState): void {
    if (this.disposed) return;
    const previous = this.position;
    if (typeof state.durationSec === "number" && state.durationSec > 0 && state.durationSec !== this.duration) {
      this.duration = state.durationSec;
      // Chapters may have arrived before the duration; detect again now that credits can be checked.
      if (this.chapters.length) this.auto = detectChapterMarkers(this.chapters, this.duration);
      this.resolved = resolveSkipMarkers(this.manual, this.auto, this.duration);
    }
    // Nothing is offered while the movie is still held at start-up, or after it ended.
    this.active = state.loaded && !state.starting && !state.ended;
    if (state.ended) this.cancelAutoCompact();
    if (!this.active) { this.refreshPrompt(); return; }
    this.position = state.positionSec;
    const credits = this.resolved.creditsStart;
    if (credits !== undefined && this.position >= credits) this.reachedCredits = true;
    if (credits !== undefined && previous !== null && previous < credits && this.position >= credits
      && this.position - previous <= NATURAL_STEP_SEC && !this.creditsHandled && !this.compact) {
      this.scheduleAutoCompact();
    }
    // Seeking back before the credits cancels a pending shrink.
    if (credits !== undefined && this.position < credits) this.cancelAutoCompact();
    this.refreshPrompt();
  }

  private scheduleAutoCompact(): void {
    if (this.autoCompactTimer) return;
    this.autoCompactTimer = setTimeout(() => {
      this.autoCompactTimer = null;
      if (!this.disposed && this.active && !this.compact && !this.creditsHandled) this.enterCompact();
    }, this.options.autoCompactDelayMs ?? AUTO_COMPACT_DELAY_MS);
    this.autoCompactTimer.unref?.();
  }

  private cancelAutoCompact(): void {
    if (this.autoCompactTimer) clearTimeout(this.autoCompactTimer);
    this.autoCompactTimer = null;
  }

  private currentPrompt(): NativeSkipPrompt | null {
    if (!this.active || this.position === null) return null;
    // The credits window has its own controls; the player shows no prompt while compact.
    if (this.compact) return null;
    const prompt = skipPromptAt(this.position, this.resolved, this.duration);
    if (!prompt) return null;
    // After the viewer went back to full screen, the credits prompt stays away.
    if (prompt.kind !== "intro" && this.creditsHandled) return null;
    return { kind: prompt.kind, label: PROMPT_LABELS[prompt.kind] };
  }

  private refreshPrompt(): void {
    if (this.disposed || Date.now() < this.noticeUntil) return;
    const prompt = this.currentPrompt();
    const kind = prompt?.kind ?? null;
    if (kind === this.shownKind) return;
    this.shownKind = kind;
    this.adapter.showPrompt(prompt);
  }

  /** Shows a short confirmation in place of the prompt, then goes back to the prompt. */
  notify(label: string): void {
    if (this.disposed) return;
    const ms = this.options.noticeMs ?? NOTICE_MS;
    this.noticeUntil = Date.now() + ms;
    this.shownKind = "notice";
    this.adapter.showPrompt({ kind: "notice", label });
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.noticeUntil = 0;
      this.shownKind = "unset";
      this.refreshPrompt();
    }, ms);
    this.noticeTimer.unref?.();
  }

  /** The viewer pressed the prompt (button or key). Returns false when nothing is offered. */
  requestSkip(kind: string): boolean {
    if (this.disposed || !this.active || this.position === null) return false;
    const prompt = skipPromptAt(this.position, this.resolved, this.duration);
    if (!prompt || prompt.kind !== kind) return false;
    if (prompt.kind === "intro" && prompt.target !== undefined) {
      this.adapter.seek(prompt.target);
      return true;
    }
    if (prompt.kind === "credits" || prompt.kind === "up-next") {
      this.enterCompact();
      return true;
    }
    return false;
  }

  /** Shrinks the player into the credits window (also from the library's Skip Credits action). */
  enterCompact(): boolean {
    if (this.disposed || this.compact) return false;
    this.cancelAutoCompact();
    this.compact = true;
    this.creditsHandled = true;
    if (this.resolved.creditsStart === undefined || (this.position ?? 0) >= this.resolved.creditsStart) this.reachedCredits = true;
    this.refreshPrompt();
    this.adapter.setCompact(true);
    this.options.onCompactChange?.(true);
    return true;
  }

  /** Back to full screen. The credits window does not reopen by itself afterwards. */
  expand(): boolean {
    if (this.disposed || !this.compact) return false;
    this.compact = false;
    this.adapter.setCompact(false);
    this.options.onCompactChange?.(false);
    this.refreshPrompt();
    return true;
  }

  /** Sets a manual marker at the current position; returns the new manual markers, or null. */
  markHere(kind: "intro-end" | "credits-start"): SkipMarkers | null {
    if (this.disposed || this.position === null) return null;
    const at = Math.round(this.position * 1000) / 1000;
    const next: SkipMarkers = { ...(this.manual ?? {}) };
    if (kind === "intro-end") {
      if (at <= 1) return null;
      next.introEnd = at;
      if (next.introStart !== undefined && next.introStart >= at) delete next.introStart;
      if (next.creditsStart !== undefined && next.creditsStart <= at) delete next.creditsStart;
    } else {
      next.creditsStart = at;
      if (next.introEnd !== undefined && next.introEnd >= at) { delete next.introEnd; delete next.introStart; }
    }
    this.setManualMarkers(next);
    this.notify(kind === "intro-end" ? `Intro ends at ${formatTime(at)}` : `Credits start at ${formatTime(at)}`);
    return next;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAutoCompact();
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
  }
}
