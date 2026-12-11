/**
 * Up Next: what to watch after the credits start. While the player plays the credits in its small
 * corner window, the library shows a panel of suggestions with one-click play.
 *
 * Ranking uses signals the library already has: same folder (collection), same director, shared
 * genres (from cached TMDB descriptions), Continue Watching, recently added. Watched, archived and
 * missing titles are left out.
 *
 * Series support plugs in through `registerNextEpisodeProvider`: a provider returns a card for the
 * next episode of the item that is playing (or null), and that card is shown first.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.LumexUpNext = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  "use strict";

  const DAY_MS = 24 * 60 * 60 * 1000;
  const RECENT_DAYS = 30;
  const WEIGHTS = { collection: 4.5, director: 4, resume: 3, genre: 1.5, genreCap: 3, recent: 2, favorite: 0.5 };

  const normalize = (value) => String(value || "").trim().toLowerCase();
  const list = (value) => (Array.isArray(value) ? value.map(normalize).filter(Boolean) : []);
  const titleOf = (movie) => movie?._parsed?.title || movie?.title || movie?.name || movie?.path || "";

  /** Where the viewer stopped, when it is worth resuming (mirrors app.js resumePosition). */
  function inProgress(progress) {
    if (!progress || progress.watched || !Number.isFinite(progress.positionSec) || progress.positionSec <= 5) return false;
    const duration = progress.durationSec;
    if (!Number.isFinite(duration) || duration <= 0) return true;
    return duration - progress.positionSec > Math.min(480, Math.max(5, duration * 0.06));
  }

  function foldersOf(path, folders) {
    const out = [];
    for (const [id, folder] of Object.entries(folders || {})) {
      if (Array.isArray(folder?.paths) && folder.paths.includes(path)) out.push({ id, name: folder.name || "" });
    }
    return out;
  }

  function eligible(movie, current) {
    if (!movie || !movie.path || movie.path === current?.path) return false;
    if (movie.isVideo === false || movie.archived || movie.missingOnDrive || movie.missingOnDisk) return false;
    if (movie.episode && typeof movie.episode === "object") return false;
    return !movie.progress?.watched;
  }

  /**
   * Ranks unwatched titles for the movie that is ending. Returns up to `limit` entries:
   * { kind: "movie", movie, score, reason }.
   */
  function rankUpNext(current, movies, { folders = {}, now = Date.now(), limit = 8 } = {}) {
    const currentFolders = new Set(foldersOf(current?.path, folders).map((folder) => folder.id));
    const currentDirectors = new Set(list(current?.directors?.length ? current.directors : current?.facets?.directors));
    const currentGenres = new Set(list(current?.genres?.length ? current.genres : current?.facets?.genres));
    const scored = [];
    for (const movie of movies || []) {
      if (!eligible(movie, current)) continue;
      const signals = [];
      const sharedFolder = foldersOf(movie.path, folders).find((folder) => currentFolders.has(folder.id));
      if (sharedFolder) signals.push([WEIGHTS.collection, sharedFolder.name ? `In ${sharedFolder.name}` : "Same collection"]);
      const movieDirectors = movie.directors?.length ? movie.directors : movie.facets?.directors;
      const movieGenres = movie.genres?.length ? movie.genres : movie.facets?.genres;
      if (list(movieDirectors).some((name) => currentDirectors.has(name))) signals.push([WEIGHTS.director, "Same director"]);
      const genres = (Array.isArray(movieGenres) ? movieGenres : []).filter((genre) => currentGenres.has(normalize(genre)));
      if (genres.length) signals.push([Math.min(WEIGHTS.genreCap, genres.length * WEIGHTS.genre), genres[0]]);
      if (inProgress(movie.progress)) signals.push([WEIGHTS.resume, "Continue watching"]);
      const added = Date.parse(movie.modTime || "");
      const ageDays = Number.isFinite(added) ? (now - added) / DAY_MS : Infinity;
      if (ageDays >= 0 && ageDays < RECENT_DAYS) signals.push([WEIGHTS.recent * (1 - ageDays / RECENT_DAYS), "Recently added"]);
      if (movie.favorite) signals.push([WEIGHTS.favorite, "Favorite"]);
      const score = signals.reduce((sum, [weight]) => sum + weight, 0);
      const strongest = signals.slice().sort((a, b) => b[0] - a[0])[0];
      scored.push({ kind: "movie", movie, score, reason: strongest ? strongest[1] : "Unwatched", added: Number.isFinite(added) ? added : 0 });
    }
    scored.sort((a, b) => b.score - a.score || b.added - a.added || titleOf(a.movie).localeCompare(titleOf(b.movie)));
    return scored.slice(0, Math.max(0, limit)).map(({ added, ...entry }) => entry);
  }

  // --- Next episode hook --------------------------------------------------------------------
  const nextEpisodeProviders = [];

  /**
   * Registers a provider for the "Next episode" card. It is called with the item that is playing
   * and the library ({ current, movies }), and returns (or resolves to) null or
   * { movie, title?, reason?, poster? }. The first card returned is shown before the suggestions,
   * and that item is left out of them. Returns a function that removes the provider.
   */
  function registerNextEpisodeProvider(provider) {
    if (typeof provider !== "function") throw new TypeError("A next-episode provider must be a function");
    nextEpisodeProviders.push(provider);
    return () => {
      const index = nextEpisodeProviders.indexOf(provider);
      if (index >= 0) nextEpisodeProviders.splice(index, 1);
    };
  }

  async function nextEpisodeCard(current, movies) {
    for (const provider of nextEpisodeProviders) {
      try {
        const card = await provider({ current, movies });
        if (card && card.movie && card.movie.path) return { kind: "episode", reason: "Next episode", ...card };
      } catch { /* A failing provider must not hide the suggestions. */ }
    }
    return null;
  }

  /** The cards to show: the next episode first (when a provider has one), then ranked suggestions. */
  async function buildUpNext(current, movies, options = {}) {
    const lead = await nextEpisodeCard(current, movies);
    const limit = options.limit ?? 8;
    const rest = rankUpNext(current, (movies || []).filter((movie) => movie.path !== lead?.movie.path),
      { ...options, limit: lead ? limit - 1 : limit });
    return lead ? [lead, ...rest] : rest;
  }

  // --- Panel --------------------------------------------------------------------------------
  /**
   * The panel in the library window. `deps`:
   * getMovies(), getFolders(), play(movie), control(id, action), posterUrl(movie), escapeHtml(text),
   * formatTime(seconds), icons { film }.
   */
  function createPanel(deps) {
    let dialog = null;
    let session = null;   // the ActivePlayback in its credits window
    let ended = false;
    let busy = false;
    let renderToken = 0;

    function ensureDialog() {
      if (dialog) return dialog;
      dialog = document.createElement("dialog");
      dialog.className = "folder-dialog up-next-dialog";
      dialog.id = "upNextDialog";
      dialog.setAttribute("aria-labelledby", "upNextHeading");
      dialog.innerHTML = `
        <div class="modal-head up-next-head">
          <div class="up-next-head-text">
            <h3 id="upNextHeading">Up next</h3>
            <p class="up-next-status" id="upNextStatus" role="status"></p>
          </div>
          <div class="up-next-head-actions">
            <button class="btn" type="button" id="upNextExpandBtn">Back to full screen</button>
            <button class="btn" type="button" id="upNextCloseBtn" title="Stop the credits and mark as watched">Close</button>
          </div>
        </div>
        <div class="modal-body up-next-body">
          <ul class="up-next-grid" id="upNextGrid" aria-label="Suggestions"></ul>
          <p class="folder-hint up-next-empty" id="upNextEmpty" hidden>Nothing unwatched to suggest. Add more movies to your library.</p>
        </div>`;
      document.body.appendChild(dialog);
      dialog.querySelector("#upNextExpandBtn").addEventListener("click", () => void expand());
      dialog.querySelector("#upNextCloseBtn").addEventListener("click", () => void dismiss());
      // Esc dismisses too: it stops the credits and marks the movie watched, like Close.
      dialog.addEventListener("cancel", (event) => { event.preventDefault(); void dismiss(); });
      dialog.querySelector("#upNextGrid").addEventListener("click", (event) => {
        const button = event.target.closest("[data-up-next-path]");
        if (button) void playSuggestion(button.dataset.upNextPath);
      });
      return dialog;
    }

    function statusText() {
      if (!session) return "";
      const title = session.title || "";
      if (ended) return `Finished ${title}`;
      const left = Number.isFinite(session.durationSec) ? Math.max(0, session.durationSec - session.positionSec) : NaN;
      return Number.isFinite(left) ? `${title} · credits, ${deps.formatTime(left)} left` : `${title} · credits`;
    }

    function updateStatus() {
      if (!dialog) return;
      const status = dialog.querySelector("#upNextStatus");
      const text = statusText();
      if (status.textContent !== text) status.textContent = text;
      dialog.querySelector("#upNextExpandBtn").disabled = busy || ended;
      dialog.querySelector("#upNextCloseBtn").disabled = busy;
    }

    function cardHtml(card) {
      const esc = deps.escapeHtml;
      const movie = card.movie;
      const title = card.title || titleOf(movie);
      const year = movie?._parsed?.year || "";
      const poster = card.poster || deps.posterUrl(movie);
      const art = poster ? `<img src="${esc(poster)}" alt="" referrerpolicy="no-referrer" loading="lazy" />` : deps.icons.film;
      return `<li>
        <button class="up-next-card${card.kind === "episode" ? " is-lead" : ""}" type="button" data-up-next-path="${esc(movie.path)}" aria-label="Play ${esc(title)}">
          <span class="up-next-poster" aria-hidden="true">${art}</span>
          <span class="up-next-text">
            <span class="up-next-title">${esc(title)}</span>
            <span class="up-next-meta">${year ? `<span>${esc(year)}</span>` : ""}<span class="up-next-reason">${esc(card.reason || "")}</span></span>
          </span>
        </button>
      </li>`;
    }

    async function renderCards() {
      const token = ++renderToken;
      const movies = deps.getMovies();
      const current = movies.find((movie) => movie.path === session?.path) || { path: session?.path };
      const cards = await buildUpNext(current, movies, { folders: deps.getFolders() });
      if (token !== renderToken || !dialog) return;
      dialog.querySelector("#upNextGrid").innerHTML = cards.map(cardHtml).join("");
      dialog.querySelector("#upNextEmpty").hidden = cards.length > 0;
    }

    function open(playback) {
      const sameSession = session?.id === playback.id && dialog?.open;
      session = { ...playback };
      ended = false;
      ensureDialog();
      updateStatus();
      if (sameSession) return;
      void renderCards();
      if (!dialog.open) dialog.showModal();
      dialog.querySelector(".up-next-card")?.focus({ preventScroll: true });
    }

    function close() {
      renderToken++;
      session = null;
      if (dialog?.open) dialog.close();
    }

    async function run(action) {
      if (!session || busy) return false;
      busy = true;
      updateStatus();
      try {
        if (ended) return true;
        const result = await deps.control(session.id, action);
        return Boolean(result?.ok);
      } catch {
        return false;
      } finally {
        busy = false;
        updateStatus();
      }
    }

    async function expand() {
      if (await run("expand")) close();
    }

    /** Stops the credits and marks the movie watched (main decides; see finishPlayback). */
    async function dismiss() {
      await run("finish");
      close();
    }

    async function playSuggestion(path) {
      const movie = deps.getMovies().find((entry) => entry.path === path);
      if (!movie) return;
      await run("finish");
      close();
      deps.play(movie);
    }

    /** Called with every playback poll: follows the session, and opens for a missed event. */
    function sync(activePlayback) {
      const compact = (activePlayback || []).find((item) => item.compact);
      if (compact && (!dialog?.open || session?.id !== compact.id)) { open(compact); return; }
      if (!session) return;
      const live = (activePlayback || []).find((item) => item.id === session.id);
      if (live) {
        session = { ...live };
        // Back to full screen from the player itself closes the panel.
        if (!live.compact) { close(); return; }
      } else {
        ended = true;
      }
      updateStatus();
    }

    function handleCreditsWindow(playback) {
      if (!playback || typeof playback.id !== "string") return;
      if (playback.compact) open(playback);
      else if (session?.id === playback.id) close();
    }

    return { open, close, sync, handleCreditsWindow, get isOpen() { return Boolean(dialog?.open); } };
  }

  return { rankUpNext, buildUpNext, registerNextEpisodeProvider, createPanel };
});
