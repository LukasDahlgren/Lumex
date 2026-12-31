// Opt-in live evaluation after npm run build. Uses public film IDs and no user library or cache.
const config = require("../dist/main/config");
if (!config.getTmdbApiKey()) throw new Error("Set TMDB_API_KEY to run the live benchmark");
const cache = require("../dist/main/discover-cache");
cache.readCachedSimilar = () => null;
cache.restoreDiscoverList = async () => {};
cache.writeCachedSimilar = () => {};
const store = require("../dist/main/store");
store.getLibrarySnapshot = () => ({ files: [] });
store.getLocalLibraryItemsWithStatus = () => [];
const watchlist = require("../dist/main/watchlist-store");
watchlist.getWatchlistItems = () => [];
watchlist.getDiscoverFeedback = () => ({ dismissed: {}, seen: {} });
const { getSimilarMovies } = require("../dist/main/discover");

// One editorial reference per film. A miss can still be a good row.
const cases = [
  [680, "Pulp Fiction", "Reservoir Dogs"],
  [500, "Reservoir Dogs", "Pulp Fiction"],
  [107, "Snatch", "Lock, Stock and Two Smoking Barrels"],
  [769, "GoodFellas", "Casino"],
  [111, "Scarface", "Carlito's Way"],
  [807, "Se7en", "Zodiac"],
  [550, "Fight Club", "Se7en"],
  [27205, "Inception", "Interstellar"],
  [157336, "Interstellar", "Inception"],
  [77, "Memento", "The Prestige"],
  [329865, "Arrival", "Contact"],
  [78, "Blade Runner", "Blade Runner 2049"],
  [603, "The Matrix", "The Matrix Reloaded"],
  [155, "The Dark Knight", "The Dark Knight Rises"],
  [13, "Forrest Gump", "The Curious Case of Benjamin Button"],
  [278, "The Shawshank Redemption", "The Green Mile"],
  [238, "The Godfather", "The Godfather Part II"],
  [120, "The Fellowship of the Ring", "The Lord of the Rings: The Two Towers"],
  [862, "Toy Story", "Toy Story 2"],
  [129, "Spirited Away", "Howl's Moving Castle"],
  [12, "Finding Nemo", "Finding Dory"],
  [843, "In the Mood for Love", "Chungking Express"],
  [496243, "Parasite", "Memories of Murder"],
  [419430, "Get Out", "Us"],
  [694, "The Shining", "Doctor Sleep"],
  [348, "Alien", "Aliens"],
  [424, "Schindler's List", "The Pianist"],
  [597, "Titanic", "The Notebook"],
  [313369, "La La Land", "Whiplash"],
  [38, "Eternal Sunshine of the Spotless Mind", "Her"],
];
(async () => {
  let hits = 0;
  for (const [id, title, reference] of cases) {
    const results = (await getSimilarMovies(id)).slice(0, 6);
    const row = results.map(m => m.title);
    if (!row.length) throw new Error("No TMDB results for " + title);
    const hit = id === 680 ? results.some(m => m.tmdbId === 500) : row.includes(reference);
    if (hit) hits++;
    console.log(hit ? "+" : "-", title, "=>", row.join(" | "));
  }
  console.log(hits, "of", cases.length, "references in first six");
})();
