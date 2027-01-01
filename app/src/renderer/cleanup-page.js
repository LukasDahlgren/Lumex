/**
 * The Cleanup page (Tracks, File names, Collections), its summary in Settings, and Settings -> Local AI.
 * app.js owns navigation and the sidebar item, which shows while `waiting()` is above zero. Titles,
 * languages and subtitle lines come from files, so they are only ever set as text.
 */
(() => {
"use strict";

const DECISIONS = [["original", "Original"], ["en", "English"], ["sv", "Swedish"], ["da", "Danish"], ["delete", "Delete"]];
const TABS = ["tracks", "names", "collections"];
const PREVIEW_LIMIT = 10;
const MAX_POSTERS = 5;
/** How often the sidebar count is checked while Cleanup is closed: adding a movie can leave a track to review. */
const BACKGROUND_MS = 60_000;

const count = (number, one, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;
const percent = (prob) => `${Math.round(prob * 100)}%`;
const joined = (parts) => parts.filter(Boolean).join(" · ");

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

const IDLE = {
  tracks: ["Library tracks", "Checks every cloud movie for audio and subtitles you don't use."],
  names: ["File names", "Finds messy file names and looks up the right title on TMDB."],
  collections: ["Collections", "Finds movies that belong together and suggests folders."],
};

/** Heading and detail for a tab's scan line. `result` sums up a finished scan. */
function describeScan(tab, scan, result = "") {
  if (scan.running) {
    const wait = tab === "tracks" ? " · Waiting until nothing is playing" : "";
    return ["Scanning", `${scan.done} of ${scan.total}${scan.current ? ` · ${scan.current}` : wait}`];
  }
  if (!scan.summary) return IDLE[tab];
  const checked = count(scan.summary.checked, tab === "names" ? "file" : "movie");
  return scan.summary.cancelled ? [`Stopped after ${checked}`, result] : [`${checked} checked`, result];
}

/** What still needs the user, per tab. A movie being cleaned already has its answer. */
function countWaiting(tracks, names, collections) {
  const open = (movies) => movies.filter(({ cleaning }) => !cleaning).length;
  return {
    tracks: tracks ? open(tracks.review) + tracks.subtitles.review.length + open(tracks.ready) : 0,
    names: names?.review.length ?? 0,
    collections: collections?.review.length ?? 0,
  };
}

function formatSuggestionLabel(candidate, extra) {
  const episode = candidate.kind === "tv" && extra?.season && extra?.episode
    ? ` · S${String(extra.season).padStart(2, "0")}E${String(extra.episode).padStart(2, "0")}` : "";
  return `${candidate.title}${candidate.year ? ` (${candidate.year})` : ""}${episode}${extra?.edition ? ` · ${extra.edition}` : ""}`;
}

function init({ $, lumex, showToast, openPage, openSettingsToTab, hasTmdbKey, onWaitingChange, onFolders }) {
  const page = $("cleanupPage");
  if (!page || typeof lumex?.getTrackReview !== "function") return null;
  const dialog = $("settingsDialog");
  const summaryPane = $("settingsPaneCleanup");
  const aiPane = $("settingsPaneLocalAi");

  let state = { tracks: null, names: null, collections: null };
  let waiting = countWaiting();
  let activeTab = "tracks";
  let ai = null;
  let timer;
  let turn = 0;

  const labEnabled = (key) => (window.LumexLabs ? window.LumexLabs.isEnabled(key) : true);
  const tabLab = (tab) => (tab === "tracks" ? "trackTools" : "localAi");
  const tabEnabled = (tab) => labEnabled(tabLab(tab));
  const enabledTabs = () => TABS.filter(tabEnabled);

  // ---------- helpers ----------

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
  const textBlock = (title, ...lines) => {
    const node = make("div", "cleanup-text");
    node.append(make("strong", "", title), ...lines.filter(Boolean).map((line) => make("span", "", line)));
    return node;
  };
  // Only on change, so live regions do not repeat themselves.
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };

  /**
   * For actions that change files: the first press only asks. Returns a function that redraws the
   * label, so a refresh between the presses keeps the question.
   */
  function confirmFirst(node, { label, ask, name = "", run }) {
    let asking = false;
    const show = () => {
      setText(node, asking ? ask() : label());
      if (name) node.setAttribute("aria-label", `${node.textContent} ${name}`);
    };
    node.addEventListener("click", () => {
      asking = !asking;
      show();
      if (!asking) void run();
    });
    node.addEventListener("blur", () => { asking = false; show(); });
    show();
    return show;
  }

  /** Runs one request. Errors become a toast, and the page is refreshed either way. */
  async function send(request, done) {
    let result;
    try { result = await request(); } catch (error) { result = { ok: false, error: error?.message }; }
    if (result?.ok && result.folders) onFolders?.(result);
    if (!result?.ok) showToast(result?.error || "That did not work. Try again.", "err");
    else if (done) showToast(done(result), "ok");
    await refresh();
    return Boolean(result?.ok);
  }

  /** A list that only touches rows that changed, so a playing clip keeps playing, cut off after PREVIEW_LIMIT. */
  function makeList(list, keyOf, create) {
    const cards = new Map();
    let expanded = false;
    let items = [];
    const more = button("cleanup-link", "", () => { expanded = !expanded; render(items); });
    list.after(more);
    function render(next) {
      items = next;
      const shown = expanded ? items : items.slice(0, PREVIEW_LIMIT);
      const seen = new Set();
      shown.forEach((item, index) => {
        const key = keyOf(item);
        seen.add(key);
        let card = cards.get(key);
        if (!card) cards.set(key, card = create(item));
        card.update?.(item);
        if (list.children[index] !== card.root) list.insertBefore(card.root, list.children[index] ?? null);
      });
      for (const [key, card] of cards) {
        if (seen.has(key)) continue;
        card.release?.();
        card.root.remove();
        cards.delete(key);
      }
      more.hidden = items.length <= PREVIEW_LIMIT;
      setText(more, expanded ? "Show fewer" : `Show all ${items.length}`);
    }
    return { render, cards };
  }

  // ---------- Tracks: review ----------

  /** The open review row, by id: the first one until the user picks another, "" when they closed it. */
  let openReview;

  function makeReviewRow(id, title) {
    const root = make("div", "cleanup-item");
    const head = make("button", "cleanup-item-head");
    head.type = "button";
    const note = make("span", "");
    const text = make("span", "cleanup-text");
    text.append(make("strong", "", title), note);
    head.append(text);
    const body = make("div", "cleanup-item-body");
    root.append(head, body);
    head.addEventListener("click", () => {
      openReview = openReview === id ? "" : id;
      renderTracks(state.tracks);
    });
    return { root, body, note };
  }

  function setRowOpen(row, open) {
    row.body.hidden = !open;
    row.root.firstChild.setAttribute("aria-expanded", String(open));
  }

  function makePlayer(movie, entry) {
    const audio = make("audio");
    audio.controls = true;
    audio.hidden = true;
    audio.setAttribute("aria-label", `${entry.label} clip`);
    const row = make("div", "track-clips");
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
      const node = button("track-clip", label, async () => {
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
    return { row, audio, release };
  }

  function makeLines(label, sampleLines) {
    const lines = make("ul", "track-lines");
    lines.tabIndex = 0;
    lines.setAttribute("aria-label", `Lines from ${label}`);
    lines.append(...sampleLines.map((line) => make("li", "", line)));
    return lines;
  }

  function makeChoices(label, choose, { confirmDelete = false } = {}) {
    const choices = make("div", "track-choices");
    choices.setAttribute("role", "group");
    choices.setAttribute("aria-label", `What is ${label}?`);
    for (const [value, text] of DECISIONS) {
      const node = make("button", "", text);
      node.type = "button";
      const run = () => void choose(value, node);
      if (confirmDelete && value === "delete") confirmFirst(node, { label: () => text, ask: () => "Delete for good?", run });
      else node.addEventListener("click", run);
      node.dataset.decision = value;
      choices.append(node);
    }
    return choices;
  }

  /** One track: what it is, how to tell, and the answer. */
  function makeTrackRow(title, note, samples, choices) {
    const row = make("div", "track-row");
    const evidence = make("div", "track-evidence");
    evidence.append(...samples);
    row.append(textBlock(title, note), evidence, choices);
    return row;
  }

  function makeMovieReview(movie) {
    const row = makeReviewRow(movie.id, movie.title);
    const releases = [];
    const decisions = [];
    for (const entry of movie.entries) {
      const samples = [];
      let audio;
      if (entry.clips.length) {
        const player = makePlayer(movie, entry);
        samples.push(player.row);
        audio = player.audio;
        releases.push(player.release);
      }
      if (entry.sampleLines?.length) samples.push(makeLines(entry.label, entry.sampleLines));
      // Pressing the chosen answer again clears it.
      const choices = makeChoices(entry.label, (value, node) => send(() => lumex.decideTrack(movie.id, entry.type, entry.ordinal,
        node.getAttribute("aria-pressed") === "true" ? null : value)));
      decisions.push({ choices, type: entry.type, ordinal: entry.ordinal });
      row.body.append(makeTrackRow(entry.label, describeEntry(entry), samples, choices));
      if (audio) row.body.append(audio);
    }
    for (const line of [
      movie.otherTracks.length ? `Other tracks: ${movie.otherTracks.join(", ")}` : "",
      movie.convert.length ? `Becomes text files next to the movie: ${movie.convert.join("; ")}` : "",
    ]) if (line) row.body.append(make("p", "cleanup-note", line));
    const release = () => { for (const run of releases) run(); };
    const apply = button("btn btn-primary", "Clean movie", () => {
      release();
      return send(() => lumex.applyTrackReview(movie.id), () => `Cleaning ${movie.title}`);
    });
    const dismiss = button("cleanup-quiet", "Keep as it is", () => {
      release();
      return send(() => lumex.dismissTrackReview(movie.id), () => `${movie.title} stays as it is`);
    });
    dismiss.title = "Stop asking about this movie";
    const left = make("span", "cleanup-note");
    const actions = make("div", "cleanup-actions");
    actions.append(apply, dismiss, left);
    row.body.append(actions);
    return {
      root: row.root, release,
      update(next) {
        const open = openReview === next.id;
        if (!open && !row.body.hidden) release();
        setRowOpen(row, open);
        const undecided = next.entries.filter(({ decision }) => !decision).length;
        for (const { choices, type, ordinal } of decisions) {
          const decision = next.entries.find((track) => track.type === type && track.ordinal === ordinal)?.decision;
          for (const node of choices.children) {
            node.setAttribute("aria-pressed", String(node.dataset.decision === decision));
            node.disabled = next.cleaning;
          }
        }
        const remaining = undecided ? `${count(undecided, "track")} left to answer` : "";
        setText(row.note, joined([next.cleaning ? "Cleaning…" : remaining || "Ready to clean",
          next.originalLanguage && `original language ${next.originalLanguage}`]));
        setText(left, next.cleaning ? "" : remaining);
        setText(apply, next.cleaning ? "Cleaning…" : "Clean movie");
        apply.disabled = next.cleaning || undecided > 0;
        dismiss.disabled = next.cleaning;
      },
    };
  }

  /** Subtitles saved from a movie that is already clean. An answer converts and uploads them at once. */
  function makeSubtitleReview(subtitle) {
    const row = makeReviewRow(subtitle.id, subtitle.title);
    setText(row.note, "Saved subtitle without a language");
    const choices = makeChoices(`${subtitle.label} of ${subtitle.title}`, async (value) => {
      for (const node of choices.children) node.disabled = true;
      const ok = await send(() => lumex.decideSubtitle(subtitle.id, value),
        () => value === "delete" ? "Subtitles deleted" : `Saving the subtitles of ${subtitle.title} as text`);
      if (!ok) for (const node of choices.children) node.disabled = false;
    }, { confirmDelete: true });
    const samples = subtitle.sampleLines?.length ? [makeLines(subtitle.label, subtitle.sampleLines)] : [];
    row.body.append(makeTrackRow(`${subtitle.label} · ${subtitle.badge}`, describeEntry({ ...subtitle, type: "sub" }), samples, choices));
    row.body.append(make("p", "cleanup-note", "Your answer is used right away."));
    if (subtitle.error) row.body.append(make("p", "cleanup-warning", subtitle.error));
    return { root: row.root, update(next) { setRowOpen(row, openReview === next.id); } };
  }

  const reviewList = makeList($("trackReviewList"),
    (item) => JSON.stringify(item.entries
      ? [item.id, item.title, item.convert, item.entries.map(({ type, ordinal, clips }) => [type, ordinal, clips])] : item),
    (item) => item.entries ? makeMovieReview(item) : makeSubtitleReview(item));
  function releaseClips() { for (const card of reviewList.cards.values()) card.release?.(); }

  // ---------- Tracks: ready to trim ----------

  const readyList = makeList($("trackReadyList"), ({ cleaning, ...movie }) => JSON.stringify(movie), (movie) => {
    const root = make("div", "cleanup-row");
    const saving = formatSaving(movie.savedBytes);
    const trim = make("button", "btn cleanup-main");
    trim.type = "button";
    let cleaning = false;
    const showTrim = confirmFirst(trim, {
      label: () => cleaning ? "Cleaning…" : "Trim", ask: () => "Confirm trim", name: movie.title,
      run: () => send(() => lumex.cleanReadyTracks(movie.path), () => `Cleaning ${movie.title}`),
    });
    root.append(textBlock(movie.title,
      movie.labelsOnly ? "Only track names change" : movie.drop.length ? `Removes ${joined([movie.drop.join(", "), saving])}` : "",
      `Keeps ${movie.keep.join(", ")}`,
      movie.convert.length ? `Converts ${movie.convert.join("; ")}` : ""), trim);
    return { root, update(next) { cleaning = next.cleaning; trim.disabled = cleaning; showTrim(); } };
  });

  // ---------- File names ----------

  const busyNames = new Set();
  let renamingAll = false;

  function makeNameRow(item) {
    const root = make("div", "cleanup-row");
    const suggestion = item.suggestion;
    const text = textBlock(formatSuggestionLabel(suggestion, suggestion));
    const file = (className, name, label) => {
      const node = make("span", className, name);
      node.title = `${label}: ${name}`;
      return node;
    };
    text.append(file("name-old", item.filename, "Now"));
    if (suggestion.proposedFilename) text.append(file("name-new", suggestion.proposedFilename, "Becomes"));
    if (suggestion.runtimeMatch === "mismatch") {
      text.append(make("span", "cleanup-warning", item.runtimeMin && suggestion.tmdbRuntimeMin
        ? `File is ${item.runtimeMin} min, TMDB says ${suggestion.tmdbRuntimeMin} min` : "The length differs from TMDB"));
    }
    if (!suggestion.verified) {
      const why = joined([suggestion.reason, suggestion.confidence > 0 && `${percent(suggestion.confidence)} sure`]);
      if (why) text.append(make("span", "", why));
    }

    const rename = async (node, tmdbId, label) => {
      if (busyNames.has(item.id) || renamingAll) return;
      busyNames.add(item.id);
      const before = node.textContent;
      setText(node, "Renaming…");
      update();
      try { await send(() => lumex.applyTitleReview(item.id, tmdbId), () => `Renamed to ${label}`); } finally {
        busyNames.delete(item.id);
        setText(node, before);
        update();
      }
    };
    const main = button("btn cleanup-main", "Rename", (node) => rename(node, undefined, suggestion.proposedFilename || suggestion.title));
    const skip = button("cleanup-quiet", "Skip", () => send(() => lumex.dismissTitleReview(item.id), () => `${item.currentTitle} stays as it is`));
    skip.title = "Keep this file name and stop asking";
    const buttons = [main, skip];

    if (item.alternatives.length) {
      const others = make("div", "name-others");
      others.hidden = true;
      others.append(...item.alternatives.map((other) => {
        const pick = button("name-other", "", (node) => rename(node, other.tmdbId, other.proposedFilename || other.title));
        pick.textContent = `Rename to ${formatSuggestionLabel(other)}`;
        buttons.push(pick);
        return pick;
      }));
      const toggle = button("cleanup-link", `Not this ${suggestion.kind === "tv" ? "show" : "movie"}? ${count(item.alternatives.length, "other match", "other matches")}`, () => {
        others.hidden = !others.hidden;
        toggle.setAttribute("aria-expanded", String(!others.hidden));
      });
      toggle.setAttribute("aria-expanded", "false");
      text.append(toggle, others);
    }
    const actions = make("div", "cleanup-actions");
    actions.append(main, skip);
    root.append(text, actions);
    function update() { for (const node of buttons) node.disabled = busyNames.has(item.id) || renamingAll; }
    return { root, update };
  }
  const verifiedList = makeList($("nameVerifiedList"), JSON.stringify, makeNameRow);
  const checkList = makeList($("nameCheckList"), JSON.stringify, makeNameRow);

  // Choosing which movies to scan.
  const selectedPaths = new Set();
  let pickerFiles = [];

  function renderPicker() {
    const query = $("namePickerSearch").value.trim().toLowerCase();
    const shown = pickerFiles.filter(({ title, name }) => !query || title.toLowerCase().includes(query) || name.toLowerCase().includes(query));
    $("namePickerList").replaceChildren(...(shown.length ? shown.map((file) => {
      const label = make("label", "title-picker-item");
      const box = make("input");
      box.type = "checkbox";
      box.checked = selectedPaths.has(file.path);
      box.addEventListener("change", () => {
        if (box.checked) selectedPaths.add(file.path);
        else selectedPaths.delete(file.path);
        renderPickerCount();
      });
      const text = make("span", "title-picker-item-text");
      text.append(make("span", "title-picker-item-name", file.title));
      if (file.title !== file.name) text.append(make("span", "title-picker-item-file", file.name));
      label.append(box, text);
      return label;
    }) : [make("div", "title-picker-empty", pickerFiles.length ? "No matching movies." : "No movies found in library.")]));
    renderPickerCount();
  }

  function renderPickerCount() {
    const button = $("nameScanSelectedBtn");
    button.disabled = !selectedPaths.size || Boolean(state.names?.scan.running) || renamingAll;
    setText(button, selectedPaths.size ? `Scan selected (${selectedPaths.size})` : "Scan selected");
  }

  function setPickerOpen(open) {
    $("namePicker").hidden = !open;
    $("nameSelectBtn").setAttribute("aria-expanded", String(open));
    setText($("nameSelectBtn"), open ? "Hide list" : "Choose movies…");
  }

  async function togglePicker() {
    const open = $("namePicker").hidden;
    setPickerOpen(open);
    if (!open) return;
    try {
      const library = await lumex.getLibrary();
      pickerFiles = (Array.isArray(library?.files) ? library.files : [])
        .filter((file) => file?.isVideo !== false && typeof file?.path === "string" && typeof file?.name === "string")
        .map(({ path, name, title }) => ({ path, name, title: title || name }))
        .sort((a, b) => a.title.localeCompare(b.title));
    } catch { pickerFiles = []; }
    renderPicker();
    $("namePickerSearch").focus();
  }

  // ---------- Collections ----------

  const busyCollections = new Set();
  let creatingAll = false;

  const collectionList = makeList($("collectionList"), JSON.stringify, (item) => {
    const root = make("div", "cleanup-row");
    const posters = make("div", "collection-posters");
    posters.setAttribute("aria-hidden", "true");
    const missing = Math.max(0, (item.totalInCollection ?? 0) - item.members.length);
    for (const { posterUrl } of item.members.slice(0, MAX_POSTERS)) {
      const slot = make("span", "collection-poster");
      if (/^https?:\/\//i.test(posterUrl ?? "")) {
        const image = make("img");
        image.alt = "";
        image.loading = "lazy";
        image.decoding = "async";
        image.referrerPolicy = "no-referrer";
        image.addEventListener("error", () => image.remove());
        image.src = posterUrl;
        slot.append(image);
      }
      posters.append(slot);
    }
    for (let index = item.members.length; index < Math.min(MAX_POSTERS, item.members.length + missing); index++) {
      posters.append(make("span", "collection-poster is-missing"));
    }
    const create = button("btn cleanup-main", "Create", async () => {
      busyCollections.add(item.id);
      update();
      try { await send(() => lumex.applyFranchise(item.id), () => `Saved folder "${item.name}"`); } finally {
        busyCollections.delete(item.id);
        update();
      }
    });
    const dismiss = button("cleanup-quiet", "Dismiss", () => send(() => lumex.dismissFranchise(item.id), () => `Dismissed ${item.name}`));
    const actions = make("div", "cleanup-actions");
    actions.append(create, dismiss);
    root.append(posters, textBlock(item.name,
      joined([item.totalInCollection ? `${item.members.length} of ${item.totalInCollection} in your library` : count(item.members.length, "movie"),
        item.source === "llm" && "suggested by Local AI", item.order === "chronological" && "in story order"]),
      item.members.map(({ title, year }) => year ? `${title} (${year})` : title).join(", "),
      item.reason), actions);
    function update() {
      const busy = busyCollections.has(item.id);
      create.disabled = dismiss.disabled = busy || creatingAll;
      setText(create, busy ? "Creating…" : "Create");
    }
    return { root, update };
  });

  // ---------- drawing ----------

  /** The scan line at the top of a tab, and the same job in Settings. */
  const jobs = {
    tracks: { title: $("trackScanTitle"), hint: $("trackScanHint"), button: $("trackScanBtn"), progress: $("trackScanProgress"), notes: $("trackNotes"), empty: $("trackEmpty"),
      row: $("cleanupTracksHint"), rowButton: $("cleanupTracksBtn"), badge: $("cleanupTracksCount"),
      scan: () => lumex.scanTracks(), stop: () => lumex.cancelTrackScan() },
    names: { title: $("nameScanTitle"), hint: $("nameScanHint"), button: $("nameScanBtn"), progress: $("nameScanProgress"), notes: $("nameNotes"), empty: $("nameEmpty"),
      row: $("cleanupNamesHint"), rowButton: $("cleanupNamesBtn"), badge: $("cleanupNamesCount"),
      scan: () => lumex.scanMessyTitles(), stop: () => lumex.cancelTitleScan() },
    collections: { title: $("collectionScanTitle"), hint: $("collectionScanHint"), button: $("collectionScanBtn"), progress: $("collectionScanProgress"), notes: $("collectionNotes"), empty: $("collectionEmpty"),
      row: $("cleanupCollectionsHint"), rowButton: $("cleanupCollectionsBtn"), badge: $("cleanupCollectionsCount"),
      scan: () => lumex.scanFranchises(), stop: () => lumex.cancelFranchiseScan() },
  };

  function drawProgress(node, { running, done, total }) {
    node.hidden = !running;
    node.max = Math.max(1, total);
    node.value = done;
  }

  function renderJob(tab, scan, result, notes) {
    const job = jobs[tab];
    const [title, hint] = describeScan(tab, scan, result);
    setText(job.title, title);
    setText(job.hint, hint);
    setText(job.button, scan.running ? "Stop" : scan.summary ? "Scan again" : "Scan");
    drawProgress(job.progress, scan);
    const shownNotes = scan.running ? [] : notes.filter(Boolean);
    const key = JSON.stringify(shownNotes);
    if (job.notesKey !== key) {
      job.notesKey = key;
      job.notes.hidden = !shownNotes.length;
      job.notes.replaceChildren(...shownNotes.map((note) => make("p", "cleanup-note", note)));
    }
    job.empty.hidden = scan.running || waiting[tab] > 0 || !scan.summary;
    job.badge.hidden = !waiting[tab];
    setText(job.badge, waiting[tab] ? String(waiting[tab]) : "");
    setText(page.querySelector(`[data-cleanup-count="${tab}"]`), job.badge.textContent);
    setText(job.row, scan.running ? `${title} ${hint}` : waiting[tab] ? "Waiting for you" : scan.summary ? joined([title, "nothing to do"]) : hint);
    setText(job.rowButton, scan.running ? "Stop" : waiting[tab] ? "Review" : "Scan");
  }

  const listFailures = (failed, one, what) => failed.length
    ? `${count(failed.length, one)} ${what}: ${failed.map(({ title, error }) => `${title} (${error})`).join("; ")}` : "";

  function renderTracks(tracks) {
    if (!tracks) return;
    const { scan, review, ready, subtitles } = tracks;
    const { summary } = scan;
    renderJob("tracks", scan, summary && `${summary.clean} clean`, summary ? [
      summary.waiting && `${count(summary.waiting, "movie")} skipped: they have unknown tracks and Local AI was offline.`,
      summary.held.length && `${count(summary.held.length, "movie")} left alone, because Local AI has to find the language of their styled subtitles: ${summary.held.map(({ title, subtitles: lost }) => `${title} (${lost.join(", ")})`).join("; ")}`,
      listFailures(summary.failed, "movie", "could not be checked"),
    ] : []);

    const items = [...review, ...subtitles.review];
    if (openReview === undefined || (openReview && !items.some(({ id }) => id === openReview))) openReview = items[0]?.id;
    $("trackReviewGroup").hidden = !items.length;
    setText($("trackReviewCount"), count(items.length, "movie"));
    reviewList.render(items);

    const current = subtitles.running;
    $("trackSubtitles").hidden = !current && !subtitles.waiting;
    setText($("trackSubtitles"), current ? `Converting subtitles of ${current.title}: ${current.status}`
      : `${count(subtitles.waiting, "subtitle track")} waiting to become text files. This happens when Local AI is connected.`);

    $("trackReadyGroup").hidden = !ready.length;
    const saving = formatSaving(ready.reduce((sum, { savedBytes }) => sum + savedBytes, 0));
    setText($("trackReadyCount"), joined([count(ready.length, "movie"), saving && `saves ${saving}`]));
    $("trackTrimAllBtn").disabled = ready.every(({ cleaning }) => cleaning);
    readyList.render(ready);
    showTrimAll();
  }

  function renderNames(names) {
    if (!names) return;
    const { scan, apply, review } = names;
    const { summary } = scan;
    renderJob("names", scan, summary && `${summary.clean} already fine`, summary ? [
      summary.waiting && `${count(summary.waiting, "file")} skipped: reading them needs Local AI with a text model.`,
      listFailures(summary.failed, "file", "could not be matched"),
    ] : []);
    renamingAll = Boolean(apply?.running);
    const verified = review.filter(({ suggestion }) => suggestion.verified);
    const unsure = review.filter(({ suggestion }) => !suggestion.verified);
    $("nameVerifiedGroup").hidden = !verified.length && !renamingAll;
    setText($("nameVerifiedCount"), renamingAll ? joined([`Renaming ${apply.done} of ${apply.total}`, apply.current])
      : `${count(verified.length, "file")} · title and length match TMDB`);
    drawProgress($("nameApplyProgress"), renamingAll ? apply : { running: false, done: 0, total: 0 });
    $("nameRenameAllBtn").disabled = renamingAll || !verified.length;
    showRenameAll();
    verifiedList.render(verified);
    $("nameCheckGroup").hidden = !unsure.length;
    setText($("nameCheckCount"), count(unsure.length, "file"));
    checkList.render(unsure);
    $("nameSelectBtn").disabled = scan.running || renamingAll;
    renderPickerCount();
  }

  function renderCollections(collections) {
    if (!collections) return;
    const { scan, review } = collections;
    const { summary } = scan;
    renderJob("collections", scan, "", summary ? [
      summary.llmNote && "Only official TMDB collections were checked. Shared universes need Local AI with a text model.",
      summary.failed && `${count(summary.failed, "movie")} could not be checked.`,
    ] : []);
    $("collectionGroup").hidden = !review.length;
    setText($("collectionCount"), scan.running ? `${review.length} found so far` : count(review.length, "folder"));
    const all = $("collectionCreateAllBtn");
    all.disabled = creatingAll || scan.running;
    setText(all, creatingAll ? "Creating…" : "Create all");
    collectionList.render(review);
  }

  function renderAll() {
    const next = countWaiting(
      tabEnabled("tracks") ? state.tracks : null,
      tabEnabled("names") ? state.names : null,
      tabEnabled("collections") ? state.collections : null,
    );
    const changed = TABS.some((tab) => next[tab] !== waiting[tab]);
    waiting = next;
    if (tabEnabled("tracks")) renderTracks(state.tracks);
    if (tabEnabled("names")) renderNames(state.names);
    if (tabEnabled("collections")) renderCollections(state.collections);
    if (changed) onWaitingChange?.();
  }

  // ---------- Local AI ----------

  const setAiError = (text) => {
    $("mediaAiError").textContent = text || "";
    $("mediaAiError").hidden = !text;
  };

  /** Collections come from TMDB, so a missing key matters more there than Local AI. */
  const needsTmdbKey = () => activeTab === "collections" && tabEnabled("collections") && hasTmdbKey?.() === false;

  function renderAiNotice() {
    const noKey = needsTmdbKey();
    setText($("cleanupAiBtn"), noKey ? "Add a free key" : "Local AI settings");
    if (noKey) {
      $("cleanupAiNotice").hidden = false;
      setText($("cleanupAiText"), "Finding collections needs a TMDB key.");
      return;
    }
    const missing = labEnabled("localAi") && tabEnabled(activeTab) && ai
      && (activeTab === "tracks" ? !ai.online : !ai.online || !ai.llmReady);
    $("cleanupAiNotice").hidden = !missing;
    if (!missing) return;
    const status = ai.online ? "Local AI has no text model" : "Local AI is offline";
    setText($("cleanupAiText"), `${status}, so ${{
      tracks: "tracks without a language are left alone.",
      names: "the messiest file names are skipped.",
      collections: "only official TMDB collections are found.",
    }[activeTab]}`);
  }

  async function refreshAi() {
    if (!labEnabled("localAi")) {
      ai = null;
      renderAiNotice();
      return;
    }
    const refreshBtn = $("mediaAiRefreshBtn");
    refreshBtn.disabled = true;
    try {
      ai = await lumex.getMediaAiStatus();
      $("mediaAiDot").classList.toggle("is-ok", ai.online);
      $("mediaAiDot").classList.toggle("is-error", !ai.online);
      setText($("mediaAiTitle"), ai.online ? "Connected" : "Offline");
      setText($("mediaAiMeta"), ai.online
        ? joined([ai.device?.toUpperCase(), ai.model, ai.llmReady && `Text model: ${ai.llmModel || "ready"}`])
        : ai.error || "The service did not answer.");
      const input = $("mediaAiUrlInput");
      if (document.activeElement !== input) input.value = ai.source === "default" ? "" : ai.url;
      const fixed = ai.source === "environment";
      input.disabled = fixed;
      $("mediaAiSaveBtn").disabled = fixed;
      input.title = fixed ? "Set by LUMEX_MEDIA_AI_URL" : "";
    } catch {
      setText($("mediaAiTitle"), "Offline");
    } finally {
      refreshBtn.disabled = false;
      renderAiNotice();
    }
  }

  async function saveAiAddress() {
    if (!labEnabled("localAi")) return;
    setAiError("");
    try {
      const result = await lumex.setMediaAiUrl($("mediaAiUrlInput").value.trim());
      if (!result.ok) { setAiError(result.error); return; }
    } catch (error) {
      setAiError(error?.message || "Could not save the address.");
      return;
    }
    await refreshAi();
  }

  // ---------- refreshing ----------

  const pageOpen = () => !page.hidden;
  const visible = () => pageOpen() || Boolean(dialog?.open && !summaryPane.hidden);

  async function refresh() {
    clearTimeout(timer);
    const mine = ++turn;
    const tracksOn = labEnabled("trackTools");
    const aiOn = labEnabled("localAi");
    if (!tracksOn && !aiOn) {
      state = { tracks: null, names: null, collections: null };
      renderAll();
      return;
    }
    const fetchIf = async (enabled, get) => {
      if (!enabled) return null;
      // The next refresh tries again.
      try { return await get(); } catch { return null; }
    };
    const [tracks, names, collections] = await Promise.all([
      fetchIf(tracksOn, lumex.getTrackReview),
      fetchIf(aiOn, lumex.getTitleReview),
      fetchIf(aiOn, lumex.getFranchiseReview),
    ]);
    // A newer refresh has the newer answers.
    if (mine !== turn) return;
    state = {
      tracks: tracksOn ? (tracks ?? state.tracks) : null,
      names: aiOn ? (names ?? state.names) : null,
      collections: aiOn ? (collections ?? state.collections) : null,
    };
    renderAll();
    const scanning = [state.tracks, state.names, state.collections].some((job) => job?.scan.running);
    timer = setTimeout(refresh, !visible() ? (scanning ? 5000 : BACKGROUND_MS) : renamingAll ? 500 : scanning ? 1000 : 3000);
  }

  // ---------- wiring ----------

  const tabs = Array.from($("cleanupTabs").querySelectorAll("[data-cleanup-tab]"));
  const panels = Array.from(page.querySelectorAll("[data-cleanup-panel]"));

  function applyLabsVisibility() {
    const visibleTabs = enabledTabs();
    for (const tab of tabs) {
      tab.hidden = !tabEnabled(tab.dataset.cleanupTab);
    }
    if (!visibleTabs.length) {
      releaseClips();
      for (const panel of panels) panel.hidden = true;
      renderAiNotice();
      return;
    }
    if (!tabEnabled(activeTab)) {
      showTab(visibleTabs[0]);
    } else {
      for (const panel of panels) panel.hidden = panel.dataset.cleanupPanel !== activeTab;
      renderAiNotice();
    }
  }

  function showTab(name, focus = false) {
    if (!TABS.includes(name) || !tabEnabled(name)) return;
    if (name !== activeTab) releaseClips();
    activeTab = name;
    for (const tab of tabs) {
      const selected = tab.dataset.cleanupTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    }
    for (const panel of panels) panel.hidden = panel.dataset.cleanupPanel !== name;
    renderAiNotice();
  }
  for (const tab of tabs) tab.addEventListener("click", () => showTab(tab.dataset.cleanupTab));
  $("cleanupTabs").addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    const visibleTabs = enabledTabs();
    if (visibleTabs.length < 2) return;
    event.preventDefault();
    const index = visibleTabs.indexOf(activeTab);
    const nextIndex = ((index < 0 ? 0 : index) + step + visibleTabs.length) % visibleTabs.length;
    showTab(visibleTabs[nextIndex], true);
  });

  for (const [tab, job] of Object.entries(jobs)) {
    const running = () => Boolean(state[tab]?.scan.running);
    const toggle = () => void send(running() ? job.stop : job.scan);
    job.button.addEventListener("click", toggle);
    job.rowButton.addEventListener("click", () => {
      if (running() || !waiting[tab]) return toggle();
      showTab(tab);
      openPage();
    });
  }
  $("cleanupOpenBtn").addEventListener("click", () => {
    const visibleTabs = enabledTabs();
    if (!visibleTabs.length) return;
    // Open where the work is.
    showTab(visibleTabs.find((tab) => waiting[tab]) ?? (tabEnabled(activeTab) ? activeTab : visibleTabs[0]));
    openPage();
  });

  const showTrimAll = confirmFirst($("trackTrimAllBtn"), {
    label: () => "Trim all",
    ask: () => `Trim ${count(state.tracks?.ready.filter(({ cleaning }) => !cleaning).length ?? 0, "movie")}?`,
    run: () => send(() => lumex.cleanReadyTracks(), ({ queued }) => `${count(queued, "movie")} queued for trimming`),
  });
  const verifiedCount = () => state.names?.review.filter(({ suggestion }) => suggestion.verified).length ?? 0;
  const showRenameAll = confirmFirst($("nameRenameAllBtn"), {
    label: () => renamingAll ? "Renaming…" : "Rename all",
    ask: () => `Rename ${count(verifiedCount(), "file")}?`,
    run: () => {
      renamingAll = true;
      $("nameRenameAllBtn").disabled = true;
      showRenameAll();
      // The request only returns when every file is done, so follow its progress meanwhile.
      clearTimeout(timer);
      timer = setTimeout(refresh, 250);
      return send(() => lumex.applyAllVerifiedTitles(),
        ({ applied, failed }) => `Renamed ${count(applied, "file")}${failed ? ` (${failed} failed)` : ""}`);
    },
  });
  $("collectionCreateAllBtn").addEventListener("click", async () => {
    creatingAll = true;
    renderCollections(state.collections);
    try {
      await send(() => lumex.applyAllFranchises(),
        ({ created, failed }) => `Created ${count(created, "folder")}${failed ? ` (${failed} failed)` : ""}`);
    } finally {
      creatingAll = false;
      renderCollections(state.collections);
    }
  });

  $("nameSelectBtn").addEventListener("click", () => void togglePicker());
  $("namePickerSearch").addEventListener("input", renderPicker);
  $("namePickerClearBtn").addEventListener("click", () => { selectedPaths.clear(); renderPicker(); });
  $("nameScanSelectedBtn").addEventListener("click", () => {
    const paths = [...selectedPaths];
    if (!paths.length) return;
    selectedPaths.clear();
    setPickerOpen(false);
    void send(() => lumex.scanMessyTitles(paths));
  });

  $("cleanupAiBtn").addEventListener("click", () => openSettingsToTab(needsTmdbKey() ? "tmdb" : "local-ai"));
  $("mediaAiRefreshBtn").addEventListener("click", () => void refreshAi());
  $("mediaAiSaveBtn").addEventListener("click", () => void saveAiAddress());
  $("mediaAiUrlInput").addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void saveAiAddress();
  });

  // Settings shows its panes itself, so watch for ours. Covers clicks, arrow keys and links alike.
  let shownPane = null;
  const panes = new MutationObserver(() => {
    const now = !dialog.open ? null : !summaryPane.hidden ? summaryPane : !aiPane.hidden ? aiPane : null;
    if (now === shownPane) return;
    shownPane = now;
    if (now === summaryPane && enabledTabs().length) void refresh();
    if (now === aiPane && labEnabled("localAi")) { setAiError(""); void refreshAi(); }
  });
  for (const node of [dialog, summaryPane, aiPane]) panes.observe(node, { attributes: true, attributeFilter: ["hidden", "open"] });

  if (window.LumexLabs && typeof window.LumexLabs.onChange === "function") {
    window.LumexLabs.onChange((_features, _state, changed) => {
      if (!changed || changed.includes("trackTools") || changed.includes("localAi")) {
        applyLabsVisibility();
        if (!labEnabled("localAi")) {
          ai = null;
          renderAiNotice();
        }
        if (!labEnabled("trackTools")) releaseClips();
        void refresh();
        if (pageOpen() && labEnabled("localAi")) void refreshAi();
      }
    });
  }

  applyLabsVisibility();
  void refresh();
  return {
    refresh,
    renderNotice: renderAiNotice,
    waiting: () => (tabEnabled("tracks") ? waiting.tracks : 0)
      + (tabEnabled("names") ? waiting.names : 0)
      + (tabEnabled("collections") ? waiting.collections : 0),
    show() {
      applyLabsVisibility();
      void refresh();
      if (labEnabled("localAi")) void refreshAi();
    },
    hide() { releaseClips(); },
  };
}

window.LumexCleanup = { init, describeEntry, describeScan, formatSaving, countWaiting };
})();
