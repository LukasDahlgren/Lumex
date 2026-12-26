/**
 * Chooses which computer this one streams from. The owner puts the hosts they are signed in to in order;
 * Lumex uses the first that answers, and this computer's own library when none does. RemoteHostManager
 * still runs the connection itself. This only decides when to call its connect and disconnect.
 *
 * It never switches while something plays, waits out short interruptions, and moves back up the list when
 * a better host returns. It can also ask for the first choice to be woken, but only when the owner uses
 * Lumex: a computer that went to sleep by itself is left alone.
 */
import type { RemoteHostAuto, RemoteHostState } from "../shared/types";
import { readJsonFile, writeJsonAtomic } from "./json-file";

const DEFAULT_TIMINGS = {
  /** How long a host that was working may be away before another one takes over. */
  graceMs: 30_000,
  /** How often to look while a better host may turn up: after a wake-up, in normal use, and in the background. */
  hurryMs: 5_000,
  checkMs: 30_000,
  idleMs: 5 * 60_000,
  /** How long to keep hurrying: enough for a computer to wake and reconnect. */
  hurryForMs: 2 * 60_000,
  /** A host that answered but could not be used is left out this long. */
  skipMs: 5 * 60_000,
  /** Opening Lumex again and again does not send a wake-up each time. */
  wakeAgainMs: 10 * 60_000,
  /** A wake-up belongs to the moment Lumex was opened, not to a host that goes away later. */
  wakeWithinMs: 90_000,
  learnMs: 5 * 60_000,
  relearnMs: 24 * 60 * 60_000,
};

export interface RemoteHostAutoDeps {
  file: () => string;
  getState: () => RemoteHostState;
  /** Whether Lumex answers at that address. Does not sign in or change the connection. */
  check: (url: string) => Promise<boolean>;
  connect: (url: string) => Promise<unknown>;
  disconnect: () => Promise<unknown>;
  /** True while a movie plays or is about to. */
  isBusy: () => boolean;
  /** True while the owner is looking at Lumex. */
  isInUse: () => boolean;
  /** Hardware addresses of the owner's computers, by the web address each one shares at. */
  findMacs: () => Promise<Array<{ url: string; macs: string[] }>>;
  /** Resolves to true when a computer on the owner's network sent the wake-up. */
  wake: (macs: string[]) => Promise<boolean>;
  /** The settings changed, so whoever shows them needs the new view. */
  onChange: (view: RemoteHostAuto) => void;
  now?: () => number;
  timings?: Partial<typeof DEFAULT_TIMINGS>;
}

interface Stored {
  enabled: boolean;
  wake: boolean;
  order: string[];
  macs: Record<string, string[]>;
}

const strings = (raw: unknown): string[] =>
  (Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : []);

export class RemoteHostPicker {
  private readonly timings: typeof DEFAULT_TIMINGS;
  private readonly now: () => number;
  private stored: Stored | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = true;
  /** Changes when the owner takes over, so a check already on its way does not undo what they did. */
  private generation = 0;
  private down: { url: string; since: number } | null = null;
  private skipUntil = new Map<string, number>();
  private hurryUntil = 0;
  private wakeWantedUntil = 0;
  private lastWakeAt = -Infinity;
  private lastLearnAt = -Infinity;

  constructor(private readonly deps: RemoteHostAutoDeps) {
    this.timings = { ...DEFAULT_TIMINGS, ...deps.timings };
    this.now = deps.now ?? Date.now;
  }

  view(): RemoteHostAuto {
    const { enabled, wake, order, macs } = this.load();
    return { enabled, order: [...order], wake, canWake: Boolean(order[0] && macs[order[0]]?.length) };
  }

  start(): void {
    this.stopped = false;
    this.noteState(this.deps.getState());
    this.deps.onChange(this.view());
    this.hurryUntil = this.now() + this.timings.hurryForMs;
    if (this.deps.isInUse()) this.noteUse();
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  set(change: { enabled?: unknown; wake?: unknown; order?: unknown }): RemoteHostAuto {
    const stored = this.load();
    if (typeof change.enabled === "boolean") stored.enabled = change.enabled;
    if (typeof change.wake === "boolean") stored.wake = change.wake;
    const order = [...new Set(strings(change.order))].filter((url) => stored.order.includes(url));
    if (order.length) stored.order = [...order, ...stored.order.filter((url) => !order.includes(url))];
    this.save();
    this.takeOver();
    this.deps.onChange(this.view());
    this.schedule(0);
    return this.view();
  }

  /** The owner chose a host, or none, by hand: that stays until they turn the automatic choice on again. */
  chooseByHand(): void {
    this.takeOver();
    if (this.load().enabled) this.set({ enabled: false });
  }

  /** Call with every state of the connection. */
  noteState(state: RemoteHostState): void {
    this.noteHosts(state);
    if (!state.enabled || state.connected || state.status === "connecting") this.down = null;
    else if (this.down?.url !== state.url) this.down = { url: state.url, since: this.now() };
    if (state.connected) this.skipUntil.delete(state.url);
    this.schedule(0);
  }

  /** The owner opened Lumex. */
  noteUse(): void {
    if (this.now() - this.lastWakeAt >= this.timings.wakeAgainMs) this.wakeWantedUntil = this.now() + this.timings.wakeWithinMs;
    this.schedule(0);
  }

  /** This computer woke up, and its network may need a moment. */
  noteResume(): void {
    this.hurryUntil = this.now() + this.timings.hurryForMs;
    this.schedule(0);
  }

  /** The owner asked to look again: try every host, and wake the first one. Resolves to true when it tried that. */
  async checkNow(): Promise<boolean> {
    const lastWakeAt = this.lastWakeAt;
    this.skipUntil.clear();
    this.wakeWantedUntil = this.now() + this.timings.wakeWithinMs;
    await this.running;
    await this.run();
    return this.lastWakeAt !== lastWakeAt;
  }

  private takeOver(): void {
    this.generation += 1;
    this.skipUntil.clear();
  }

  private load(): Stored {
    if (!this.stored) {
      const raw = readJsonFile<Record<string, unknown>>(this.deps.file()) ?? {};
      const macs = raw.macs && typeof raw.macs === "object" ? Object.entries(raw.macs as Record<string, unknown>) : [];
      this.stored = {
        // On unless the owner turned it off: a computer signed in to a host is there to stream from it.
        enabled: raw.enabled !== false,
        wake: raw.wake !== false,
        order: [...new Set(strings(raw.order))],
        macs: Object.fromEntries(macs.map(([url, list]) => [url, strings(list)])),
      };
    }
    return this.stored;
  }

  private save(): void {
    writeJsonAtomic(this.deps.file(), this.load());
  }

  /** New hosts go last, and forgotten ones leave the list. */
  private noteHosts(state: RemoteHostState): void {
    const stored = this.load();
    const known = [...(state.enabled ? [state.url] : []), ...state.savedHosts.map((h) => h.url)];
    const order = [...stored.order.filter((url) => known.includes(url)), ...known.filter((url) => !stored.order.includes(url))];
    if (order.join("\n") === stored.order.join("\n")) return;
    stored.order = order;
    stored.macs = Object.fromEntries(Object.entries(stored.macs).filter(([url]) => order.includes(url)));
    this.save();
    this.deps.onChange(this.view());
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.running) {
      if (delayMs === 0) this.again = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const { enabled, order } = this.load();
    if (!enabled || !order.length) return;
    this.timer = setTimeout(() => { this.timer = null; void this.run(); }, delayMs);
    this.timer.unref();
  }

  private run(): Promise<void> {
    if (this.running) return this.running;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.again = false;
    const run = this.step().catch(() => undefined).finally(() => {
      this.running = null;
      this.schedule(this.again ? 0 : this.nextDelay());
    });
    this.running = run;
    return run;
  }

  /** How long the current host may still be away; 0 when it is time for another one. */
  private graceLeft(state: RemoteHostState): number {
    if (state.status === "signed-out" || !state.lastSyncedAt) return 0;
    return Math.max(0, (this.down?.since ?? this.now()) + this.timings.graceMs - this.now());
  }

  private nextDelay(): number {
    const { checkMs, hurryMs, idleMs } = this.timings;
    const state = this.deps.getState();
    if (state.connected && state.url === this.load().order[0]) return idleMs;
    if (this.down && !this.deps.isBusy()) return Math.max(hurryMs / 5, Math.min(checkMs, this.graceLeft(state)));
    if (this.now() < this.hurryUntil) return hurryMs;
    return this.deps.isInUse() ? checkMs : idleMs;
  }

  private async step(): Promise<void> {
    const { enabled, order } = this.load();
    if (this.stopped || !enabled || this.deps.isBusy()) return;
    this.learnMacs();
    const state = this.deps.getState();
    const failed = Boolean(this.down) && this.graceLeft(state) === 0;
    // Connecting, or a short interruption: the connection sorts that out itself.
    if (state.enabled && !state.connected && !failed) return;
    const rank = state.enabled ? order.indexOf(state.url) : order.length;
    if (rank === 0 && !failed) {
      this.wakeWantedUntil = 0;
      return;
    }
    const signedIn = new Set(state.savedHosts.filter((h) => h.remembered).map((h) => h.url));
    const candidates = order.filter((url, i) => (failed ? url !== state.url : i < rank) &&
      signedIn.has(url) && this.now() >= (this.skipUntil.get(url) ?? 0));
    const generation = this.generation;
    const changed = () => {
      const current = this.deps.getState();
      return this.stopped || generation !== this.generation || this.deps.isBusy() ||
        current.enabled !== state.enabled || current.url !== state.url || (failed && current.connected);
    };
    // Asked all at once, so one that is asleep holds up the next for a few seconds at most.
    const answers = candidates.map((url) => this.deps.check(url).catch(() => false));
    for (const [i, url] of candidates.entries()) {
      const up = await answers[i];
      if (changed()) return;
      if (!up) {
        if (url === order[0]) this.wakeFirst(url);
        continue;
      }
      await this.deps.connect(url);
      const after = this.deps.getState();
      if (after.url === url && !after.connected) this.skipUntil.set(url, this.now() + this.timings.skipMs);
      return;
    }
    if (failed) await this.deps.disconnect();
  }

  private wakeFirst(url: string): void {
    const { wake, macs } = this.load();
    const wantedUntil = this.wakeWantedUntil;
    if (!wake || !macs[url]?.length || this.now() >= wantedUntil) return;
    this.wakeWantedUntil = 0;
    this.lastWakeAt = this.now();
    this.hurryUntil = this.now() + this.timings.hurryForMs;
    void this.deps.wake(macs[url]).catch(() => false).then((sent) => {
      // Cloud sync may still be starting, or the helper reports again in a moment.
      if (!sent) this.wakeWantedUntil = wantedUntil;
    });
  }

  /** A sleeping computer cannot say how to wake it, so its addresses are kept from when it was on. */
  private learnMacs(): void {
    const { wake, order, macs } = this.load();
    const wait = order[0] && macs[order[0]]?.length ? this.timings.relearnMs : this.timings.learnMs;
    if (!wake || this.now() - this.lastLearnAt < wait) return;
    this.lastLearnAt = this.now();
    void this.deps.findMacs().then((found) => {
      const stored = this.load();
      const before = JSON.stringify(stored.macs);
      for (const { url, macs: list } of found) {
        if (stored.order.includes(url) && list.length) stored.macs[url] = list;
      }
      if (JSON.stringify(stored.macs) === before) return;
      this.save();
      this.deps.onChange(this.view());
    }).catch(() => undefined);
  }
}
