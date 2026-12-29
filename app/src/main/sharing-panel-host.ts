/**
 * The host computer the menu bar panel is about: which one it is, whether it is reachable, and what is
 * worth a notification while the panel is closed. No Electron here, and the clock can be replaced.
 */
import { readJsonFile, writeJsonAtomic } from "./json-file";

export interface SavedHost {
  hostId: string;
  hostName: string;
  lastSeenAt?: number;
}

type ListedHost = { deviceId: string; deviceName: string };

interface StoredMemory {
  hostId?: unknown;
  hostName?: unknown;
  lastSeenAt?: unknown;
  preferLocal?: unknown;
}

const SAVE_SEEN_MS = 60_000;
/**
 * How long the last answer from the sync server counts as current. Long enough for the 20 s background
 * check to still count when the panel opens, and for a few failed refreshes not to flicker. The server
 * itself keeps a silent host listed for 45 s.
 */
const FRESH_MS = 30_000;

/** Remembers one host across restarts, and whether the user explicitly switched the panel to this Mac. */
export class HostMemory {
  private saved: SavedHost | null;
  private localPreferred: boolean;
  private savedAt = 0;
  private refreshedAt = -Infinity;

  constructor(private readonly file: string, private readonly now: () => number = Date.now) {
    const raw = readJsonFile<StoredMemory>(file);
    this.saved = typeof raw?.hostId === "string" && raw.hostId && typeof raw.hostName === "string"
      ? { hostId: raw.hostId, hostName: raw.hostName, ...(typeof raw.lastSeenAt === "number" ? { lastSeenAt: raw.lastSeenAt } : {}) }
      : null;
    this.localPreferred = raw?.preferLocal === true;
  }

  /** The remembered remote host, even while the panel is viewing this Mac. */
  get host(): SavedHost | null {
    return this.saved;
  }

  /** True when the user explicitly chose to view this Mac instead of a remote host. */
  get preferLocal(): boolean {
    return this.localPreferred;
  }

  /** The remote host the panel should currently display, or null when viewing this Mac. */
  get activeHost(): SavedHost | null {
    return this.localPreferred ? null : this.saved;
  }

  /** Whether the list of hosts is recent enough to show as it is. */
  isFresh(): boolean {
    return this.now() - this.refreshedAt < FRESH_MS;
  }

  /** Call after each successful refresh. `mayAdopt` is false on a computer that is probably the host itself. */
  noteRefresh(listed: ListedHost[], mayAdopt: boolean): void {
    this.refreshedAt = this.now();
    if (!this.saved) {
      if (mayAdopt && !this.localPreferred && listed[0]) this.choose(listed[0]);
      return;
    }
    const seen = listed.find((h) => h.deviceId === this.saved!.hostId);
    if (!seen) return;
    const renamed = seen.deviceName !== this.saved.hostName;
    this.saved = { hostId: seen.deviceId, hostName: seen.deviceName, lastSeenAt: this.now() };
    if (renamed || this.now() - this.savedAt >= SAVE_SEEN_MS) this.save();
  }

  /** Select a listed remote host and view it. */
  choose(host: ListedHost): void {
    this.saved = { hostId: host.deviceId, hostName: host.deviceName, lastSeenAt: this.now() };
    this.localPreferred = false;
    this.save();
  }

  /** Switch back to the remembered host (even while it is offline). */
  selectSaved(): void {
    if (!this.saved || !this.localPreferred) return;
    this.localPreferred = false;
    this.save();
  }

  /** View this Mac without forgetting the remote host or snapping back on the next refresh. */
  chooseLocal(): void {
    if (this.localPreferred) return;
    this.localPreferred = true;
    this.save();
  }

  /** Forget the remembered remote host and return to viewing this Mac. */
  forget(): void {
    this.saved = null;
    this.localPreferred = false;
    this.save();
  }

  private save(): void {
    this.savedAt = this.now();
    const data: Record<string, unknown> = { ...(this.saved ?? {}) };
    if (this.localPreferred) data.preferLocal = true;
    writeJsonAtomic(this.file, data);
  }
}

const OFFLINE_AFTER_MS = 60_000;
/** At least two 20 s checks are missing: this Mac slept or could not reach the sync server. */
const CHECK_GAP_MS = 45_000;

export interface HostCheck {
  id: string;
  name: string;
  listed: boolean;
  /** TVs waiting for approval on the host. */
  pending: Array<{ ip: string; name: string }>;
}

/** Decides what to notify about. Feed it successful refreshes only: a failed one says nothing about the host. */
export class HostWatch {
  private hostId = "";
  private known = new Set<string>();
  private seenOnline = false;
  private absentSince: number | null = null;
  private checkedAt = -Infinity;

  constructor(private readonly now: () => number = Date.now) {}

  /** `showing` is true while the panel is open, where a waiting TV is already in view. */
  check(host: HostCheck, showing: boolean): string[] {
    const now = this.now();
    if (host.id !== this.hostId) {
      this.hostId = host.id;
      this.known.clear();
      this.seenOnline = false;
      this.absentSince = null;
    }
    const gap = now - this.checkedAt > CHECK_GAP_MS;
    this.checkedAt = now;
    if (host.listed) {
      this.seenOnline = true;
      this.absentSince = null;
      const fresh = host.pending.filter((tv) => !this.known.has(tv.ip));
      this.known = new Set(host.pending.map((tv) => tv.ip));
      return showing ? [] : fresh.map((tv) => `${tv.name} wants to connect`);
    }
    if (!this.seenOnline) return [];
    // Time this Mac slept through does not count as the host being away.
    if (this.absentSince === null || gap) this.absentSince = now;
    if (now - this.absentSince < OFFLINE_AFTER_MS) return [];
    this.seenOnline = false; // Once, until it has been online again.
    return [`${host.name} went offline`];
  }
}
