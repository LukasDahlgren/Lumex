import type { TmdbRecommendationCandidate as Movie } from "./recommendations";
import { tmdbRecords } from "./tmdb-client";

type Raw = Record<string, unknown>;
type Role = "director" | "writer" | "cast";
export type RelatedRequest = { endpoint: string; params: Record<string, string>; roles: Set<Role> };

function ids(records: unknown): number[] {
  return tmdbRecords(records).map(r => r.id).filter((n): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n > 0);
}

const writing = new Set(["Writer", "Screenplay", "Story"]);
function keywords(movie: Raw) {
  return tmdbRecords((movie.keywords as Raw)?.keywords).filter(k => typeof k.name === "string");
}

// One filmography covers multiple roles when the director also wrote the movie.
export function relatedRequests(movie: Raw): RelatedRequest[] {
  const credits = movie.credits as Raw;
  const crew = tmdbRecords(credits?.crew);
  const people = new Map<number, RelatedRequest>();
  function add(id: number, role: Role) {
    if (!id) return;
    const request = people.get(id) ?? { endpoint: "person/" + id + "/movie_credits", params: {}, roles: new Set<Role>() };
    request.roles.add(role);
    people.set(id, request);
  }
  add(ids(crew.filter(c => c.job === "Director"))[0], "director");
  const scripts = crew.filter(c => c.job === "Writer" || c.job === "Screenplay");
  const writers = ids(scripts.length ? scripts : crew.filter(c => c.job === "Story"));
  for (const id of new Set(writers.slice(0, 2))) add(id, "writer");
  for (const id of ids(credits?.cast).slice(0, 2)) add(id, "cast");
  const requests = [...people.values()];
  const tags = ids(keywords(movie)).slice(0, 10);
  const genres = ids(movie.genres);
  if (tags.length) requests.push({
    endpoint: "discover/movie", roles: new Set(),
    params: { with_keywords: tags.join("|"), ...(genres.length ? { with_genres: genres.join("|") } : {}),
      "vote_count.gte": "100", sort_by: "vote_count.desc", include_adult: "false" },
  });
  return requests;
}

function loadModel() {
  const model: typeof import("./plot-vectors.json") = require("./plot-vectors.json");
  return { offsets: new Map(model.words.split(" ").map((word, i) => [word, i * 50])),
    bytes: Buffer.from(model.data, "base64") };
}
let model: ReturnType<typeof loadModel> | undefined;
const stop = new Set("the and that with for from his her their who are has have after but when into they she him out one two this its which will can about all only must new finds life own man young world".split(" "));

function embed(text: string) {
  const vector = new Float64Array(100);
  if (!text) return vector;
  const { offsets, bytes } = model ??= loadModel();
  for (const word of new Set(text.toLowerCase().match(/[a-z]{3,}/g))) {
    const start = offsets.get(word);
    if (start === undefined || stop.has(word)) continue;
    const weight = Math.min(1, Math.sqrt((1 + start / 50) / 3000));
    for (let i = 0; i < 50; i++) {
      const pair = bytes[start + i];
      vector[i * 2] += ((pair & 15) - 7) * weight;
      vector[i * 2 + 1] += ((pair >> 4) - 7) * weight;
    }
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map(n => n / norm);
}

export function enrichSimilar(seed: Raw, base: Movie[], sources: [RelatedRequest, Raw][],
  parse: (raw: Raw) => Movie | null): Movie[] {
  const pool = new Map(base.map(m => [m.id, m]));
  const originalIds = new Set(pool.keys());
  const signals = new Map<number, Set<Role | "keyword">>();
  function mark(raw: Raw, role: Role | "keyword") {
    const movie = parse(raw);
    if (!movie || movie.id === seed.id) return;
    const flags = signals.get(movie.id) ?? new Set();
    flags.add(role);
    signals.set(movie.id, flags);
    if (role !== "cast" && !pool.has(movie.id)) pool.set(movie.id, movie);
  }
  for (const [{ roles }, data] of sources) {
    if (!roles.size) for (const item of tmdbRecords(data.results)) mark(item, "keyword");
    for (const item of tmdbRecords(data.crew)) {
      if (roles.has("director") && item.job === "Director") mark(item, "director");
      if (roles.has("writer") && writing.has(String(item.job))) mark(item, "writer");
    }
    if (roles.has("cast")) for (const item of tmdbRecords(data.cast)) {
      if (typeof item.order === "number" && item.order < 8) mark(item, "cast");
    }
  }
  const genres = ids(seed.genres);
  const plot = embed([seed.overview, ...keywords(seed).map(k => k.name)].join(" ").trim());
  // Drama, action and adventure span many different kinds of stories.
  const genreWeight = (id: number) => [18, 28, 12].includes(id) ? 0.35 : [53, 35].includes(id) ? 0.65 : 1;
  const total = genres.reduce((sum, id) => sum + genreWeight(id), 0);
  const extras: Movie[] = [];
  for (const movie of pool.values()) {
    const flags = signals.get(movie.id);
    const shared = genres.filter(g => movie.genreIds.includes(g));
    const genre = shared.reduce((sum, id) => sum + genreWeight(id), 0) / (total || 1);
    const similarity = embed(movie.overview).reduce((s, v, i) => s + v * plot[i], 0);
    const theme = Math.max(0, (similarity - 0.22) / 0.78);
    const fit = Math.min(1, genre + 0.4 * theme);
    const creator = flags?.has("director") ? (flags.has("writer") ? 0.24 : 0.19) : flags?.has("writer") ? 0.17 : 0;
    movie.sameDirector = !!flags?.has("director");
    movie.affinity = 0.27 * theme + 0.18 * genre + creator * (0.12 + 0.88 * fit)
      + (flags?.has("keyword") ? 0.065 : 0) + (flags?.has("cast") ? 0.07 * fit : 0);
    if (!originalIds.has(movie.id) && movie.affinity >= 0.14 && movie.voteCount >= 100) extras.push(movie);
  }
  return extras.sort((a, b) => b.affinity! - a.affinity!).slice(0, 36);
}
