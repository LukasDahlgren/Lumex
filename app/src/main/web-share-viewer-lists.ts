/**
 * Viewer Favorites and Watchlist for browser sessions, keyed by profile id and stable shared title id.
 * Kept apart from the desktop owner's synced lists (overrides, watchlist-store, cloud sync) and from
 * playback history. Profile ids are independent of passwords, sessions and devices, so ending a
 * session never touches the lists. Pure apart from the injected persistence.
 */
import type { BrowserProfile } from "../shared/web-share-browser";

export type ViewerListName = "favorites" | "watchlist";

export interface ViewerListsData {
  version: 1;
  profiles: Array<{ profileId: string; favorites: string[]; watchlist: string[] }>;
}

/** Injected persistence (the host wires this to a dedicated JSON file). */
export interface ViewerListsStore {
  load(): unknown;
  save(data: ViewerListsData): void;
}

export interface WebShareViewerListsOptions {
  store?: ViewerListsStore;
  /** Most titles one list may hold. */
  maxPerList?: number;
}

export class ViewerListsError extends Error {
  constructor(readonly code: "bad_request" | "unavailable") {
    super(code);
  }
}

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_MAX_PER_LIST = 20_000;
const MAX_PROFILES = 64;

interface ProfileLists {
  favorites: string[];
  watchlist: string[];
}

function cleanIds(raw: unknown, max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of Array.isArray(raw) ? raw : []) {
    if (out.length >= max) break;
    if (typeof id !== "string" || !MOVIE_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export class WebShareViewerLists {
  private readonly store?: ViewerListsStore;
  private readonly maxPerList: number;
  private readonly profiles = new Map<string, ProfileLists>();

  constructor(opts: WebShareViewerListsOptions = {}) {
    this.store = opts.store;
    this.maxPerList = Math.max(1, Math.floor(opts.maxPerList ?? DEFAULT_MAX_PER_LIST));
    let loaded: unknown = null;
    try {
      loaded = this.store?.load();
    } catch {
      loaded = null;
    }
    // A missing or corrupt file loads as empty. It is only rewritten by a real change.
    const profiles = loaded && typeof loaded === "object" && (loaded as { version?: unknown }).version === 1
      ? (loaded as { profiles?: unknown }).profiles
      : null;
    for (const rec of Array.isArray(profiles) ? profiles : []) {
      if (this.profiles.size >= MAX_PROFILES) break;
      if (!rec || typeof rec !== "object") continue;
      const r = rec as Record<string, unknown>;
      if (typeof r.profileId !== "string" || !PROFILE_ID_RE.test(r.profileId) || this.profiles.has(r.profileId)) continue;
      this.profiles.set(r.profileId, {
        favorites: cleanIds(r.favorites, this.maxPerList),
        watchlist: cleanIds(r.watchlist, this.maxPerList),
      });
    }
  }

  /**
   * The profile's lists, keeping only titles `isShared` still accepts, in the order they were added.
   * Unshared titles are hidden, not deleted, so they return if the title is shared again.
   */
  read(profileId: string, isShared: (movieId: string) => boolean): BrowserProfile {
    const lists = PROFILE_ID_RE.test(profileId) ? this.profiles.get(profileId) : undefined;
    return {
      profileId,
      favorites: (lists?.favorites ?? []).filter((id) => isShared(id)),
      watchlist: (lists?.watchlist ?? []).filter((id) => isShared(id)),
    };
  }

  /** Whether `movieId` is on the list, ignoring current sharing. */
  has(profileId: string, list: ViewerListName, movieId: string): boolean {
    return this.profiles.get(profileId)?.[list].includes(movieId) === true;
  }

  /**
   * Set membership idempotently. A repeated add keeps the title's position and writes nothing.
   * Throws ViewerListsError("bad_request") for malformed ids or a full list, and
   * ViewerListsError("unavailable") when the change could not be saved (it is rolled back).
   * Callers must check that the title is currently shared first.
   */
  set(profileId: string, list: ViewerListName, movieId: string, on: boolean): boolean {
    if (!PROFILE_ID_RE.test(profileId) || !MOVIE_ID_RE.test(movieId) || (list !== "favorites" && list !== "watchlist")) {
      throw new ViewerListsError("bad_request");
    }
    let lists = this.profiles.get(profileId);
    const index = lists ? lists[list].indexOf(movieId) : -1;
    if (on ? index >= 0 : index < 0) return false;
    const created = !lists;
    if (!lists) {
      if (this.profiles.size >= MAX_PROFILES) throw new ViewerListsError("bad_request");
      lists = { favorites: [], watchlist: [] };
    }
    const before = lists[list];
    if (on && before.length >= this.maxPerList) throw new ViewerListsError("bad_request");
    lists[list] = on ? [...before, movieId] : before.filter((id) => id !== movieId);
    if (created) this.profiles.set(profileId, lists);
    try {
      this.store?.save(this.exportData());
    } catch {
      lists[list] = before;
      if (created) this.profiles.delete(profileId);
      throw new ViewerListsError("unavailable");
    }
    return true;
  }

  /** Data exactly as persisted. */
  exportData(): ViewerListsData {
    return {
      version: 1,
      profiles: [...this.profiles].map(([profileId, l]) => ({
        profileId,
        favorites: [...l.favorites],
        watchlist: [...l.watchlist],
      })),
    };
  }
}
