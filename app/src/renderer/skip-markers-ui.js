/**
 * Skip markers on the movie page: shows where the intro ends and the credits start, and edits or
 * clears the viewer's own markers. Markers set here (or with [ and ] in the player) override the
 * ones Lumex detects from chapters, and sync with the movie's override.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.LumexSkipMarkers = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  "use strict";

  /** "1:32", "01:02:03" or plain seconds ("92") to seconds; null when it is not a time. */
  function parseTime(text) {
    const value = String(text ?? "").trim();
    if (!value) return null;
    if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
    const parts = value.split(":");
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !/^\d+(\.\d+)?$/.test(part))) return null;
    const numbers = parts.map(Number);
    if (numbers.slice(1).some((n) => n >= 60)) return null;
    return numbers.reduce((total, n) => total * 60 + n, 0);
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "";
    const total = Math.floor(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  }

  /**
   * The markers to show for a movie: the live ones while it plays (manual or detected), otherwise
   * the viewer's saved ones. Each entry: { value, source: "manual" | "chapters" } or null.
   */
  function describe(movie, playback) {
    const live = playback?.markers;
    const saved = movie?.override?.markers || {};
    const pick = (field, sourceField) => {
      if (live && Number.isFinite(live[field])) return { value: live[field], source: live[sourceField] || "manual" };
      if (Number.isFinite(saved[field])) return { value: saved[field], source: "manual" };
      return null;
    };
    return { introEnd: pick("introEnd", "introSource"), creditsStart: pick("creditsStart", "creditsSource") };
  }

  /** Text for the movie page's file details. */
  function summaryRows(movie, playback) {
    const { introEnd, creditsStart } = describe(movie, playback);
    const label = (entry) => entry ? `${formatTime(entry.value)}${entry.source === "chapters" ? " (from chapters)" : ""}` : "";
    return [["Intro ends", label(introEnd)], ["Credits start", label(creditsStart)]];
  }

  /**
   * The editor dialog. `deps`: getMarkers(path), setMarkers(path, markers|null), control(id, action),
   * getActivePlayback(), escapeHtml(text), onSaved(movie, override).
   */
  function createEditor(deps) {
    let dialog = null;
    let target = null;

    function ensureDialog() {
      if (dialog) return dialog;
      dialog = document.createElement("dialog");
      dialog.className = "folder-dialog skip-markers-dialog";
      dialog.id = "skipMarkersDialog";
      dialog.setAttribute("aria-labelledby", "skipMarkersHeading");
      dialog.innerHTML = `
        <form method="dialog" id="skipMarkersForm" novalidate>
          <div class="modal-head"><h3 id="skipMarkersHeading">Skip markers</h3></div>
          <div class="modal-body">
            <p class="folder-hint" id="skipMarkersHint"></p>
            ${["intro", "credits"].map((kind) => `
              <div class="skip-markers-row">
                <label for="skipMarkers-${kind}">${kind === "intro" ? "Intro ends at" : "Credits start at"}</label>
                <div class="skip-markers-field">
                  <input id="skipMarkers-${kind}" type="text" inputmode="numeric" placeholder="Not set" autocomplete="off" spellcheck="false" />
                  <button class="btn" type="button" data-skip-markers-here="${kind}" hidden>Use current position</button>
                  <button class="btn" type="button" data-skip-markers-clear="${kind}">Clear</button>
                </div>
              </div>`).join("")}
            <p class="folder-hint skip-markers-error" id="skipMarkersError" role="alert" hidden></p>
          </div>
          <div class="modal-foot">
            <button class="btn" type="button" id="skipMarkersCancel">Cancel</button>
            <button class="btn btn-primary" type="submit" id="skipMarkersSave">Save</button>
          </div>
        </form>`;
      document.body.appendChild(dialog);
      dialog.querySelector("#skipMarkersCancel").addEventListener("click", () => dialog.close());
      dialog.addEventListener("click", (event) => {
        const clear = event.target.closest("[data-skip-markers-clear]");
        if (clear) {
          const input = dialog.querySelector(`#skipMarkers-${clear.dataset.skipMarkersClear}`);
          input.value = "";
          input.focus();
        }
        const here = event.target.closest("[data-skip-markers-here]");
        if (here) void useCurrentPosition(here.dataset.skipMarkersHere, here);
      });
      dialog.querySelector("#skipMarkersForm").addEventListener("submit", (event) => {
        event.preventDefault();
        void save();
      });
      return dialog;
    }

    function showError(message) {
      const error = dialog.querySelector("#skipMarkersError");
      error.textContent = message || "";
      error.hidden = !message;
    }

    async function livePlayback(path) {
      try {
        const sessions = await deps.getActivePlayback();
        return (sessions || []).slice().reverse().find((session) => session.path === path && session.controllable) || null;
      } catch {
        return null;
      }
    }

    async function useCurrentPosition(kind, button) {
      const playback = await livePlayback(target?.path);
      if (!playback) { showError("The movie is no longer playing."); return; }
      button.disabled = true;
      try {
        const result = await deps.control(playback.id, kind === "intro" ? "mark-intro-end" : "mark-credits-start");
        if (!result?.ok) throw new Error(result?.error || "The marker could not be set.");
        const updated = await livePlayback(target.path);
        const value = updated?.markers?.[kind === "intro" ? "introEnd" : "creditsStart"];
        if (Number.isFinite(value)) dialog.querySelector(`#skipMarkers-${kind}`).value = formatTime(value);
        showError("");
      } catch (error) {
        showError(error.message);
      } finally {
        button.disabled = false;
      }
    }

    async function open(movie) {
      ensureDialog();
      target = movie;
      // Markers set with [ and ] in the player are saved by Lumex without reaching this copy.
      try {
        const stored = await deps.getMarkers(movie.path);
        movie.override = { ...(movie.override || {}), markers: stored || undefined };
        if (!stored) delete movie.override.markers;
      } catch { /* Fall back to the library's copy. */ }
      const playback = await livePlayback(movie.path);
      const { introEnd, creditsStart } = describe(movie, playback);
      // Only the viewer's own markers are prefilled; detected ones are shown in the hint.
      const manual = (entry) => (entry?.source === "manual" ? formatTime(entry.value) : "");
      dialog.querySelector("#skipMarkers-intro").value = manual(introEnd);
      dialog.querySelector("#skipMarkers-credits").value = manual(creditsStart);
      const detected = [introEnd?.source === "chapters" ? `intro ends at ${formatTime(introEnd.value)}` : "",
        creditsStart?.source === "chapters" ? `credits start at ${formatTime(creditsStart.value)}` : ""].filter(Boolean);
      dialog.querySelector("#skipMarkersHint").textContent = [
        "Times are h:mm:ss or m:ss. Your markers replace the ones found in the movie's chapters and sync to your other devices.",
        detected.length ? `From chapters: ${detected.join(", ")}.` : "",
        playback ? "" : "While the movie plays, press [ in the player where the intro ends and ] where the credits start.",
      ].filter(Boolean).join(" ");
      for (const button of dialog.querySelectorAll("[data-skip-markers-here]")) button.hidden = !playback;
      showError("");
      if (!dialog.open) dialog.showModal();
      dialog.querySelector("#skipMarkers-intro").focus();
    }

    async function save() {
      const introText = dialog.querySelector("#skipMarkers-intro").value;
      const creditsText = dialog.querySelector("#skipMarkers-credits").value;
      const introEnd = parseTime(introText);
      const creditsStart = parseTime(creditsText);
      if (introText.trim() && (introEnd === null || introEnd <= 0)) { showError("Enter the intro end as h:mm:ss or m:ss."); return; }
      if (creditsText.trim() && (creditsStart === null || creditsStart <= 0)) { showError("Enter the credits start as h:mm:ss or m:ss."); return; }
      if (introEnd !== null && creditsStart !== null && creditsStart <= introEnd) { showError("The credits must start after the intro ends."); return; }
      // Keep a saved intro start (from an earlier edit or another device) when it still fits.
      const previous = target?.override?.markers || {};
      const markers = {};
      if (introEnd !== null) {
        markers.introEnd = introEnd;
        if (Number.isFinite(previous.introStart) && previous.introStart < introEnd) markers.introStart = previous.introStart;
      }
      if (creditsStart !== null) markers.creditsStart = creditsStart;
      const save = dialog.querySelector("#skipMarkersSave");
      save.disabled = true;
      try {
        const result = await deps.setMarkers(target.path, Object.keys(markers).length ? markers : null);
        if (!result?.ok) throw new Error(result?.error || "Could not save the markers.");
        deps.onSaved(target, result.override ?? null);
        dialog.close();
      } catch (error) {
        showError(error.message);
      } finally {
        save.disabled = false;
      }
    }

    return { open };
  }

  return { parseTime, formatTime, describe, summaryRows, createEditor };
});
