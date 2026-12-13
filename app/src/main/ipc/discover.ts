import type { DiscoverFeedbackRequest, WatchlistAddRequest } from "../../shared/types";
import { TMDB_API_KEY } from "../config";
import {
  addToWatchlistResolved,
  getDiscoverSuggestions,
  getSimilarMovies,
  getWatchlistWithStatus,
} from "../discover";
import {
  clearDiscoverFeedback,
  getDiscoverFeedback,
  getDiscoverSettings,
  removeFromWatchlist,
  reorderWatchlist,
  setDiscoverFeedback,
  updateDiscoverSettings,
  updateWatchlistNote,
} from "../watchlist-store";
import { errorMessage, sanitizeRelPath, type IpcContext } from "./shared";

export function registerDiscoverIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted } = ctx;

  handleTrusted("lumex:getDiscoverSettings", () => getDiscoverSettings());
  handleTrusted("lumex:updateDiscoverSettings", (_event, patch: unknown) => {
    try {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        return { ok: false, error: "Invalid Discover settings" };
      }
      return { ok: true, settings: updateDiscoverSettings(patch as { enabled?: unknown }) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:getDiscoverSuggestions", async (_event, opts?: unknown) => {
    const refresh = Boolean(opts && typeof opts === "object" && (opts as { refresh?: unknown }).refresh === true);
    return await getDiscoverSuggestions({ refresh });
  });

  handleTrusted("lumex:getSimilarMovies", async (_event, tmdbId: unknown) => {
    if (typeof tmdbId !== "number" || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
      return { ok: false, error: "Invalid TMDB ID", items: [] };
    }
    try {
      return { ok: true, items: await getSimilarMovies(tmdbId) };
    } catch (err) {
      return { ok: false, error: errorMessage(err), items: [] };
    }
  });

  handleTrusted("lumex:getDiscoverFeedback", () => getDiscoverFeedback());
  handleTrusted("lumex:setDiscoverFeedback", (_event, req: unknown) => {
    try {
      if (!req || typeof req !== "object" || Array.isArray(req)) {
        return { ok: false, error: "Invalid feedback payload" };
      }
      const r = req as Partial<DiscoverFeedbackRequest>;
      if (typeof r.tmdbId !== "number" || !Number.isSafeInteger(r.tmdbId) || r.tmdbId <= 0) {
        return { ok: false, error: "Invalid TMDB movie ID" };
      }
      if (r.kind !== "dismissed" && r.kind !== "seen") {
        return { ok: false, error: "Invalid feedback type" };
      }
      const feedback = setDiscoverFeedback({
        tmdbId: r.tmdbId,
        kind: r.kind,
        liked: r.kind === "seen" ? Boolean(r.liked) : false,
        title: typeof r.title === "string" ? r.title : "",
        year: typeof r.year === "string" ? r.year : "",
        posterUrl: typeof r.posterUrl === "string" ? r.posterUrl : "",
      });
      return { ok: true, feedback };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:clearDiscoverFeedback", (_event, tmdbId: unknown) => {
    try {
      if (typeof tmdbId !== "number" || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
        return { ok: false, error: "Invalid TMDB movie ID" };
      }
      return { ok: true, feedback: clearDiscoverFeedback(tmdbId) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:getWatchlist", () => getWatchlistWithStatus());
  handleTrusted("lumex:addToWatchlist", async (_event, req: unknown) => {
    try {
      if (!req || typeof req !== "object" || Array.isArray(req)) {
        return { ok: false, items: [], hasTmdbKey: Boolean(TMDB_API_KEY), error: "Invalid watchlist movie" };
      }
      const r = req as Partial<WatchlistAddRequest>;
      let libraryPath: string | null = null;
      if (r.libraryPath !== undefined && r.libraryPath !== null && r.libraryPath !== "") {
        const clean = sanitizeRelPath(r.libraryPath);
        if (!clean) {
          return { ok: false, items: [], hasTmdbKey: Boolean(TMDB_API_KEY), error: "Invalid movie path" };
        }
        libraryPath = clean;
      }
      return await addToWatchlistResolved({
        tmdbId: typeof r.tmdbId === "number" && Number.isSafeInteger(r.tmdbId) && r.tmdbId > 0 ? r.tmdbId : null,
        libraryPath,
        title: typeof r.title === "string" ? r.title : "",
        originalTitle: typeof r.originalTitle === "string" ? r.originalTitle : undefined,
        year: typeof r.year === "string" ? r.year : "",
        posterUrl: typeof r.posterUrl === "string" ? r.posterUrl : "",
        rating: typeof r.rating === "number" && Number.isFinite(r.rating) ? r.rating : null,
        note: typeof r.note === "string" ? r.note : undefined,
      });
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:removeFromWatchlist", (_event, id: unknown) => {
    try {
      if (typeof id !== "string" || !id.trim()) {
        return { ...getWatchlistWithStatus(), ok: false, error: "Invalid watchlist item ID" };
      }
      removeFromWatchlist(id.trim());
      return getWatchlistWithStatus();
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:updateWatchlistNote", (_event, id: unknown, note: unknown) => {
    try {
      if (typeof id !== "string" || !id.trim() || typeof note !== "string") {
        return { ...getWatchlistWithStatus(), ok: false, error: "Invalid watchlist note" };
      }
      updateWatchlistNote(id.trim(), note);
      return getWatchlistWithStatus();
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:reorderWatchlist", (_event, orderedIds: unknown) => {
    try {
      if (!Array.isArray(orderedIds) || orderedIds.length > 2000 || orderedIds.some((id) => typeof id !== "string")) {
        return { ...getWatchlistWithStatus(), ok: false, error: "Invalid watchlist order" };
      }
      reorderWatchlist(orderedIds as string[]);
      return getWatchlistWithStatus();
    } catch (err) {
      return { ...getWatchlistWithStatus(), ok: false, error: errorMessage(err) };
    }
  });
}
