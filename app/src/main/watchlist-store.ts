import crypto from "node:crypto";
import fs from "node:fs";
import {
  getDiscoverFeedbackPath,
  getDiscoverSettingsPath,
  getWatchlistPath,
  utcNowIso,
} from "./config";
import { hasSyncSink, isSharedPath, queueSync } from "./sync-events";
import { writeAtomic } from "./sync-engine";
import type {
  DiscoverFeedbackEntry,
  DiscoverFeedbackRequest,
  DiscoverFeedbackState,
  DiscoverSettings,
  WatchlistAddRequest,
  WatchlistItem,
} from "../shared/types";

const MAX_WATCHLIST_ITEMS = 2000;
const MAX_NOTE_LEN = 500;
const MAX_TITLE_LEN = 240;
const ISO_REGION_RE = /^[A-Z]{2}$/;
const WATCHLIST_ID_RE = /^(?:tmdb:[1-9]\d{0,9}|lib:[0-9a-f]{16}|local:[0-9a-f]{16})$/;

let watchlistItems: WatchlistItem[] = [];
let discoverFeedback: DiscoverFeedbackState = { dismissed: {}, seen: {} };
let discoverSettingsRaw: { enabled: boolean; watchRegion: string } = {
  enabled: false,
  watchRegion: "",
};

function readJson<T>(filename: string, fallback: T): T {
  try {
    if (!fs.existsSync(filename)) return fallback;
    return JSON.parse(fs.readFileSync(filename, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, maxLen);
}

function cleanNote(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, MAX_NOTE_LEN);
}

function cleanYear(value: unknown): string {
  const s = typeof value === "string" ? value.trim() : "";
  return /^\d{4}$/.test(s) ? s : "";
}

function cleanPosterUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  const trimmed = value.trim().slice(0, 2048);
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? trimmed : "";
  } catch {
    return "";
  }
}

function cleanIsoTimestamp(value: unknown): string {
  if (typeof value === "string" && value.trim() && Number.isFinite(Date.parse(value))) {
    return value.trim();
  }
  return utcNowIso();
}

function cleanRating(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value <= 0 || value > 10) return null;
  return Math.round(value * 10) / 10;
}

export function detectOsRegion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as { app?: { getLocaleCountryCode?: () => string; getLocale?: () => string } };
    const cc = electron?.app?.getLocaleCountryCode?.()?.toUpperCase() || "";
    if (ISO_REGION_RE.test(cc)) return cc;
    const electronLocale = electron?.app?.getLocale?.() || "";
    const fromElectron = extractRegionFromLocale(electronLocale);
    if (fromElectron) return fromElectron;
  } catch {
    // Outside Electron (unit tests / Node CLI)
  }
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale || "";
    const fromIntl = extractRegionFromLocale(intlLocale);
    if (fromIntl) return fromIntl;
  } catch {
    // Fallback below
  }
  return "US";
}

export function extractRegionFromLocale(locale: string): string {
  if (!locale || typeof locale !== "string") return "";
  // Examples: "sv-SE", "en_US.UTF-8", "zh-Hant-TW"
  const cleaned = locale.split(".")[0].replace(/_/g, "-");
  const parts = cleaned.split("-").filter(Boolean);
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    const candidate = parts[i].toUpperCase();
    if (ISO_REGION_RE.test(candidate)) return candidate;
  }
  return "";
}

export function isSyncableWatchlistItem(item: WatchlistItem): boolean {
  if (item.id.startsWith("local:")) return false;
  if (item.libraryPath && !isSharedPath(item.libraryPath)) return false;
  return true;
}

function sanitizeWatchlistItem(raw: unknown): WatchlistItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  if (!WATCHLIST_ID_RE.test(id)) return null;
  const tmdbId = r.tmdbId === null || r.tmdbId === undefined
    ? (id.startsWith("tmdb:") ? Number(id.slice(5)) : null)
    : (typeof r.tmdbId === "number" && Number.isSafeInteger(r.tmdbId) && r.tmdbId > 0 ? r.tmdbId : null);
  const title = cleanText(r.title, MAX_TITLE_LEN);
  if (!title) return null;
  const originalTitle = cleanText(r.originalTitle, MAX_TITLE_LEN);
  const year = cleanYear(r.year);
  const posterUrl = cleanPosterUrl(r.posterUrl);
  const rating = cleanRating(r.rating);
  const note = cleanNote(r.note);
  const addedAt = cleanIsoTimestamp(r.addedAt);
  const updatedAt = cleanIsoTimestamp(r.updatedAt || addedAt);
  const sortOrder = typeof r.sortOrder === "number" && Number.isFinite(r.sortOrder)
    ? Math.trunc(r.sortOrder)
    : 0;
  const rawLibraryPath = typeof r.libraryPath === "string" && r.libraryPath.trim() && !r.libraryPath.includes("\0")
    ? r.libraryPath.trim().replace(/^\/+/, "")
    : null;
  return {
    id,
    tmdbId,
    title,
    ...(originalTitle ? { originalTitle } : {}),
    year,
    posterUrl,
    rating,
    note,
    addedAt,
    sortOrder,
    updatedAt,
    ...(rawLibraryPath ? { libraryPath: rawLibraryPath } : {}),
  };
}

function sanitizeFeedbackEntry(raw: unknown, fallbackKind?: "dismissed" | "seen"): DiscoverFeedbackEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const tmdbId = typeof r.tmdbId === "number" && Number.isSafeInteger(r.tmdbId) && r.tmdbId > 0 ? r.tmdbId : 0;
  if (!tmdbId) return null;
  const kind = r.kind === "dismissed" || r.kind === "seen" ? r.kind : fallbackKind;
  if (!kind) return null;
  const liked = kind === "seen" ? Boolean(r.liked) : false;
  const title = cleanText(r.title, MAX_TITLE_LEN) || `Movie #${tmdbId}`;
  const year = cleanYear(r.year);
  const posterUrl = cleanPosterUrl(r.posterUrl);
  const updatedAt = cleanIsoTimestamp(r.updatedAt);
  return { tmdbId, kind, liked, title, year, posterUrl, updatedAt };
}

function sortWatchlistItems(items: WatchlistItem[]): WatchlistItem[] {
  return [...items].sort((a, b) => a.sortOrder - b.sortOrder || b.addedAt.localeCompare(a.addedAt) || a.id.localeCompare(b.id));
}

function saveWatchlist(): void {
  writeAtomic(getWatchlistPath(), { version: 1, items: watchlistItems });
}

function saveFeedback(): void {
  writeAtomic(getDiscoverFeedbackPath(), { version: 1, ...discoverFeedback });
}

function saveSettings(): void {
  writeAtomic(getDiscoverSettingsPath(), { version: 1, ...discoverSettingsRaw });
}

export function loadWatchlistState(): void {
  const savedWatchlist = readJson<{ items?: unknown[] }>(getWatchlistPath(), { items: [] });
  const items: WatchlistItem[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(savedWatchlist?.items) ? savedWatchlist.items : []) {
    const clean = sanitizeWatchlistItem(raw);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    items.push(clean);
  }
  watchlistItems = sortWatchlistItems(items).slice(0, MAX_WATCHLIST_ITEMS);

  const savedFeedback = readJson<{ dismissed?: Record<string, unknown>; seen?: Record<string, unknown> }>(
    getDiscoverFeedbackPath(),
    { dismissed: {}, seen: {} },
  );
  const dismissed: Record<string, DiscoverFeedbackEntry> = {};
  const seenMap: Record<string, DiscoverFeedbackEntry> = {};
  if (savedFeedback?.dismissed && typeof savedFeedback.dismissed === "object") {
    for (const raw of Object.values(savedFeedback.dismissed)) {
      const clean = sanitizeFeedbackEntry(raw, "dismissed");
      if (clean) dismissed[String(clean.tmdbId)] = clean;
    }
  }
  if (savedFeedback?.seen && typeof savedFeedback.seen === "object") {
    for (const raw of Object.values(savedFeedback.seen)) {
      const clean = sanitizeFeedbackEntry(raw, "seen");
      if (clean) {
        delete dismissed[String(clean.tmdbId)];
        seenMap[String(clean.tmdbId)] = clean;
      }
    }
  }
  discoverFeedback = { dismissed, seen: seenMap };

  const savedSettings = readJson<{ enabled?: unknown; watchRegion?: unknown }>(
    getDiscoverSettingsPath(),
    { enabled: false, watchRegion: "" },
  );
  const rawRegion = typeof savedSettings?.watchRegion === "string" ? savedSettings.watchRegion.trim().toUpperCase() : "";
  discoverSettingsRaw = {
    // Privacy: Discover is strictly opt-in (off by default).
    enabled: savedSettings?.enabled === true,
    watchRegion: ISO_REGION_RE.test(rawRegion) ? rawRegion : "",
  };
}

export function getDiscoverSettings(): DiscoverSettings {
  const effectiveRegion = discoverSettingsRaw.watchRegion || detectOsRegion();
  return {
    enabled: discoverSettingsRaw.enabled,
    watchRegion: discoverSettingsRaw.watchRegion,
    effectiveRegion,
  };
}

export function updateDiscoverSettings(patch: { enabled?: unknown; watchRegion?: unknown }): DiscoverSettings {
  const next = { ...discoverSettingsRaw };
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") throw new Error("Invalid Discover enabled setting");
    next.enabled = patch.enabled;
  }
  if (patch.watchRegion !== undefined) {
    if (typeof patch.watchRegion !== "string") throw new Error("Invalid watch region");
    const region = patch.watchRegion.trim().toUpperCase();
    if (region !== "" && !ISO_REGION_RE.test(region)) {
      throw new Error("Choose a valid 2-letter country code or Auto.");
    }
    next.watchRegion = region;
  }
  discoverSettingsRaw = next;
  saveSettings();
  return getDiscoverSettings();
}

export function getWatchlistItems(): WatchlistItem[] {
  return watchlistItems.map((item) => ({ ...item }));
}

export function getWatchlistCount(): number {
  return watchlistItems.length;
}

export function makeWatchlistId(tmdbId: number | null | undefined, libraryPath?: string | null): string {
  if (typeof tmdbId === "number" && Number.isSafeInteger(tmdbId) && tmdbId > 0) {
    return `tmdb:${tmdbId}`;
  }
  const cleanPath = (libraryPath || "").trim().replace(/^\/+/, "");
  if (!cleanPath) throw new Error("A TMDB ID or library movie path is required.");
  const hash = crypto.createHash("sha256").update(cleanPath).digest("hex").slice(0, 16);
  return isSharedPath(cleanPath) ? `lib:${hash}` : `local:${hash}`;
}

export function addToWatchlist(req: WatchlistAddRequest): WatchlistItem {
  const title = cleanText(req?.title, MAX_TITLE_LEN);
  if (!title) throw new Error("Movie title is required.");
  const tmdbId = typeof req?.tmdbId === "number" && Number.isSafeInteger(req.tmdbId) && req.tmdbId > 0
    ? req.tmdbId
    : null;
  const rawLibPath = typeof req?.libraryPath === "string" && req.libraryPath.trim() && !req.libraryPath.includes("\0")
    ? req.libraryPath.trim().replace(/^\/+/, "")
    : null;
  const id = makeWatchlistId(tmdbId, rawLibPath);
  const now = utcNowIso();

  const existing = watchlistItems.find((item) => item.id === id);
  const minOrder = watchlistItems.length ? Math.min(...watchlistItems.map((item) => item.sortOrder)) : 1;
  // Never store device-local paths on synced TMDB-keyed items so local disk paths stay private.
  const libraryPath = tmdbId !== null ? null : rawLibPath;

  const nextItem: WatchlistItem = existing
    ? {
        ...existing,
        tmdbId: tmdbId ?? existing.tmdbId,
        title,
        ...(cleanText(req?.originalTitle, MAX_TITLE_LEN)
          ? { originalTitle: cleanText(req.originalTitle, MAX_TITLE_LEN) }
          : existing.originalTitle ? { originalTitle: existing.originalTitle } : {}),
        year: cleanYear(req?.year) || existing.year,
        posterUrl: cleanPosterUrl(req?.posterUrl) || existing.posterUrl,
        rating: cleanRating(req?.rating) ?? existing.rating,
        note: req?.note !== undefined ? cleanNote(req.note) : existing.note,
        updatedAt: now,
      }
    : {
        id,
        tmdbId,
        title,
        ...(cleanText(req?.originalTitle, MAX_TITLE_LEN) ? { originalTitle: cleanText(req.originalTitle, MAX_TITLE_LEN) } : {}),
        year: cleanYear(req?.year),
        posterUrl: cleanPosterUrl(req?.posterUrl),
        rating: cleanRating(req?.rating),
        note: cleanNote(req?.note),
        addedAt: now,
        sortOrder: minOrder - 1,
        updatedAt: now,
        ...(libraryPath ? { libraryPath } : {}),
      };

  if (!existing && watchlistItems.length >= MAX_WATCHLIST_ITEMS) {
    throw new Error(`Watchlist is limited to ${MAX_WATCHLIST_ITEMS} movies.`);
  }

  if (isSyncableWatchlistItem(nextItem) && hasSyncSink()) {
    queueSync("/api/watchlist/upsert", {
      id: nextItem.id,
      tmdbId: nextItem.tmdbId,
      title: nextItem.title,
      originalTitle: nextItem.originalTitle || "",
      year: nextItem.year,
      posterUrl: nextItem.posterUrl,
      rating: nextItem.rating,
      note: nextItem.note,
      addedAt: nextItem.addedAt,
      sortOrder: nextItem.sortOrder,
      updatedAt: nextItem.updatedAt,
    });
  }

  watchlistItems = sortWatchlistItems([
    ...watchlistItems.filter((item) => item.id !== id),
    nextItem,
  ]);
  saveWatchlist();
  return { ...nextItem };
}

export function removeFromWatchlist(id: string): boolean {
  if (typeof id !== "string" || !WATCHLIST_ID_RE.test(id)) {
    throw new Error("Invalid watchlist item ID.");
  }
  const existing = watchlistItems.find((item) => item.id === id);
  if (!existing) return false;
  const now = utcNowIso();
  if (isSyncableWatchlistItem(existing) && hasSyncSink()) {
    queueSync("/api/watchlist/remove", { id, updatedAt: now });
  }
  watchlistItems = watchlistItems.filter((item) => item.id !== id);
  saveWatchlist();
  return true;
}

export function updateWatchlistNote(id: string, note: string): WatchlistItem {
  if (typeof id !== "string" || !WATCHLIST_ID_RE.test(id)) {
    throw new Error("Invalid watchlist item ID.");
  }
  const existing = watchlistItems.find((item) => item.id === id);
  if (!existing) throw new Error("This movie is no longer on your watchlist.");
  const nextNote = cleanNote(note);
  const now = utcNowIso();
  const updated: WatchlistItem = { ...existing, note: nextNote, updatedAt: now };
  if (isSyncableWatchlistItem(updated) && hasSyncSink()) {
    queueSync("/api/watchlist/upsert", {
      id: updated.id,
      tmdbId: updated.tmdbId,
      title: updated.title,
      originalTitle: updated.originalTitle || "",
      year: updated.year,
      posterUrl: updated.posterUrl,
      rating: updated.rating,
      note: updated.note,
      addedAt: updated.addedAt,
      sortOrder: updated.sortOrder,
      updatedAt: updated.updatedAt,
    });
  }
  watchlistItems = watchlistItems.map((item) => (item.id === id ? updated : item));
  saveWatchlist();
  return { ...updated };
}

export function reorderWatchlist(orderedIds: string[]): WatchlistItem[] {
  if (!Array.isArray(orderedIds) || orderedIds.some((id) => typeof id !== "string" || !WATCHLIST_ID_RE.test(id))) {
    throw new Error("Invalid watchlist order.");
  }
  const byId = new Map(watchlistItems.map((item) => [item.id, item]));
  const next: WatchlistItem[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    const item = byId.get(id);
    if (!item || seen.has(id)) continue;
    seen.add(id);
    next.push(item);
  }
  for (const item of watchlistItems) {
    if (!seen.has(item.id)) next.push(item);
  }
  const now = utcNowIso();
  const reassigned = next.map((item, idx) => ({ ...item, sortOrder: idx, updatedAt: now }));
  const syncOrder = reassigned
    .filter(isSyncableWatchlistItem)
    .map((item) => ({ id: item.id, sortOrder: item.sortOrder }));
  if (syncOrder.length && hasSyncSink()) {
    queueSync("/api/watchlist/reorder", { order: syncOrder, updatedAt: now });
  }
  watchlistItems = reassigned;
  saveWatchlist();
  return getWatchlistItems();
}

export function getDiscoverFeedback(): DiscoverFeedbackState {
  return {
    dismissed: structuredClone(discoverFeedback.dismissed),
    seen: structuredClone(discoverFeedback.seen),
  };
}

export function setDiscoverFeedback(req: DiscoverFeedbackRequest): DiscoverFeedbackState {
  if (!req || !Number.isSafeInteger(req.tmdbId) || req.tmdbId <= 0) {
    throw new Error("Invalid TMDB movie ID.");
  }
  if (req.kind !== "dismissed" && req.kind !== "seen") {
    throw new Error("Invalid feedback type.");
  }
  const key = String(req.tmdbId);
  const now = utcNowIso();
  const entry: DiscoverFeedbackEntry = {
    tmdbId: req.tmdbId,
    kind: req.kind,
    liked: req.kind === "seen" ? Boolean(req.liked) : false,
    title: cleanText(req.title, MAX_TITLE_LEN) || `Movie #${req.tmdbId}`,
    year: cleanYear(req.year),
    posterUrl: cleanPosterUrl(req.posterUrl),
    updatedAt: now,
  };
  if (hasSyncSink()) {
    queueSync("/api/discover/feedback", { ...entry, deleted: false });
  }
  if (req.kind === "dismissed") {
    delete discoverFeedback.seen[key];
    discoverFeedback.dismissed[key] = entry;
  } else {
    delete discoverFeedback.dismissed[key];
    discoverFeedback.seen[key] = entry;
  }
  saveFeedback();
  return getDiscoverFeedback();
}

export function clearDiscoverFeedback(tmdbId: number): DiscoverFeedbackState {
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
    throw new Error("Invalid TMDB movie ID.");
  }
  const key = String(tmdbId);
  const existed = Boolean(discoverFeedback.dismissed[key] || discoverFeedback.seen[key]);
  if (!existed) return getDiscoverFeedback();
  const now = utcNowIso();
  if (hasSyncSink()) {
    queueSync("/api/discover/feedback", {
      tmdbId,
      kind: discoverFeedback.seen[key] ? "seen" : "dismissed",
      liked: false,
      title: "",
      year: "",
      posterUrl: "",
      deleted: true,
      updatedAt: now,
    });
  }
  delete discoverFeedback.dismissed[key];
  delete discoverFeedback.seen[key];
  saveFeedback();
  return getDiscoverFeedback();
}

/** Snapshot of syncable local watchlist and discover feedback for one-time migration. */
export function getWatchlistSyncBootstrap(): {
  watchlist: WatchlistItem[];
  discover: DiscoverFeedbackState;
} {
  return {
    watchlist: watchlistItems.filter(isSyncableWatchlistItem).map((item) => ({ ...item })),
    discover: getDiscoverFeedback(),
  };
}

export function hasLocalWatchlistSyncData(): boolean {
  return watchlistItems.some(isSyncableWatchlistItem) ||
    Object.keys(discoverFeedback.dismissed).length > 0 ||
    Object.keys(discoverFeedback.seen).length > 0;
}

/** Applies synced watchlist snapshot from server, preserving any device-local non-TMDB entries. */
export function applySyncedWatchlist(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rawItems = (value as { items?: unknown }).items;
  if (!Array.isArray(rawItems)) return false;

  const localOnly = watchlistItems.filter((item) => !isSyncableWatchlistItem(item));
  const merged: WatchlistItem[] = [];
  const seen = new Set<string>();
  for (const raw of rawItems) {
    const clean = sanitizeWatchlistItem(raw);
    if (!clean || !isSyncableWatchlistItem(clean) || seen.has(clean.id)) continue;
    seen.add(clean.id);
    merged.push(clean);
  }
  for (const item of localOnly) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  const next = sortWatchlistItems(merged).slice(0, MAX_WATCHLIST_ITEMS);
  if (JSON.stringify(watchlistItems) === JSON.stringify(next)) return false;
  watchlistItems = next;
  saveWatchlist();
  return true;
}

/** Applies synced discover feedback snapshot (dismissed + seen-elsewhere) from server. */
export function applySyncedDiscoverFeedback(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as { dismissed?: unknown; seen?: unknown };
  const dismissed: Record<string, DiscoverFeedbackEntry> = {};
  const seen: Record<string, DiscoverFeedbackEntry> = {};
  if (raw.dismissed && typeof raw.dismissed === "object" && !Array.isArray(raw.dismissed)) {
    for (const entry of Object.values(raw.dismissed as Record<string, unknown>)) {
      const clean = sanitizeFeedbackEntry(entry, "dismissed");
      if (clean) dismissed[String(clean.tmdbId)] = clean;
    }
  }
  if (raw.seen && typeof raw.seen === "object" && !Array.isArray(raw.seen)) {
    for (const entry of Object.values(raw.seen as Record<string, unknown>)) {
      const clean = sanitizeFeedbackEntry(entry, "seen");
      if (clean) {
        delete dismissed[String(clean.tmdbId)];
        seen[String(clean.tmdbId)] = clean;
      }
    }
  }
  const next: DiscoverFeedbackState = { dismissed, seen };
  if (JSON.stringify(discoverFeedback) === JSON.stringify(next)) return false;
  discoverFeedback = next;
  saveFeedback();
  return true;
}
