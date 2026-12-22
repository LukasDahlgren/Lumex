// Shows the user added from TMDB, kept in TV Shows even when the library has none of their episodes.
import fs from "node:fs";
import type { AddedShow } from "../shared/types";
import { makeShowKey } from "../shared/episodes";
import { getAddedShowsPath, utcNowIso } from "./config";
import { writeAtomic } from "./sync-engine";

const MAX_SHOWS = 1000;
const POSTER_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w342\/\w[\w.-]*$/;

function sanitize(raw: unknown): AddedShow | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const title = typeof r.title === "string" ? r.title.trim().slice(0, 200) : "";
  if (!title || !Number.isSafeInteger(r.tmdbId) || (r.tmdbId as number) <= 0) return null;
  const year = typeof r.year === "string" && /^(?:19|20)\d{2}$/.test(r.year) ? r.year : "";
  return {
    tmdbId: r.tmdbId as number,
    showKey: makeShowKey(title, year),
    title,
    year,
    posterUrl: typeof r.posterUrl === "string" && POSTER_RE.test(r.posterUrl) ? r.posterUrl : "",
    addedAt: typeof r.addedAt === "string" && Number.isFinite(Date.parse(r.addedAt)) ? r.addedAt : utcNowIso(),
  };
}

/** Throws on a damaged file, so a change never overwrites a list that could not be read. */
function readShows(): AddedShow[] {
  const file = getAddedShowsPath();
  if (!fs.existsSync(file)) return [];
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { shows?: unknown };
  return (Array.isArray(saved?.shows) ? saved.shows : []).map(sanitize).filter((show): show is AddedShow => Boolean(show));
}

export function getAddedShows(): AddedShow[] {
  try { return readShows(); } catch { return []; }
}

export function setShowAdded(raw: unknown, added: boolean): AddedShow[] {
  const show = sanitize(raw);
  if (!show) throw new Error("Invalid show");
  const shows = readShows().filter((entry) => entry.tmdbId !== show.tmdbId);
  if (added) {
    if (shows.length >= MAX_SHOWS) throw new Error(`You can add up to ${MAX_SHOWS} shows.`);
    shows.push(show);
  }
  writeAtomic(getAddedShowsPath(), { version: 1, shows });
  return shows;
}
