/**
 * Per-playback Skip Intro / Skip Credits and in-player Up Next state. Lumex owns the decisions;
 * the native players only draw the prompt or Up Next row and report the viewer's choice back.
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
import { MAX_UP_NEXT_ITEMS, UP_NEXT_AUTOPLAY_SEC, type UpNextPlayerCard } from "./up-next";

/** "notice" is a short confirmation with no action, e.g. after setting a marker. */
export type NativePromptKind = SkipPromptKind | "notice";

export interface NativeSkipPrompt {
  kind: NativePromptKind;
  label: string;
}

export interface UpNextDisplayState {
  items: UpNextPlayerCard[];
  /** True once the file reached EOF; enables autoplay countdown when the lead card is the next episode. */
  ended: boolean;
  /** Countdown seconds before autoplaying the next episode at EOF (0 when disabled). */
  autoplaySec: number;
}

export interface SkipPlayerAdapter {
  showPrompt(prompt: NativeSkipPrompt | null): void;
  seek(positionSec: number): void;
  /** Shows the in-player Up Next row over the bottom of the picture, or hides it when null. */
  showUpNext(state: UpNextDisplayState | null): void;
}

export interface SkipControllerOptions {
  /** Resolves the current Up Next cards (next episode first, then ranked suggestions). */
  resolveUpNext?: () => UpNextPlayerCard[];
  /** Called whenever the in-player Up Next row opens, updates (e.g. EOF), or closes. */
  onUpNextChange?: (state: UpNextDisplayState | null) => void;
  /** Called once when playback enters the credits/up-next prompt window so posters can preload. */
  onUpNextPreheat?: () => void;
  /** After the credits start on their own, how long Skip Credits stays before the Up Next row opens. */
  autoUpNextDelayMs?: number;
  /** Autoplay countdown at EOF when the first card is a next episode (seconds). */
  autoplaySec?: number;
  noticeMs?: number;
}

export interface SkipPlaybackState {
  positionSec: number;
  durationSec: number | null;
  starting?: boolean;
  loaded: boolean;
  ended: boolean;
  /** True when `ended` came from natural end-of-file (not stop/quit/error). */
  eof?: boolean;
}

const PROMPT_LABELS: Record<SkipPromptKind, string> = {
  intro: "Skip Intro",
  credits: "Skip Credits",
  "up-next": "Up Next",
};
// Larger jumps are seeks; only playing across the credits start opens the Up Next row by itself.
const NATURAL_STEP_SEC = 3;
const AUTO_UP_NEXT_DELAY_MS = 8000;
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
  private autoUpNextTimer: NodeJS.Timeout | null = null;
  private resolved: ResolvedSkipMarkers = {};
  private active = false;
  /** The Up Next row opened or was dismissed during credits; it never reopens by itself until EOF. */
  private upNextHandled = false;
  private preheated = false;
  private disposed = false;
  upNextVisible = false;
  upNextEnded = false;
  /** The viewer reached the credits (crossed them, opened Up Next, or reached EOF). */
  reachedCredits = false;

  constructor(private adapter: SkipPlayerAdapter, private options: SkipControllerOptions = {}) {}

  get markers(): ResolvedSkipMarkers { return { ...this.resolved }; }

  get inCreditsWindow(): boolean {
    const kind = this.currentPrompt()?.kind;
    return kind === "credits" || kind === "up-next";
  }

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
    this.active = state.loaded && !state.starting && !state.ended;
    if (state.ended) {
      this.cancelAutoUpNext();
      if (state.eof) {
        this.reachedCredits = true;
        this.openUpNext(true);
      } else if (this.upNextVisible) {
        this.hideUpNext();
      }
      this.refreshPrompt();
      return;
    }
    if (!this.active) { this.refreshPrompt(); return; }
    this.position = state.positionSec;
    const credits = this.resolved.creditsStart;
    if (credits !== undefined && this.position >= credits) this.reachedCredits = true;
    if (credits !== undefined && previous !== null && previous < credits && this.position >= credits
      && this.position - previous <= NATURAL_STEP_SEC && !this.upNextHandled && !this.upNextVisible) {
      this.scheduleAutoUpNext();
    }
    // Seeking back before the credits cancels a pending auto-open.
    if (credits !== undefined && this.position < credits) this.cancelAutoUpNext();
    this.refreshPrompt();
  }

  private scheduleAutoUpNext(): void {
    if (this.autoUpNextTimer) return;
    this.autoUpNextTimer = setTimeout(() => {
      this.autoUpNextTimer = null;
      if (!this.disposed && this.active && !this.upNextVisible && !this.upNextHandled) this.openUpNext(false);
    }, this.options.autoUpNextDelayMs ?? AUTO_UP_NEXT_DELAY_MS);
    this.autoUpNextTimer.unref?.();
  }

  private cancelAutoUpNext(): void {
    if (this.autoUpNextTimer) clearTimeout(this.autoUpNextTimer);
    this.autoUpNextTimer = null;
  }

  private currentPrompt(): NativeSkipPrompt | null {
    if (!this.active || this.position === null) return null;
    if (this.upNextVisible) return null;
    const prompt = skipPromptAt(this.position, this.resolved, this.duration);
    if (!prompt) return null;
    // After the viewer dismissed the Up Next row, the credits prompt stays away.
    if (prompt.kind !== "intro" && this.upNextHandled) return null;
    return { kind: prompt.kind, label: PROMPT_LABELS[prompt.kind] };
  }

  private refreshPrompt(): void {
    if (this.disposed || Date.now() < this.noticeUntil) return;
    const prompt = this.currentPrompt();
    const kind = prompt?.kind ?? null;
    if ((kind === "credits" || kind === "up-next") && !this.preheated) {
      this.preheated = true;
      this.options.onUpNextPreheat?.();
    }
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
      if (!this.openUpNext(false)) {
        this.upNextHandled = true;
        this.notify("Nothing unwatched to suggest");
      }
      return true;
    }
    return false;
  }

  /** Opens (or updates to EOF mode) the in-player Up Next row. Returns false when nothing is available. */
  openUpNext(ended = false): boolean {
    if (this.disposed) return false;
    if (this.upNextVisible && this.upNextEnded === ended) return false;
    this.cancelAutoUpNext();
    const items = (this.options.resolveUpNext?.() ?? []).slice(0, MAX_UP_NEXT_ITEMS);
    if (!items.length) {
      if (this.upNextVisible) this.hideUpNext();
      return false;
    }
    const autoplaySec = ended && items[0].kind === "episode"
      ? Math.max(0, Math.min(30, Math.round(this.options.autoplaySec ?? UP_NEXT_AUTOPLAY_SEC)))
      : 0;
    this.upNextVisible = true;
    this.upNextEnded = ended;
    this.upNextHandled = true;
    if (ended || this.resolved.creditsStart === undefined || (this.position ?? 0) >= this.resolved.creditsStart) {
      this.reachedCredits = true;
    }
    this.refreshPrompt();
    const state: UpNextDisplayState = { items, ended, autoplaySec };
    this.adapter.showUpNext(state);
    this.options.onUpNextChange?.(state);
    return true;
  }

  private hideUpNext(): void {
    if (!this.upNextVisible) return;
    this.upNextVisible = false;
    this.upNextEnded = false;
    this.adapter.showUpNext(null);
    this.options.onUpNextChange?.(null);
  }

  /** Dismisses the Up Next row (Esc). During credits it stays away; at EOF returns wasEnded: true. */
  dismissUpNext(): { dismissed: boolean; wasEnded: boolean } {
    if (this.disposed || !this.upNextVisible) return { dismissed: false, wasEnded: false };
    const wasEnded = this.upNextEnded;
    this.upNextHandled = true;
    this.hideUpNext();
    this.refreshPrompt();
    return { dismissed: true, wasEnded };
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
    this.cancelAutoUpNext();
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
  }
}
