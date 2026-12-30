/**
 * Settings -> Tracks: the local track AI service, the library scan, and the review of tracks it could
 * not name. Titles, languages and subtitle lines come from files, so they are only ever set as text.
 */
(() => {
"use strict";

const DECISIONS = [["original", "Original"], ["en", "English"], ["sv", "Swedish"], ["da", "Danish"], ["delete", "Delete"]];
const IDLE_HINT = "Checks every cloud movie. Nothing changes until you choose to trim.";
const TITLE_IDLE_HINT = "Uses the local LLM and TMDB to rescue raw filenames and editions. Nothing changes until you confirm.";

const count = (number, one, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;
const percent = (prob) => `${Math.round(prob * 100)}%`;

function formatSaving(bytes) {
  if (!(bytes > 0)) return "";
  return bytes >= 1e9 ? `about ${(bytes / 1e9).toFixed(1)} GB` : `about ${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** What is known about a track, next to its name. */
function describeEntry(entry) {
  if (entry.reason === "original") return `${entry.language}. Is this the original language?`;
  if (entry.guesses.length) return entry.guesses.map(({ name, prob }) => `${name} ${percent(prob)}`).join(" · ");
  return entry.type === "audio" && !(entry.speechSeconds > 0) ? "No speech heard in the clips" : "No good guess";
}

function describeScan(scan) {
  if (scan.running) return `${scan.done} of ${scan.total}${scan.current ? ` · ${scan.current}` : " · Waiting until nothing is playing"}`;
  if (!scan.summary) return IDLE_HINT;
  return scan.summary.cancelled ? `Stopped after ${count(scan.summary.checked, "movie")}.` : `Checked ${count(scan.summary.checked, "movie")}.`;
}

function describeTitleScan(scan) {
  if (scan.running) return `${scan.done} of ${scan.total}${scan.current ? ` · ${scan.current}` : ""}`;
  if (!scan.summary) return TITLE_IDLE_HINT;
  return scan.summary.cancelled ? `Stopped after ${count(scan.summary.checked, "file")}.` : `Checked ${count(scan.summary.checked, "file")}.`;
}

function formatSuggestionLabel(cand, extra) {
  const ep = cand.kind === "tv" && extra?.season && extra?.episode
    ? ` · S${String(extra.season).padStart(2, "0")}E${String(extra.episode).padStart(2, "0")}` : "";
  const year = cand.year ? ` (${cand.year})` : "";
  const edition = extra?.edition ? ` · ${extra.edition}` : "";
  return `${cand.title}${year}${ep}${edition}`;
}

function init({ $, lumex, showToast }) {
  const pane = $("settingsPaneTracks");
  if (!pane || typeof lumex?.getTrackReview !== "function") return null;
  const dialog = $("settingsDialog");
  const reviewList = $("trackReviewList");
  const cards = new Map();
  let readyKey = "";
  let summaryKey = "";
  let titleSummaryKey = "";
  let running = false;
  let titleRunning = false;
  let timer;
  let turn = 0;

  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const button = (className, text, run) => {
    const node = make("button", className, text);
    node.type = "button";
    node.addEventListener("click", () => void run(node));
    return node;
  };
  /** Trimming replaces the movie, so the first press only asks. */
  const confirmFirst = (node, name, run) => {
    const text = node.textContent;
    const show = (asking) => {
      node.dataset.asking = asking ? "true" : "";
      node.textContent = asking ? "Confirm trim" : text;
      if (name) node.setAttribute("aria-label", `${node.textContent} ${name}`);
    };
    show(false);
    node.addEventListener("click", () => {
      const confirmed = node.dataset.asking === "true";
      show(!confirmed);
      if (confirmed) void run();
    });
    node.addEventListener("blur", () => show(false));
  };
  // Only on change, so live regions do not repeat themselves.
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  const setError = (text) => {
    $("mediaAiError").textContent = text || "";
    $("mediaAiError").hidden = !text;
  };

  /** Runs one request. Errors become a toast, and the list is refreshed either way. */
  async function send(request, done) {
    let result;
    try { result = await request(); } catch (error) { result = { ok: false, error: error?.message }; }
    if (!result?.ok) showToast(result?.error || "That did not work. Try again.", "err");
    else if (done) showToast(done(result), "ok");
    await refresh();
    return Boolean(result?.ok);
  }

  // ---------- service ----------

  async function refreshService() {
    const refreshBtn = $("mediaAiRefreshBtn");
    refreshBtn.disabled = true;
    try {
      const status = await lumex.getMediaAiStatus();
      $("mediaAiDot").classList.toggle("is-ok", status.online);
      $("mediaAiDot").classList.toggle("is-error", !status.online);
      setText($("mediaAiTitle"), status.online ? "Connected" : "Offline");
      setText($("mediaAiMeta"), status.online
        ? [
          status.device?.toUpperCase(),
          status.model,
          status.llmReady ? `LLM: ${status.llmModel || "ready"}` : "",
        ].filter(Boolean).join(" · ")
        : status.error || "The service did not answer.");
      const input = $("mediaAiUrlInput");
      if (document.activeElement !== input) input.value = status.source === "default" ? "" : status.url;
      const fixed = status.source === "environment";
      input.disabled = fixed;
      $("mediaAiSaveBtn").disabled = fixed;
      input.title = fixed ? "Set by LUMEX_MEDIA_AI_URL" : "";
    } catch {
      setText($("mediaAiTitle"), "Offline");
    } finally {
      refreshBtn.disabled = false;
    }
  }

  async function saveAddress() {
    setError("");
    try {
      const result = await lumex.setMediaAiUrl($("mediaAiUrlInput").value.trim());
      if (!result.ok) { setError(result.error); return; }
    } catch (error) {
      setError(error?.message || "Could not save the address.");
      return;
    }
    await refreshService();
  }

  // ---------- review ----------

  function makePlayer(movie, entry) {
    const audio = make("audio");
    audio.controls = true;
    audio.hidden = true;
    audio.setAttribute("aria-label", `${entry.label} clip`);
    const row = make("div", "track-buttons");
    let url = "";
    let latest = 0;
    const release = () => {
      latest++;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audio.hidden = true;
      if (url) URL.revokeObjectURL(url);
      url = "";
      for (const node of row.children) node.setAttribute("aria-pressed", "false");
    };
    entry.clips.forEach((label, index) => {
      const node = button("btn", label, async () => {
        releaseClips();
        const request = ++latest;
        const bytes = await lumex.getTrackSnippet(movie.id, entry.type, entry.ordinal, index).catch(() => null);
        if (request !== latest) return;
        if (!bytes) { showToast("This clip is no longer available.", "warn"); return; }
        url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
        audio.src = url;
        audio.hidden = false;
        node.setAttribute("aria-pressed", "true");
        audio.play().catch(() => {});
      });
      node.setAttribute("aria-pressed", "false");
      row.append(node);
    });
    return { nodes: [row, audio], release };
  }

  function makeLines(label, sampleLines) {
    const lines = make("ul", "track-lines");
    lines.tabIndex = 0;
    lines.setAttribute("aria-label", `Lines from ${label}`);
    lines.append(...sampleLines.map((line) => make("li", "", line)));
    return lines;
  }

  function makeCard(movie) {
    const root = make("div", "settings-card");
    const releases = [];
    const decisions = [];
    const head = make("div", "settings-card-row");
    const text = make("span", "settings-check-text");
    text.append(make("strong", "", movie.title));
    if (movie.originalLanguage) text.append(make("span", "folder-hint", `Original language: ${movie.originalLanguage}`));
    if (movie.otherTracks.length) text.append(make("span", "folder-hint", `Other tracks: ${movie.otherTracks.join(", ")}`));
    head.append(text);
    root.append(head);
    for (const entry of movie.entries) {
      const row = make("div", "settings-card-row track-entry");
      const title = make("div", "track-entry-head");
      title.append(make("strong", "", entry.label), make("span", "", describeEntry(entry)));
      row.append(title);
      if (entry.clips.length) {
        const player = makePlayer(movie, entry);
        row.append(...player.nodes);
        releases.push(player.release);
      }
      if (entry.sampleLines?.length) {
        row.append(makeLines(entry.label, entry.sampleLines));
      }
      const choices = make("div", "track-buttons");
      choices.setAttribute("role", "group");
      choices.setAttribute("aria-label", `What is ${entry.label}?`);
      for (const [value, label] of DECISIONS) {
        // Pressing the chosen answer again clears it.
        const node = button("btn", label, () => send(() => lumex.decideTrack(movie.id, entry.type, entry.ordinal,
          node.getAttribute("aria-pressed") === "true" ? null : value)));
        node.dataset.decision = value;
        choices.append(node);
        decisions.push({ node, value, type: entry.type, ordinal: entry.ordinal });
      }
      row.append(choices);
      root.append(row);
    }
    const foot = make("div", "settings-card-row");
    if (movie.convert.length) {
      foot.append(make("span", "folder-hint", `Becomes text files next to the movie: ${movie.convert.join("; ")}`));
    }
    const actions = make("div", "track-buttons");
    const apply = button("btn btn-primary", "Apply & Clean Movie", () => {
      release();
      return send(() => lumex.applyTrackReview(movie.id), () => `Cleaning ${movie.title}`);
    });
    const dismiss = button("btn btn-ghost", "Keep as it is", () => {
      release();
      return send(() => lumex.dismissTrackReview(movie.id), () => `${movie.title} stays as it is`);
    });
    dismiss.title = "Stop asking about this movie";
    actions.append(apply, dismiss);
    foot.append(actions);
    root.append(foot);
    function release() { for (const run of releases) run(); }
    return {
      root, release,
      update(next) {
        const decided = next.entries.every(({ decision }) => decision);
        for (const { node, value, type, ordinal } of decisions) {
          const entry = next.entries.find((track) => track.type === type && track.ordinal === ordinal);
          node.setAttribute("aria-pressed", String(entry?.decision === value));
          node.disabled = next.cleaning;
        }
        apply.disabled = next.cleaning || !decided;
        apply.title = decided ? "" : "Decide every track first";
        setText(apply, next.cleaning ? "Cleaning…" : "Apply & Clean Movie");
        dismiss.disabled = next.cleaning;
      },
    };
  }

  /** Subtitles saved from a movie that is already clean. An answer converts and uploads them at once. */
  function makeSubtitleCard(subtitle) {
    const root = make("div", "settings-card");
    const row = make("div", "settings-card-row track-entry");
    const head = make("div", "track-entry-head");
    head.append(make("strong", "", subtitle.title), make("span", "", describeEntry({ ...subtitle, type: "sub" })));
    const kind = make("span", "folder-hint", `${subtitle.label} · ${subtitle.badge}`);
    row.append(head, kind);
    if (subtitle.error) row.append(make("p", "track-warning", subtitle.error));
    if (subtitle.sampleLines?.length) row.append(makeLines(subtitle.label, subtitle.sampleLines));
    const choices = make("div", "track-buttons");
    choices.setAttribute("role", "group");
    choices.setAttribute("aria-label", `What is ${subtitle.label} of ${subtitle.title}?`);
    for (const [value, label] of DECISIONS) {
      const node = button("btn", label, async () => {
        for (const other of choices.children) other.disabled = true;
        const ok = await send(() => lumex.decideSubtitle(subtitle.id, value),
          () => value === "delete" ? "Subtitles deleted" : `Saving the subtitles of ${subtitle.title} as text`);
        if (!ok) for (const other of choices.children) other.disabled = false;
      });
      node.dataset.decision = value;
      choices.append(node);
    }
    row.append(choices);
    root.append(row);
    return { root, release() {}, update() {} };
  }

  /** A messy filename parsed by the local LLM and verified against TMDB. */
  function makeTitleCard(item) {
    const root = make("div", "settings-card");
    const row = make("div", "settings-card-row track-entry");
    const head = make("div", "track-entry-head");
    const s = item.suggestion;
    const confidence = s.confidence > 0 ? percent(s.confidence) : "";
    const meta = [s.verified ? "Verified" : "Needs check", confidence].filter(Boolean).join(" · ");
    head.append(make("strong", "", formatSuggestionLabel(s, s)), make("span", "", meta));
    const fileInfo = [
      `File: ${item.filename}`,
      item.runtimeMin ? `File ${item.runtimeMin} min` : "",
      s.tmdbRuntimeMin ? `TMDB ${s.tmdbRuntimeMin} min` : "",
    ].filter(Boolean).join(" · ");
    row.append(head, make("span", "folder-hint", fileInfo));
    if (s.runtimeMatch === "mismatch") {
      row.append(make("p", "track-warning", "File runtime differs from TMDB — double-check before confirming."));
    }
    if (s.reason) row.append(make("span", "folder-hint", s.reason));
    const actions = make("div", "track-buttons");
    actions.append(
      button("btn btn-primary", "Confirm", () =>
        send(() => lumex.applyTitleReview(item.id), () => `Updated ${s.title}`)),
      ...item.alternatives.slice(0, 3).map((alt) =>
        button("btn", formatSuggestionLabel(alt), () =>
          send(() => lumex.applyTitleReview(item.id, alt.tmdbId), () => `Updated ${alt.title}`))),
      button("btn btn-ghost", "Keep as it is", () =>
        send(() => lumex.dismissTitleReview(item.id), () => `${item.currentTitle} stays as it is`)),
    );
    row.append(actions);
    root.append(row);
    return { root, release() {}, update() {} };
  }

  /** Decisions and progress only update the card, so a playing clip keeps playing. */
  function renderReview(movies, subtitles, titles = []) {
    const seen = new Set();
    movies.forEach((movie, index) => {
      const key = JSON.stringify([movie.id, movie.title, movie.convert, movie.entries.map(({ type, ordinal, clips }) => [type, ordinal, clips])]);
      seen.add(key);
      let card = cards.get(key);
      if (!card) cards.set(key, card = makeCard(movie));
      card.update(movie);
      if (reviewList.children[index] !== card.root) reviewList.insertBefore(card.root, reviewList.children[index] ?? null);
    });
    subtitles.forEach((subtitle, position) => {
      const key = JSON.stringify(subtitle);
      seen.add(key);
      let card = cards.get(key);
      if (!card) cards.set(key, card = makeSubtitleCard(subtitle));
      const index = movies.length + position;
      if (reviewList.children[index] !== card.root) reviewList.insertBefore(card.root, reviewList.children[index] ?? null);
    });
    titles.forEach((item, position) => {
      const key = `title:${JSON.stringify(item)}`;
      seen.add(key);
      let card = cards.get(key);
      if (!card) cards.set(key, card = makeTitleCard(item));
      const index = movies.length + subtitles.length + position;
      if (reviewList.children[index] !== card.root) reviewList.insertBefore(card.root, reviewList.children[index] ?? null);
    });
    for (const [key, card] of cards) {
      if (seen.has(key)) continue;
      card.release();
      card.root.remove();
      cards.delete(key);
    }
    const total = movies.length + subtitles.length + titles.length;
    $("trackReviewGroup").hidden = !total;
    const badge = $("trackReviewBadge");
    badge.hidden = !total;
    setText(badge, total ? String(total) : "");
    badge.setAttribute("aria-label", `${count(total, "item")} to review`);
  }

  // ---------- scan ----------

  function renderSummary(summary) {
    const key = JSON.stringify(summary ?? null);
    if (key === summaryKey) return;
    summaryKey = key;
    $("trackSummaryRow").hidden = !summary;
    if (!summary) return;
    const line = (strong, rest) => {
      const node = make("div");
      node.append(make("strong", "", strong), rest ? ` ${rest}` : "");
      return node;
    };
    const list = (items) => items.join("; ");
    $("trackSummary").replaceChildren(
      line(`${summary.clean} already clean · ${summary.ready} ready to trim · ${summary.review} to review`),
      ...(summary.waiting ? [line(`${count(summary.waiting, "movie")} skipped:`, "unknown tracks, and Local Track AI is offline. Scan again when it is connected.")] : []),
      ...(summary.held.length ? [line(`${count(summary.held.length, "movie")} left alone:`,
        `their picture subtitles need Local Track AI to become text. Scan again when it is connected. ${list(summary.held.map(({ title, subtitles }) => `${title} (${subtitles.join(", ")})`))}`)] : []),
      ...(summary.failed.length ? [line(`${count(summary.failed.length, "movie")} could not be checked:`,
        list(summary.failed.map(({ title, error }) => `${title} (${error})`)))] : []),
    );
  }

  function renderReady(movies) {
    const key = JSON.stringify(movies);
    if (key === readyKey) return;
    readyKey = key;
    const waiting = movies.filter(({ cleaning }) => !cleaning);
    $("trackReadyRow").hidden = !movies.length;
    $("trackReadyList").hidden = !movies.length;
    $("trackReadyTitle").textContent = `${count(movies.length, "movie")} ready to trim`;
    const saving = formatSaving(movies.reduce((sum, { savedBytes }) => sum + savedBytes, 0));
    $("trackReadyHint").textContent = `${saving ? `Saves ${saving}. ` : ""}Each movie is rewritten without re-encoding, and replaces its original only after the new file is verified. Removed tracks can't be added back.`;
    $("trackCleanReadyBtn").disabled = !waiting.length;
    const scroll = $("trackReadyList").scrollTop;
    $("trackReadyList").replaceChildren(...movies.map((movie) => {
      const row = make("div", "track-ready-movie");
      const text = make("span", "settings-check-text");
      const estimate = formatSaving(movie.savedBytes);
      text.append(
        make("strong", "", movie.title),
        make("span", "folder-hint", `Keep: ${movie.keep.join(", ")}`),
        ...(movie.convert.length ? [make("span", "folder-hint", `Convert: ${movie.convert.join("; ")}`)] : []),
        ...(movie.labelsOnly ? [make("span", "folder-hint", "Only track names change")]
          : movie.drop.length ? [make("span", "folder-hint", `Remove: ${movie.drop.join(", ")}${estimate ? ` (${estimate})` : ""}`)] : []),
      );
      const trim = make("button", "btn", movie.cleaning ? "Cleaning…" : "Trim");
      trim.type = "button";
      confirmFirst(trim, movie.title, () => send(() => lumex.cleanReadyTracks(movie.path), () => `Cleaning ${movie.title}`));
      trim.disabled = movie.cleaning;
      row.append(text, trim);
      return row;
    }));
    $("trackReadyList").scrollTop = scroll;
  }

  function renderSubtitles({ running: current, waiting }) {
    $("trackSubtitleRow").hidden = !current && !waiting;
    setText($("trackSubtitleTitle"), current ? `Converting subtitles of ${current.title}` : `${count(waiting, "subtitle track")} to convert`);
    setText($("trackSubtitleHint"), current ? current.status
      : "Saved while cleaning. They become text files next to their movies when Local Track AI is connected.");
  }

  function renderTitleSummary(summary) {
    const row = $("titleSummaryRow");
    if (!row) return;
    const key = JSON.stringify(summary ?? null);
    if (key === titleSummaryKey) return;
    titleSummaryKey = key;
    row.hidden = !summary;
    if (!summary) return;
    const line = (strong, rest) => {
      const node = make("div");
      node.append(make("strong", "", strong), rest ? ` ${rest}` : "");
      return node;
    };
    $("titleSummary").replaceChildren(
      line(`${summary.clean} already matched · ${summary.review} to review`),
      ...(summary.waiting ? [line(`${count(summary.waiting, "file")} skipped:`, "local text LLM is offline or not configured on Local Track AI.")] : []),
      ...(summary.failed.length ? [line(`${count(summary.failed.length, "file")} could not be matched:`,
        summary.failed.map(({ title, error }) => `${title} (${error})`).join("; "))] : []),
    );
  }

  function renderTitles(titleState) {
    if (!titleState || !$("titleScanTitle")) return;
    const { scan, review } = titleState;
    titleRunning = scan.running;
    setText($("titleScanTitle"), titleRunning ? "Scanning messy titles" : "Fix messy titles");
    setText($("titleScanHint"), describeTitleScan(scan));
    setText($("titleScanBtn"), titleRunning ? "Stop" : scan.summary ? "Scan again" : "Scan titles");
    $("titleScanProgressRow").hidden = !titleRunning;
    $("titleScanProgress").max = Math.max(1, scan.total);
    $("titleScanProgress").value = scan.done;
    renderTitleSummary(titleRunning ? undefined : scan.summary);
    const verifiedCount = review.filter((item) => item.suggestion?.verified).length;
    $("titleApplyVerifiedRow").hidden = !verifiedCount;
    if (verifiedCount) setText($("titleApplyVerifiedTitle"), `${count(verifiedCount, "verified title match")} ready`);
  }

  function render({ scan, review, ready, subtitles }, titleState) {
    running = scan.running;
    setText($("trackScanTitle"), running ? "Scanning tracks" : "Scan library tracks");
    setText($("trackScanHint"), describeScan(scan));
    setText($("trackScanBtn"), running ? "Stop" : scan.summary ? "Scan again" : "Scan");
    $("trackScanProgressRow").hidden = !running;
    $("trackScanProgress").max = Math.max(1, scan.total);
    $("trackScanProgress").value = scan.done;
    renderSummary(running ? undefined : scan.summary);
    renderReview(review, subtitles.review, titleState?.review ?? []);
    renderSubtitles(subtitles);
    renderReady(ready);
    renderTitles(titleState);
  }

  const visible = () => Boolean(dialog?.open) && !pane.hidden;

  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    let state;
    let titleState;
    try {
      [state, titleState] = await Promise.all([
        lumex.getTrackReview(),
        typeof lumex.getTitleReview === "function" ? lumex.getTitleReview().catch(() => undefined) : Promise.resolve(undefined),
      ]);
    } catch { /* The next refresh tries again. */ }
    // A newer refresh has the newer answers.
    if (mine !== turn) return;
    if (state) render(state, titleState);
    if (visible()) timer = setTimeout(refresh, running || titleRunning ? 1000 : 3000);
  }

  $("trackScanBtn").addEventListener("click", () => void send(() => running ? lumex.cancelTrackScan() : lumex.scanTracks()));
  if ($("titleScanBtn") && typeof lumex.scanMessyTitles === "function") {
    $("titleScanBtn").addEventListener("click", () => void send(() => titleRunning ? lumex.cancelTitleScan() : lumex.scanMessyTitles()));
  }
  if ($("titleApplyVerifiedBtn") && typeof lumex.applyAllVerifiedTitles === "function") {
    $("titleApplyVerifiedBtn").addEventListener("click", () => void send(() => lumex.applyAllVerifiedTitles(),
      ({ applied }) => `Applied ${count(applied, "title fix")}`));
  }
  confirmFirst($("trackCleanReadyBtn"), "", () => send(() => lumex.cleanReadyTracks(),
    ({ queued }) => `${count(queued, "movie")} queued for trimming`));
  $("mediaAiRefreshBtn").addEventListener("click", () => void refreshService());
  $("mediaAiSaveBtn").addEventListener("click", () => void saveAddress());
  $("mediaAiUrlInput").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    // Enter would otherwise submit the whole Settings form.
    event.preventDefault();
    event.stopPropagation();
    void saveAddress();
  });
  const releaseClips = () => { for (const card of cards.values()) card.release(); };
  // Covers clicks, arrow keys and links to this page alike.
  let shown = false;
  const showing = new MutationObserver(() => {
    if (visible() === shown) return;
    shown = !shown;
    if (!shown) { clearTimeout(timer); releaseClips(); return; }
    setError("");
    void refresh();
    void refreshService();
  });
  showing.observe(pane, { attributes: true, attributeFilter: ["hidden"] });
  if (dialog) showing.observe(dialog, { attributes: true, attributeFilter: ["open"] });
  // For the badge, whichever page Settings opens on.
  $("settingsBtn")?.addEventListener("click", () => void refresh());
  return { refresh };
}

window.LumexTrackSettings = { init, describeEntry, describeScan, formatSaving };
})();
