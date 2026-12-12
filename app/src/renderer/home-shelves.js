/*
 * Home shelf selection and ranking: pure functions over library items, no DOM and no clock reads.
 *
 * Loaded as a plain script in the renderer (window.LumexShelves) and with require() in Node tests.
 * Other features can reuse it: rankSuggestions() picks "what to watch next" after a title, and
 * isShelfMovie() is the single place that decides which items count as movies (episodes do not).
 *
 * Items are library payload objects (LibraryFilePayload plus the renderer's _parsed title). The
 * fields read are path, name, isVideo, archived, missingOnDisk, kind, favorite, modTime, meta
 * (resolution, hdr, duration in seconds), progress (watched, positionSec, durationSec, playCount,
 * lastPlayedAt), and facets (genres, directors, runtimeMin, imdbRating), all optional.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.LumexShelves = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DAY_MS = 24 * 60 * 60 * 1000;

  /** Shelf ids in their default order. "continue" and "favorites" are the fixed shelves above them. */
  const SHELVES = Object.freeze([
    { id: "because", title: "Because you watched", description: "Same director or genres as a movie you finished recently" },
    { id: "tonight", title: "Short enough for tonight", description: "Unwatched movies under 100 minutes" },
    { id: "spotlight", title: "Spotlight", description: "Changes every hour: one director, genre or decade, long epics, or your best-looking 4K HDR" },
    { id: "recent", title: "New in your library", description: "Unwatched movies added in the last 45 days" },
    { id: "rated", title: "Highly rated, not yet watched", description: "IMDb 7.0 or higher, from ratings already saved" },
    { id: "rewatch", title: "Watch again", description: "Movies you played more than once or rated well, not seen in six months" },
    { id: "forgotten", title: "Forgotten", description: "Added over a year ago and never started" },
    { id: "random", title: "Random picks for today", description: "A few unwatched movies that change once a day" },
  ]);
  const SHELF_IDS = SHELVES.map((s) => s.id);

  const DEFAULTS = Object.freeze({
    minItems: 3,
    maxItems: 12,
    randomItems: 5,
    /** A shelf whose candidates were mostly shown above already is dropped instead of thinned. */
    maxOverlap: 0.5,
    tonightMaxMin: 100,
    tonightMinMin: 40,
    recentDays: 45,
    ratedMin: 7,
    rewatchAfterDays: 180,
    rewatchMinRating: 7.5,
    forgottenAfterDays: 365,
    becauseWithinDays: 60,
    epicMinMin: 150,
  });

  /** Saved shelf ids from older versions and the shelf that replaced them. */
  const RENAMED = Object.freeze({ premium: "spotlight" });

  /** Spotlight themes, taken in turn hour by hour; a theme with too few movies is skipped. */
  const SPOTLIGHT_KINDS = Object.freeze(["director", "genre", "decade", "epic", "premium"]);

  /** The one predicate for "this item is a movie that can sit in a Home shelf". */
  function isShelfMovie(item) {
    if (!item || typeof item.path !== "string") return false;
    if (item.isVideo === false || item.archived || item.missingOnDisk) return false;
    if (item.episode && typeof item.episode === "object") return false;
    return (item.kind ?? "movie") === "movie";
  }

  function isFinished(progress) {
    const pos = Number(progress?.positionSec);
    const dur = Number(progress?.durationSec);
    if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(pos)) return false;
    return dur - pos <= Math.min(480, Math.max(5, dur * 0.06));
  }

  function isWatched(item) {
    return Boolean(item?.progress?.watched) || isFinished(item?.progress);
  }

  /** Any playback at all: a resume point, a play count, or a last-played time. */
  function isStarted(item) {
    const p = item?.progress;
    if (!p) return false;
    return Boolean(p.watched) || Number(p.positionSec) > 5 || Number(p.playCount) > 0 || Boolean(p.lastPlayedAt);
  }

  /** Runtime in minutes from the probed file, then TMDB, then the player's last known duration; 0 when unknown. */
  function runtimeMinutes(item) {
    const probed = Number(item?.meta?.duration);
    if (Number.isFinite(probed) && probed > 0) return probed / 60;
    const tmdb = Number(item?.facets?.runtimeMin);
    if (Number.isFinite(tmdb) && tmdb > 0) return tmdb;
    const played = Number(item?.progress?.durationSec);
    return Number.isFinite(played) && played > 0 ? played / 60 : 0;
  }

  /** 3 Dolby Vision, 2 HDR10+, 1 other HDR, 0 for anything that isn't 4K HDR. */
  function premiumRank(item) {
    const meta = item?.meta;
    if (!meta || meta.error || meta.resolution !== "4K") return 0;
    const hdr = String(meta.hdr || "");
    if (!hdr || hdr === "SDR") return 0;
    if (/DV|Dolby Vision/i.test(hdr)) return 3;
    if (/HDR10\+/.test(hdr)) return 2;
    return 1;
  }

  function timeMs(value) {
    const t = typeof value === "string" && value ? Date.parse(value) : NaN;
    return Number.isFinite(t) ? t : 0;
  }

  function titleOf(item) {
    return item?.originalTitle || item?._parsed?.title || item?.override?.title || item?.name || item?.path || "";
  }

  /** The viewer's local calendar day, so the daily pick turns over at local midnight. */
  function localDayKey(now) {
    const d = new Date(typeof now === "number" ? now : now instanceof Date ? now.getTime() : Date.now());
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** The viewer's local hour, e.g. "2026-12-11T20", so Spotlight turns over on the hour. */
  function localHourKey(now) {
    const d = new Date(typeof now === "number" ? now : now instanceof Date ? now.getTime() : Date.now());
    return `${localDayKey(d)}T${String(d.getHours()).padStart(2, "0")}`;
  }

  /** Counts local hours since the epoch; consecutive hours give consecutive numbers. */
  function localHourNumber(now) {
    const d = new Date(now);
    return Math.floor((d.getTime() - d.getTimezoneOffset() * 60000) / 3600000);
  }

  function releaseYear(item) {
    const y = Number(item?.override?.year || item?._parsed?.year);
    return Number.isInteger(y) && y >= 1900 && y <= 2100 ? y : 0;
  }

  /** Groups movies by each value `keysOf` returns (case-insensitive), keeping the first spelling seen. */
  function groupBy(movies, keysOf) {
    const groups = new Map();
    for (const m of movies) {
      for (const raw of keysOf(m)) {
        const name = String(raw || "").trim();
        if (!name) continue;
        const key = normalizeName(name);
        if (!groups.has(key)) groups.set(key, { name, items: [] });
        const group = groups.get(key);
        if (!group.items.includes(m)) group.items.push(m);
      }
    }
    return [...groups.values()];
  }

  /**
   * Spotlight options in the order to try them this hour: [{ key, title, items }]. Each hour moves to the
   * next theme that has enough movies; within a theme (which director, genre, decade) the hour picks one.
   * Later entries are fallbacks for when the first mostly repeats the shelves above it.
   */
  function spotlightOptions(movies, fresh, now, opts) {
    const byTheme = {};
    const enough = (items) => items.length >= opts.minItems;

    byTheme.director = groupBy(fresh, (m) => m.facets?.directors || [])
      .filter((g) => enough(g.items))
      .map((g) => ({ key: `director:${normalizeName(g.name)}`, title: `Directed by ${g.name}`, items: g.items.sort(byRatingThenAdded) }));

    byTheme.genre = groupBy(fresh, (m) => m.facets?.genres || [])
      .filter((g) => enough(g.items))
      .map((g) => ({ key: `genre:${normalizeName(g.name)}`, title: `${g.name} picks`, items: g.items.sort(byRatingThenAdded) }));

    byTheme.decade = groupBy(fresh, (m) => { const y = releaseYear(m); return y ? [String(y - (y % 10))] : []; })
      .filter((g) => enough(g.items))
      .map((g) => ({ key: `decade:${g.name}`, title: `From the ${g.name}s`, items: g.items.sort(byRatingThenAdded) }));

    const epics = fresh.filter((m) => runtimeMinutes(m) >= opts.epicMinMin).sort(byRatingThenAdded);
    byTheme.epic = enough(epics) ? [{ key: "epic", title: "Settle in: epics over 2½ hours", items: epics }] : [];

    const premium = movies.filter((m) => !isWatched(m) && premiumRank(m) > 0)
      .sort((a, b) => premiumRank(b) - premiumRank(a) || byRatingThenAdded(a, b));
    byTheme.premium = enough(premium) ? [{ key: "premium", title: "Your best-looking unwatched movies", items: premium }] : [];

    const kinds = SPOTLIGHT_KINDS.filter((kind) => byTheme[kind].length > 0);
    if (!kinds.length) return [];
    const hourKey = localHourKey(now);
    const start = localHourNumber(now) % kinds.length;
    const out = [];
    for (let i = 0; i < kinds.length; i++) {
      const options = byTheme[kinds[(start + i) % kinds.length]];
      // Rotate the pick within the theme too, starting from this hour's choice.
      const first = hashString(`${hourKey}|${kinds[(start + i) % kinds.length]}`) % options.length;
      for (let j = 0; j < options.length; j++) out.push(options[(first + j) % options.length]);
    }
    return out;
  }

  /** FNV-1a, 32-bit. Stable across runs and platforms. */
  function hashString(text, seed = 0x811c9dc5) {
    let h = seed >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  /**
   * Movies ordered by a per-day hash of their path. Each movie's place depends only on the day and its
   * own path, so adding or removing other movies never reshuffles the rest of today's order.
   */
  function dailyOrder(items, dayKey) {
    return items
      .map((item) => ({ item, h: hashString(`${dayKey}|${item.path}`) }))
      .sort((a, b) => a.h - b.h || (a.item.path < b.item.path ? -1 : 1))
      .map((entry) => entry.item);
  }

  function normalizeName(value) {
    return String(value || "").trim().toLowerCase();
  }

  /** Similarity of a candidate to a seed title: a shared director weighs as much as three shared genres. */
  function similarity(seed, candidate) {
    const seedDirectors = new Set((seed?.facets?.directors || []).map(normalizeName).filter(Boolean));
    const seedGenres = new Set((seed?.facets?.genres || []).map(normalizeName).filter(Boolean));
    let score = 0;
    let sharedDirector = false;
    for (const d of candidate?.facets?.directors || []) {
      if (seedDirectors.has(normalizeName(d))) { score += 3; sharedDirector = true; }
    }
    let sharedGenres = 0;
    for (const g of candidate?.facets?.genres || []) if (seedGenres.has(normalizeName(g))) sharedGenres++;
    score += sharedGenres;
    // One shared genre alone ("Drama") is too weak to call a recommendation.
    const related = sharedDirector || sharedGenres >= Math.min(2, seedGenres.size);
    return related && seedGenres.size + seedDirectors.size > 0 ? score : 0;
  }

  /** Higher-rated, then newer. Used to order shelves that have no stronger ranking of their own. */
  function byRatingThenAdded(a, b) {
    return (Number(b.facets?.imdbRating) || 0) - (Number(a.facets?.imdbRating) || 0)
      || timeMs(b.modTime) - timeMs(a.modTime)
      || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  /**
   * Ranked "watch next" suggestions for a seed title (e.g. a credits panel after a movie ends).
   * Returns up to `limit` unwatched, unstarted movies, most similar first; when there are too few
   * similar titles, fills with the best-quality and highest-rated unwatched ones.
   */
  function rankSuggestions(items, seed, options = {}) {
    const limit = options.limit ?? 6;
    const exclude = toPathSet(options.exclude);
    if (seed?.path) exclude.add(seed.path);
    const pool = (items || []).filter((m) => isShelfMovie(m) && !exclude.has(m.path) && !isStarted(m));
    const scored = pool
      .map((m) => ({ m, s: seed ? similarity(seed, m) : 0 }))
      .filter((e) => e.s > 0)
      .sort((a, b) => b.s - a.s || byRatingThenAdded(a.m, b.m))
      .map((e) => e.m);
    if (options.fill === false || scored.length >= limit) return scored.slice(0, limit);
    const chosen = new Set(scored.map((m) => m.path));
    const fill = pool
      .filter((m) => !chosen.has(m.path))
      .sort((a, b) => premiumRank(b) - premiumRank(a) || byRatingThenAdded(a, b));
    return scored.concat(fill).slice(0, limit);
  }

  function toPathSet(value) {
    if (!value) return new Set();
    if (value instanceof Set) return new Set(value);
    return new Set(Array.from(value, (v) => (typeof v === "string" ? v : v?.path)).filter(Boolean));
  }

  /** Every shelf's full ranked candidate list, before thresholds and dedupe. */
  function shelfCandidates(movies, now, opts) {
    const dayKey = localDayKey(now);
    const fresh = movies.filter((m) => !isStarted(m));
    const out = {};

    out.tonight = {
      items: fresh
        .filter((m) => { const r = runtimeMinutes(m); return r >= opts.tonightMinMin && r <= opts.tonightMaxMin; })
        .sort(byRatingThenAdded),
    };

    out.spotlight = { items: [], options: spotlightOptions(movies, fresh, now, opts) };

    const recentSince = now - opts.recentDays * DAY_MS;
    out.recent = {
      items: movies
        .filter((m) => !isWatched(m) && timeMs(m.modTime) >= recentSince && timeMs(m.modTime) <= now + DAY_MS)
        .sort((a, b) => timeMs(b.modTime) - timeMs(a.modTime) || (a.path < b.path ? -1 : 1)),
    };

    out.rated = {
      items: fresh
        .filter((m) => Number(m.facets?.imdbRating) >= opts.ratedMin)
        .sort(byRatingThenAdded),
    };

    // Not tied to the favorite flag: favorites already have their own shelf above these.
    const rewatchBefore = now - opts.rewatchAfterDays * DAY_MS;
    out.rewatch = {
      items: movies
        .filter((m) => isWatched(m) && timeMs(m.progress?.lastPlayedAt) < rewatchBefore
          && (Number(m.progress?.playCount) >= 2 || Number(m.facets?.imdbRating) >= opts.rewatchMinRating))
        .sort((a, b) => timeMs(a.progress?.lastPlayedAt) - timeMs(b.progress?.lastPlayedAt) || (a.path < b.path ? -1 : 1)),
    };

    const forgottenBefore = now - opts.forgottenAfterDays * DAY_MS;
    out.forgotten = {
      items: fresh
        .filter((m) => { const t = timeMs(m.modTime); return t > 0 && t < forgottenBefore; })
        .sort((a, b) => timeMs(a.modTime) - timeMs(b.modTime) || (a.path < b.path ? -1 : 1)),
    };

    out.random = { items: dailyOrder(fresh, dayKey), limit: opts.randomItems };

    // Seeds: the most recently finished movies with metadata to compare; the first one that
    // yields a full shelf wins, so a finished title with no relatives doesn't hide the shelf.
    const becauseSince = now - opts.becauseWithinDays * DAY_MS;
    const seeds = movies
      .filter((m) => isWatched(m) && timeMs(m.progress?.lastPlayedAt) >= becauseSince
        && ((m.facets?.genres?.length || 0) + (m.facets?.directors?.length || 0)) > 0)
      .sort((a, b) => timeMs(b.progress?.lastPlayedAt) - timeMs(a.progress?.lastPlayedAt))
      .slice(0, 3);
    out.because = { items: [], seeds: seeds.map((seed) => ({
      seed,
      items: rankSuggestions(movies, seed, { limit: Infinity, fill: false }),
    })) };

    return out;
  }

  /** Normalizes saved shelf preferences: every known id exactly once, unknown ids dropped. */
  function normalizeShelfSettings(raw) {
    const order = [];
    for (const saved of Array.isArray(raw?.order) ? raw.order : []) {
      const id = RENAMED[saved] || saved;
      if (SHELF_IDS.includes(id) && !order.includes(id)) order.push(id);
    }
    // Shelves missing from a saved order (e.g. added in a later version) follow it in default order.
    for (const id of SHELF_IDS) if (!order.includes(id)) order.push(id);
    const hidden = (Array.isArray(raw?.hidden) ? raw.hidden : []).map((id) => RENAMED[id] || id).filter((id, i, all) => SHELF_IDS.includes(id) && all.indexOf(id) === i);
    return { order, hidden };
  }

  /** A shelf is redundant when most of its candidates were already shown above it. */
  function takeShelf(ranked, seen, limit, opts) {
    if (!ranked.length) return null;
    const repeats = ranked.filter((m) => seen.has(m.path)).length;
    if (repeats / ranked.length > opts.maxOverlap) return null;
    const items = [];
    for (const m of ranked) {
      if (items.length >= limit) break;
      if (!seen.has(m.path)) items.push(m);
    }
    return items.length >= opts.minItems ? items : null;
  }

  /**
   * The Home shelves to show, in the user's order: [{ id, title, items }].
   * options: now (ms, required for determinism), settings ({ order, hidden }), exclude (paths already
   * shown above, e.g. Continue Watching), plus any DEFAULTS override. Each title appears in at most one
   * generated shelf, and a shelf is dropped when it has under minItems left or mostly repeats earlier ones.
   */
  function buildHomeShelves(items, options = {}) {
    const opts = { ...DEFAULTS, ...options };
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    const settings = normalizeShelfSettings(opts.settings);
    const hidden = new Set(settings.hidden);
    const wanted = settings.order.filter((id) => !hidden.has(id));
    if (!wanted.length) return [];
    const movies = (items || []).filter(isShelfMovie);
    const candidates = shelfCandidates(movies, now, opts);
    const seen = toPathSet(opts.exclude);
    const shelves = [];
    for (const id of wanted) {
      const def = SHELVES.find((s) => s.id === id);
      const entry = candidates[id];
      if (id === "because") {
        for (const { seed, items: ranked } of entry.seeds) {
          const picked = takeShelf(ranked, seen, opts.maxItems, opts);
          if (!picked) continue;
          for (const m of picked) seen.add(m.path);
          shelves.push({ id, title: `Because you watched ${titleOf(seed)}`, seedPath: seed.path, items: picked });
          break;
        }
        continue;
      }
      if (id === "spotlight") {
        for (const option of entry.options) {
          const picked = takeShelf(option.items, seen, opts.maxItems, opts);
          if (!picked) continue;
          for (const m of picked) seen.add(m.path);
          shelves.push({ id, title: option.title, spotlight: option.key, items: picked });
          break;
        }
        continue;
      }
      const picked = takeShelf(entry.items, seen, entry.limit ?? opts.maxItems, opts);
      if (!picked) continue;
      for (const m of picked) seen.add(m.path);
      shelves.push({ id, title: def.title, items: picked });
    }
    return shelves;
  }

  /**
   * A cheap number that changes whenever anything a shelf reads changes. Library items are mutated in
   * place (progress, favorites), so object identity can't be the cache key. Progress is reduced to what
   * the shelves use (started, watched, play count, when), so position saves during playback don't
   * force a rebuild.
   */
  function libraryFingerprint(items) {
    let h = 0x811c9dc5;
    for (const m of items || []) {
      const p = m?.progress;
      const meta = m?.meta;
      const f = m?.facets;
      h = hashString([
        m?.path, m?.kind || "", m?.isVideo === false ? 0 : 1, m?.archived ? 1 : 0, m?.missingOnDisk ? 1 : 0,
        m?.favorite ? 1 : 0, m?.modTime || "", titleOf(m), releaseYear(m),
        p ? `${isStarted(m) ? 1 : 0}:${isWatched(m) ? 1 : 0}:${Number(p.playCount) >= 2 ? 2 : 0}:${isWatched(m) ? p.lastPlayedAt || "" : ""}` : "",
        meta ? `${meta.resolution || ""}:${meta.hdr || ""}:${Math.round(Number(meta.duration) || 0)}:${meta.error ? 1 : 0}` : "",
        f ? `${f.runtimeMin || 0}:${f.imdbRating || 0}:${(f.genres || []).join(",")}:${(f.directors || []).join(",")}` : "",
      ].join("\u0001"), h);
    }
    return `${(items || []).length}:${h}`;
  }

  /**
   * Memoized buildHomeShelves. Recomputes only when the library fingerprint, the local hour (Spotlight), the
   * settings, or the excluded paths change. Cached results hold paths and are re-resolved to the
   * current item objects, so a reloaded library never hands back stale objects.
   */
  function createShelfMemo() {
    let lastKey = null;
    let lastShelves = null;
    let computeCount = 0;
    function compute(items, options = {}) {
      const now = Number.isFinite(options.now) ? options.now : Date.now();
      const excludeKey = Array.from(toPathSet(options.exclude)).sort().join("\u0001");
      const key = [libraryFingerprint(items), localHourKey(now), JSON.stringify(normalizeShelfSettings(options.settings)), excludeKey].join("\u0002");
      if (key !== lastKey) {
        computeCount++;
        lastKey = key;
        lastShelves = buildHomeShelves(items, { ...options, now }).map((s) => ({ ...s, paths: s.items.map((m) => m.path), items: undefined }));
      }
      const byPath = new Map();
      for (const m of items || []) if (m?.path) byPath.set(m.path, m);
      return lastShelves.map(({ paths, ...shelf }) => ({ ...shelf, items: paths.map((p) => byPath.get(p)).filter(Boolean) }));
    }
    compute.stats = () => ({ computeCount });
    return compute;
  }

  return {
    SHELVES, SHELF_IDS, DEFAULTS,
    isShelfMovie, isWatched, isStarted, runtimeMinutes, premiumRank,
    localDayKey, localHourKey, hashString, dailyOrder, similarity, rankSuggestions,
    normalizeShelfSettings, buildHomeShelves, libraryFingerprint, createShelfMemo,
  };
});
