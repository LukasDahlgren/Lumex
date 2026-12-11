import fs from "node:fs";
import path from "node:path";
import { getDescriptionCachePath } from "./config";
import type { MovieDescription, MovieEditorialDetails } from "../shared/types";

export const MAX_BACKDROPS = 5;
/** Bump when the TMDB art ranking changes so cached descriptions are refetched once. */
export const ART_VERSION = 3;
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const TMDB_BACKDROP_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w1280\/[\w.-]+$/;
const TMDB_CARD_BACKDROP_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w780\/\w[\w.-]*$/;
const TMDB_LOGO_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w500\/\w[\w.-]*\.(?:png|svg)$/;
const TMDB_PROFILE_RE = /^https:\/\/image\.tmdb\.org\/t\/p\/w185\/\w[\w.-]*$/;
/** About the movie shows a row of cast photos; the hero line still uses the first five names. */
export const MAX_ROLES = 12;

/** A valid TMDB image URL, "" (TMDB has none), or undefined (absent or invalid, so it is fetched again). */
function tmdbArtUrl(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && (value === "" || pattern.test(value)) ? value : undefined;
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

function detailText(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 200) : "";
}

function detailNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(detailText).filter(Boolean))].slice(0, 5);
}

function sanitizeEditorialDetails(value: unknown): MovieEditorialDetails | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const d = value as Record<string, unknown>;
  const roles = (Array.isArray(d.roles) ? d.roles : [])
    .map((role) => {
      const name = detailText(role?.name);
      const character = detailText(role?.character);
      const photoUrl = typeof role?.photoUrl === "string" && TMDB_PROFILE_RE.test(role.photoUrl) ? role.photoUrl : "";
      return photoUrl ? { name, character, photoUrl } : { name, character };
    })
    .filter((role) => role.name).slice(0, MAX_ROLES);
  const releaseDate = detailText(d.releaseDate);
  const originalLanguage = detailText(d.originalLanguage);
  return {
    directors: detailNames(d.directors),
    writers: detailNames(d.writers),
    roles,
    releaseDate: /^\d{4}-\d{2}-\d{2}$/.test(releaseDate) && Number.isFinite(Date.parse(releaseDate)) ? releaseDate : "",
    swedishCertification: detailText(d.swedishCertification),
    studios: detailNames(d.studios),
    originalLanguage: /^[a-z]{2,3}$/.test(originalLanguage) ? originalLanguage : "",
  };
}

/**
 * Accepts only TMDB descriptions in the exact shape the renderer expects.
 * Cached and Railway data are untrusted: a bad entry is a cache miss.
 */
export function sanitizeDescription(value: unknown): MovieDescription | null {
  if (!value || typeof value !== "object") return null;
  const d = value as Record<string, unknown>;
  if (d.source !== "TMDB" || typeof d.overview !== "string" || typeof d.year !== "string") return null;
  if (typeof d.runtime !== "number" || !Number.isFinite(d.runtime) || d.runtime < 0) return null;
  if (!isStrings(d.genres) || !isStrings(d.cast)) return null;
  const urls = Array.isArray(d.backdropUrls) ? d.backdropUrls : [];
  const backdropUrls = urls
    .filter((url): url is string => typeof url === "string" && TMDB_BACKDROP_RE.test(url))
    .slice(0, MAX_BACKDROPS);
  const details = sanitizeEditorialDetails(d.details);
  const originalTitle = detailText(d.originalTitle);
  const cardBackdropUrl = tmdbArtUrl(d.cardBackdropUrl, TMDB_CARD_BACKDROP_RE);
  const logoUrl = tmdbArtUrl(d.logoUrl, TMDB_LOGO_RE);
  const imdbId = typeof d.imdbId === "string" && /^tt\d{7,12}$/.test(d.imdbId) ? d.imdbId : null;
  const tmdbId = Number.isSafeInteger(d.tmdbId) && (d.tmdbId as number) > 0 ? (d.tmdbId as number) : undefined;
  return {
    source: "TMDB",
    ...(tmdbId !== undefined ? { tmdbId } : {}),
    ...(originalTitle ? { originalTitle } : {}),
    backdropUrl: backdropUrls[0] || "",
    backdropUrls,
    ...(cardBackdropUrl !== undefined ? { cardBackdropUrl } : {}),
    ...(logoUrl !== undefined ? { logoUrl } : {}),
    ...(Number.isSafeInteger(d.artVersion) ? { artVersion: d.artVersion as number } : {}),
    overview: d.overview,
    year: d.year,
    runtime: d.runtime,
    genres: d.genres.slice(0, 20),
    cast: d.cast.slice(0, 5),
    ...(details ? { details } : {}),
    ...(imdbId || d.imdbId === null ? { imdbId } : {}),
  };
}

type Entry = { savedAt: number; description: MovieDescription };
let loadedFrom = "";
let entries = new Map<string, Entry>();

function load(): Map<string, Entry> {
  const file = getDescriptionCachePath();
  if (loadedFrom === file) return entries;
  loadedFrom = file;
  entries = new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { savedAt?: unknown; description?: unknown }>;
    for (const [key, entry] of Object.entries(parsed)) {
      const description = sanitizeDescription(entry?.description);
      if (description && typeof entry.savedAt === "number") entries.set(key, { savedAt: entry.savedAt, description });
    }
  } catch { /* A missing or damaged cache only means a refetch. */ }
  return entries;
}

export function readCachedDescription(key: string): MovieDescription | null {
  const entry = load().get(key);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > TTL_MS) return null;
  return entry.description;
}

export function writeCachedDescription(key: string, description: MovieDescription): void {
  const map = load();
  map.delete(key);
  map.set(key, { savedAt: Date.now(), description });
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value as string);
  const file = getDescriptionCachePath();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* The in-memory copy still serves this session. */ }
  finally { try { fs.unlinkSync(tmp); } catch { /* Already renamed. */ } }
}
