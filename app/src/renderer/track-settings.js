/**
 * Settings -> Tracks: the local track AI service, the library scan, and the review of tracks it could
 * not name. Titles, languages and subtitle lines come from files, so they are only ever set as text.
 */
(() => {
"use strict";

const DECISIONS = [["original", "Original"], ["en", "English"], ["sv", "Swedish"], ["da", "Danish"], ["delete", "Delete"]];
const IDLE_HINT = "Checks every cloud movie. Nothing changes until you choose to trim.";
const TITLE_IDLE_HINT = "Standardizes messy filenames on Drive using TMDB and the local LLM, then clears manual overrides. Nothing changes until you confirm.";
const FRANCHISE_IDLE_HINT = "Finds movie collections from TMDB (and shared universes via the local LLM when online) and suggests folders. Nothing changes until you confirm.";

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

function describeFranchiseScan(scan) {
  if (scan.running) return `${scan.done} of ${scan.total}${scan.current ? ` · ${scan.current}` : ""}`;
  if (!scan.summary) return FRANCHISE_IDLE_HINT;
  return scan.summary.cancelled ? `Stopped after ${count(scan.summary.checked, "movie")}.` : `Checked ${count(scan.summary.checked, "movie")}.`;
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
  const busyTitleIds = new Set();
  const selectedTitlePaths = new Set();
  const TITLE_PREVIEW_LIMIT = 5;
  let pickerFiles = [];
  let pickerOpen = false;
  let titleExpanded = false;
  let lastRenderState = null;
  let lastTitleState = null;
  let readyKey = "";
  let summaryKey = "";
  let titleSummaryKey = "";
  let franchiseSummaryKey = "";
  let franchiseListKey = "";
  let running = false;
  let titleRunning = false;
  let titleApplying = false;
  let franchiseRunning = false;
  let franchiseApplying = false;
  const busyFranchiseIds = new Set();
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
    const row = make("div", "settings-card-row title-review-card");
    const s = item.suggestion;

    if (typeof s.posterUrl === "string" && /^https?:\/\//i.test(s.posterUrl)) {
      const poster = make("img", "title-review-poster");
      poster.src = s.posterUrl;
      poster.alt = "";
      poster.loading = "lazy";
      poster.decoding = "async";
      poster.addEventListener("error", () => { poster.hidden = true; });
      row.append(poster);
    }

    const body = make("div", "title-review-body");
    const head = make("div", "track-entry-head");
    const confidence = s.confidence > 0 ? percent(s.confidence) : "";
    const meta = [s.verified ? "Verified" : "Needs check", confidence].filter(Boolean).join(" · ");
    head.append(make("strong", "", formatSuggestionLabel(s, s)), make("span", "", meta));
    body.append(head);

    // Clear old -> new filename diff.
    const diff = make("div", "title-rename-diff");
    const oldRow = make("div", "title-rename-row is-old");
    oldRow.append(make("span", "title-rename-tag", "Old"), make("span", "title-rename-name", item.filename));
    diff.append(oldRow);
    if (s.proposedFilename) {
      const newRow = make("div", "title-rename-row is-new");
      newRow.append(make("span", "title-rename-tag", "New"), make("span", "title-rename-name", s.proposedFilename));
      diff.append(newRow);
    }
    body.append(diff);

    const runtimeInfo = [
      item.runtimeMin ? `File ${item.runtimeMin} min` : "",
      s.tmdbRuntimeMin ? `TMDB ${s.tmdbRuntimeMin} min` : "",
    ].filter(Boolean).join(" · ");
    if (runtimeInfo) body.append(make("span", "folder-hint", runtimeInfo));
    if (s.runtimeMatch === "mismatch") {
      body.append(make("p", "track-warning", "File runtime differs from TMDB — double-check before renaming."));
    }
    if (s.reason) body.append(make("span", "folder-hint", s.reason));

    const actions = make("div", "track-buttons");
    const setCardBusy = (busy, activeBtn) => {
      for (const node of actions.children) {
        node.disabled = busy || titleApplying;
      }
      if (activeBtn) {
        if (busy) {
          activeBtn.dataset.origText = activeBtn.textContent;
          activeBtn.textContent = "Renaming…";
        } else if (activeBtn.dataset.origText) {
          activeBtn.textContent = activeBtn.dataset.origText;
        }
      }
    };
    const runRename = async (btn, tmdbId, label) => {
      if (busyTitleIds.has(item.id) || titleApplying) return;
      busyTitleIds.add(item.id);
      setCardBusy(true, btn);
      try {
        await send(() => lumex.applyTitleReview(item.id, tmdbId), () => `Renamed to ${label}`);
      } finally {
        busyTitleIds.delete(item.id);
        if (root.isConnected) setCardBusy(false, btn);
      }
    };

    const primaryBtn = button("btn btn-primary", "Rename", (btn) => runRename(btn, undefined, s.proposedFilename || s.title));
    actions.append(
      primaryBtn,
      ...item.alternatives.slice(0, 3).map((alt) =>
        button("btn", formatSuggestionLabel(alt), (btn) => runRename(btn, alt.tmdbId, alt.proposedFilename || alt.title))),
      button("btn btn-ghost", "Keep as it is", () =>
        send(() => lumex.dismissTitleReview(item.id), () => `${item.currentTitle} stays as it is`)),
    );
    if (busyTitleIds.has(item.id) || titleApplying) setCardBusy(true, busyTitleIds.has(item.id) ? primaryBtn : null);
    body.append(actions);
    row.append(body);
    root.append(row);
    return {
      root,
      release() {},
      update() {
        const busy = busyTitleIds.has(item.id) || titleApplying;
        for (const node of actions.children) node.disabled = busy;
      },
    };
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

    if (titles.length <= TITLE_PREVIEW_LIMIT) titleExpanded = false;
    const visibleTitles = titleExpanded ? titles : titles.slice(0, TITLE_PREVIEW_LIMIT);
    visibleTitles.forEach((item, position) => {
      const key = `title:${JSON.stringify(item)}`;
      seen.add(key);
      let card = cards.get(key);
      if (!card) cards.set(key, card = makeTitleCard(item));
      else card.update(item);
      const index = movies.length + subtitles.length + position;
      if (reviewList.children[index] !== card.root) reviewList.insertBefore(card.root, reviewList.children[index] ?? null);
    });

    if (titles.length > TITLE_PREVIEW_LIMIT) {
      const expandKey = "title:expand";
      seen.add(expandKey);
      let expandCard = cards.get(expandKey);
      if (!expandCard) {
        const root = make("div", "title-expand-row");
        const btn = button("btn btn-ghost", "", () => {
          titleExpanded = !titleExpanded;
          if (lastRenderState) render(lastRenderState, lastTitleState);
        });
        root.append(btn);
        expandCard = {
          root,
          release() {},
          update(countAll) {
            setText(btn, titleExpanded
              ? "Show fewer"
              : `Show all ${countAll} (${countAll - TITLE_PREVIEW_LIMIT} more)`);
          },
        };
        cards.set(expandKey, expandCard);
      }
      expandCard.update(titles.length);
      const index = movies.length + subtitles.length + visibleTitles.length;
      if (reviewList.children[index] !== expandCard.root) reviewList.insertBefore(expandCard.root, reviewList.children[index] ?? null);
    }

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
    const { scan, apply, review } = titleState;
    titleRunning = scan.running;
    titleApplying = Boolean(apply?.running);
    setText($("titleScanTitle"), titleRunning ? "Scanning messy titles" : "Fix messy titles");
    setText($("titleScanHint"), describeTitleScan(scan));
    setText($("titleScanBtn"), titleRunning ? "Stop" : scan.summary ? "Scan again" : "Scan titles");
    if ($("titleSelectBtn")) $("titleSelectBtn").disabled = titleRunning || titleApplying;
    $("titleScanProgressRow").hidden = !titleRunning;
    $("titleScanProgress").max = Math.max(1, scan.total);
    $("titleScanProgress").value = scan.done;
    renderTitleSummary(titleRunning ? undefined : scan.summary);

    const verifiedCount = review.filter((item) => item.suggestion?.verified).length;
    const showApplyRow = verifiedCount > 0 || titleApplying;
    $("titleApplyVerifiedRow").hidden = !showApplyRow;
    const applyBtn = $("titleApplyVerifiedBtn");
    const applyHint = $("titleApplyVerifiedHint");
    const applyProgressRow = $("titleApplyProgressRow");
    if (titleApplying && apply) {
      setText($("titleApplyVerifiedTitle"), `Renaming ${apply.done} of ${apply.total} verified files`);
      if (applyHint) setText(applyHint, apply.current || "Updating filenames on Drive…");
      if (applyBtn) {
        applyBtn.disabled = true;
        setText(applyBtn, "Renaming…");
      }
      if (applyProgressRow) {
        applyProgressRow.hidden = false;
        $("titleApplyProgress").max = Math.max(1, apply.total);
        $("titleApplyProgress").value = apply.done;
      }
    } else {
      if (verifiedCount) setText($("titleApplyVerifiedTitle"), `${count(verifiedCount, "verified title match")} ready`);
      if (applyHint) setText(applyHint, "Verified against TMDB and runtime. Renames files on Drive and clears redundant overrides.");
      if (applyBtn) {
        applyBtn.disabled = false;
        setText(applyBtn, "Rename verified");
      }
      if (applyProgressRow) applyProgressRow.hidden = true;
    }
  }

  function updatePickerSelectionUi() {
    const scanSelBtn = $("titleScanSelectedBtn");
    if (!scanSelBtn) return;
    const n = selectedTitlePaths.size;
    scanSelBtn.disabled = n === 0 || titleRunning || titleApplying;
    setText(scanSelBtn, n ? `Scan selected (${n})` : "Scan selected");
  }

  function renderTitlePickerList() {
    const list = $("titlePickerList");
    if (!list) return;
    const query = ($("titlePickerSearch")?.value || "").trim().toLowerCase();
    const filtered = query
      ? pickerFiles.filter((f) => f.title.toLowerCase().includes(query) || f.name.toLowerCase().includes(query))
      : pickerFiles;
    if (!filtered.length) {
      list.replaceChildren(make("div", "title-picker-empty", pickerFiles.length ? "No matching movies." : "No movies found in library."));
      updatePickerSelectionUi();
      return;
    }
    list.replaceChildren(...filtered.map((file) => {
      const label = make("label", "title-picker-item");
      const box = make("input");
      box.type = "checkbox";
      box.checked = selectedTitlePaths.has(file.path);
      box.addEventListener("change", () => {
        if (box.checked) selectedTitlePaths.add(file.path);
        else selectedTitlePaths.delete(file.path);
        updatePickerSelectionUi();
      });
      const text = make("span", "title-picker-item-text");
      text.append(make("span", "title-picker-item-name", file.title || file.name));
      if (file.title && file.title !== file.name) {
        text.append(make("span", "title-picker-item-file", file.name));
      }
      label.append(box, text);
      return label;
    }));
    updatePickerSelectionUi();
  }

  async function toggleTitlePicker() {
    const row = $("titlePickerRow");
    if (!row) return;
    pickerOpen = !pickerOpen;
    row.hidden = !pickerOpen;
    setText($("titleSelectBtn"), pickerOpen ? "Hide list" : "Select movies");
    if (!pickerOpen) return;
    if (typeof lumex.getLibrary === "function") {
      try {
        const res = await lumex.getLibrary();
        const rawFiles = Array.isArray(res?.files) ? res.files : [];
        pickerFiles = rawFiles
          .filter((f) => typeof f?.path === "string" && typeof f?.name === "string")
          .map((f) => ({ path: f.path, name: f.name, title: f.title || f.name }))
          .sort((a, b) => a.title.localeCompare(b.title));
      } catch {
        pickerFiles = [];
      }
    }
    renderTitlePickerList();
    $("titlePickerSearch")?.focus();
  }

  function renderFranchises(franchiseState) {
    const scanBtn = $("franchiseScanBtn");
    if (!scanBtn || !franchiseState) return;
    const { scan, review = [] } = franchiseState;
    franchiseRunning = Boolean(scan?.running);
    setText($("franchiseScanTitle"), franchiseRunning ? "Scanning franchises" : "Detect franchises");
    setText($("franchiseScanHint"), describeFranchiseScan(scan));
    setText(scanBtn, franchiseRunning ? "Stop" : scan.summary ? "Scan again" : "Scan franchises");
    if ($("franchiseScanProgressRow")) $("franchiseScanProgressRow").hidden = !franchiseRunning;
    if ($("franchiseScanProgress")) {
      $("franchiseScanProgress").max = Math.max(1, scan.total);
      $("franchiseScanProgress").value = scan.done;
    }

    const summary = franchiseRunning ? undefined : scan.summary;
    const sKey = JSON.stringify(summary ?? null);
    if (sKey !== franchiseSummaryKey) {
      franchiseSummaryKey = sKey;
      const row = $("franchiseSummaryRow");
      const box = $("franchiseSummary");
      if (row) row.hidden = !summary;
      if (box && summary) {
        const line = (strong, rest) => {
          const node = make("div");
          node.append(make("strong", "", strong), rest ? ` ${rest}` : "");
          return node;
        };
        const parts = [`${count(summary.found, "franchise")} found`];
        if (summary.llmUsed) parts.push(`${summary.tmdbGroups} TMDB · ${summary.llmGroups} via Qwen`);
        if (summary.failed) parts.push(`${summary.failed} failed`);
        box.replaceChildren(
          line(parts.join(" · ")),
          ...(summary.llmNote ? [line(summary.llmNote)] : []),
        );
      }
    }

    const applyAllRow = $("franchiseApplyAllRow");
    if (applyAllRow) {
      applyAllRow.hidden = !review.length;
      setText($("franchiseApplyAllTitle"), `${count(review.length, "franchise")} ready to group`);
      if ($("franchiseApplyAllBtn")) $("franchiseApplyAllBtn").disabled = franchiseApplying || franchiseRunning;
    }

    const listEl = $("franchiseReviewList");
    if (!listEl) return;
    const lKey = JSON.stringify([review, [...busyFranchiseIds], franchiseApplying]);
    if (lKey === franchiseListKey) return;
    franchiseListKey = lKey;
    listEl.hidden = !review.length;
    if (!review.length) {
      listEl.replaceChildren();
      return;
    }
    listEl.replaceChildren(...review.map((item) => {
      const row = make("div", "track-ready-movie");
      const text = make("span", "settings-check-text");
      const badge = item.totalInCollection
        ? `${item.members.length} of ${item.totalInCollection} in library`
        : count(item.members.length, "movie");
      const sourceLabel = item.source === "llm" ? "Qwen" : "TMDB";
      const orderLabel = item.order === "chronological" ? " · Chronological order" : "";
      const memberTitles = item.members.map((m) => m.year ? `${m.title} (${m.year})` : m.title).join(", ");
      text.append(
        make("strong", "", item.name),
        make("span", "folder-hint", `${badge} · ${sourceLabel}${orderLabel}`),
        make("span", "folder-hint", memberTitles),
        ...(item.reason ? [make("span", "folder-hint", item.reason)] : []),
      );
      const actions = make("div", "track-buttons");
      const busy = busyFranchiseIds.has(item.id) || franchiseApplying;
      const createBtn = button("btn btn-primary", busyFranchiseIds.has(item.id) ? "Creating…" : "Create folder", async () => {
        if (busyFranchiseIds.has(item.id) || franchiseApplying) return;
        busyFranchiseIds.add(item.id);
        franchiseListKey = "";
        renderFranchises(franchiseState);
        try {
          await send(() => lumex.applyFranchise(item.id), () => `Created folder "${item.name}"`);
        } finally {
          busyFranchiseIds.delete(item.id);
          franchiseListKey = "";
        }
      });
      createBtn.disabled = busy;
      const dismissBtn = button("btn btn-ghost", "Dismiss", () =>
        send(() => lumex.dismissFranchise(item.id), () => `Dismissed ${item.name}`));
      dismissBtn.disabled = busy;
      actions.append(createBtn, dismissBtn);
      row.append(text, actions);
      return row;
    }));
  }

  function render({ scan, review, ready, subtitles }, titleState, franchiseState) {
    lastRenderState = { scan, review, ready, subtitles };
    lastTitleState = titleState;
    running = scan.running;
    setText($("trackScanTitle"), running ? "Scanning tracks" : "Scan library tracks");
    setText($("trackScanHint"), describeScan(scan));
    setText($("trackScanBtn"), running ? "Stop" : scan.summary ? "Scan again" : "Scan");
    $("trackScanProgressRow").hidden = !running;
    $("trackScanProgress").max = Math.max(1, scan.total);
    $("trackScanProgress").value = scan.done;
    renderSummary(running ? undefined : scan.summary);
    renderTitles(titleState);
    renderFranchises(franchiseState);
    renderReview(review, subtitles.review, titleState?.review ?? []);
    renderSubtitles(subtitles);
    renderReady(ready);
  }

  const visible = () => Boolean(dialog?.open) && !pane.hidden;

  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    let state;
    let titleState;
    let franchiseState;
    try {
      [state, titleState, franchiseState] = await Promise.all([
        lumex.getTrackReview(),
        typeof lumex.getTitleReview === "function" ? lumex.getTitleReview().catch(() => undefined) : Promise.resolve(undefined),
        typeof lumex.getFranchiseReview === "function" ? lumex.getFranchiseReview().catch(() => undefined) : Promise.resolve(undefined),
      ]);
    } catch { /* The next refresh tries again. */ }
    // A newer refresh has the newer answers.
    if (mine !== turn) return;
    if (state) render(state, titleState, franchiseState);
    if (visible()) timer = setTimeout(refresh, titleApplying || franchiseApplying ? 500 : running || titleRunning || franchiseRunning ? 1000 : 3000);
  }

  $("trackScanBtn").addEventListener("click", () => void send(() => running ? lumex.cancelTrackScan() : lumex.scanTracks()));
  if ($("titleScanBtn") && typeof lumex.scanMessyTitles === "function") {
    $("titleScanBtn").addEventListener("click", () => void send(() => titleRunning ? lumex.cancelTitleScan() : lumex.scanMessyTitles()));
  }
  if ($("titleSelectBtn")) {
    $("titleSelectBtn").addEventListener("click", () => void toggleTitlePicker());
  }
  if ($("titlePickerSearch")) {
    $("titlePickerSearch").addEventListener("input", () => renderTitlePickerList());
    $("titlePickerSearch").addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      event.stopPropagation();
    });
  }
  if ($("titlePickerClearBtn")) {
    $("titlePickerClearBtn").addEventListener("click", () => {
      selectedTitlePaths.clear();
      renderTitlePickerList();
    });
  }
  if ($("titleScanSelectedBtn") && typeof lumex.scanMessyTitles === "function") {
    $("titleScanSelectedBtn").addEventListener("click", () => {
      const paths = [...selectedTitlePaths];
      if (!paths.length) return;
      pickerOpen = false;
      if ($("titlePickerRow")) $("titlePickerRow").hidden = true;
      if ($("titleSelectBtn")) setText($("titleSelectBtn"), "Select movies");
      selectedTitlePaths.clear();
      void send(() => lumex.scanMessyTitles(paths));
    });
  }
  if ($("titleApplyVerifiedBtn") && typeof lumex.applyAllVerifiedTitles === "function") {
    $("titleApplyVerifiedBtn").addEventListener("click", async () => {
      const btn = $("titleApplyVerifiedBtn");
      if (btn.disabled || titleApplying) return;
      btn.disabled = true;
      setText(btn, "Renaming…");
      // Kick off faster polling immediately so live progress updates while the IPC runs.
      clearTimeout(timer);
      timer = setTimeout(refresh, 250);
      await send(
        () => lumex.applyAllVerifiedTitles(),
        ({ applied, failed }) => failed
          ? `Renamed ${count(applied, "file")} (${failed} failed)`
          : `Renamed ${count(applied, "file")}`,
      );
    });
  }
  if ($("franchiseScanBtn") && typeof lumex.scanFranchises === "function") {
    $("franchiseScanBtn").addEventListener("click", () =>
      void send(() => franchiseRunning ? lumex.cancelFranchiseScan() : lumex.scanFranchises()));
  }
  if ($("franchiseApplyAllBtn") && typeof lumex.applyAllFranchises === "function") {
    $("franchiseApplyAllBtn").addEventListener("click", async () => {
      const btn = $("franchiseApplyAllBtn");
      if (btn.disabled || franchiseApplying) return;
      franchiseApplying = true;
      btn.disabled = true;
      setText(btn, "Creating…");
      try {
        await send(
          () => lumex.applyAllFranchises(),
          ({ created, failed }) => failed
            ? `Created ${count(created, "folder")} (${failed} failed)`
            : `Created ${count(created, "folder")}`,
        );
      } finally {
        franchiseApplying = false;
        franchiseListKey = "";
        setText(btn, "Create all folders");
      }
    });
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
