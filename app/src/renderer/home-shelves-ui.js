/*
 * Home shelf preferences (show, hide, reorder) and the memoized shelf builder app.js renders from.
 *
 * Preferences are persisted locally and synced across devices via lumex.setPreferences({ homeShelves }).
 */
(() => {
  "use strict";
  const shelves = window.LumexShelves;
  if (!shelves) return;

  const STORAGE_KEY = "lumex.homeShelves";
  const memo = shelves.createShelfMemo();

  function loadSettings() {
    try {
      return shelves.normalizeShelfSettings(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"));
    } catch {
      return shelves.normalizeShelfSettings(null);
    }
  }

  let settings = loadSettings();
  let draft = null;

  /** Shelves for the Home screen, after the fixed shelves whose movies are passed in `exclude`. */
  function compute(movies, exclude) {
    return memo(movies, { now: Date.now(), settings, exclude });
  }

  const list = document.getElementById("homeShelfSettingsList");
  const ARROW_UP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>';
  const ARROW_DOWN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

  function shelfDef(id) {
    return shelves.SHELVES.find((s) => s.id === id);
  }

  function renderDraft(focus) {
    if (!list || !draft) return;
    list.replaceChildren();
    draft.order.forEach((id, index) => {
      const def = shelfDef(id);
      const row = document.createElement("div");
      row.className = "settings-card-row shelf-settings-row";
      row.setAttribute("role", "listitem");
      row.dataset.shelfId = id;

      const label = document.createElement("label");
      label.className = "settings-check-row";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = !draft.hidden.includes(id);
      check.dataset.shelfToggle = id;
      const text = document.createElement("span");
      text.className = "settings-check-text";
      const strong = document.createElement("strong");
      strong.textContent = id === "because" ? "Because you watched…" : def.title;
      const hint = document.createElement("span");
      hint.className = "folder-hint";
      hint.textContent = def.description;
      text.append(strong, hint);
      label.append(check, text);

      const moves = document.createElement("div");
      moves.className = "shelf-settings-moves";
      for (const [dir, icon, word] of [[-1, ARROW_UP, "up"], [1, ARROW_DOWN, "down"]]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-icon";
        btn.dataset.shelfMove = String(dir);
        btn.innerHTML = icon;
        btn.title = `Move ${word}`;
        btn.setAttribute("aria-label", `Move ${strong.textContent} ${word}`);
        btn.disabled = dir < 0 ? index === 0 : index === draft.order.length - 1;
        moves.append(btn);
      }
      row.append(label, moves);
      list.append(row);
    });
    if (focus) {
      const row = list.querySelector(`[data-shelf-id="${focus.id}"]`);
      const target = row?.querySelector(`[data-shelf-move="${focus.dir}"]`);
      // At the top or bottom the pressed button is disabled; keep focus on the row's other arrow.
      (target && !target.disabled ? target : row?.querySelector("[data-shelf-move]:not(:disabled)"))?.focus();
    }
  }

  list?.addEventListener("change", (event) => {
    const id = event.target?.dataset?.shelfToggle;
    if (!id || !draft) return;
    draft.hidden = draft.hidden.filter((x) => x !== id);
    if (!event.target.checked) draft.hidden.push(id);
  });

  list?.addEventListener("click", (event) => {
    const btn = event.target.closest?.("[data-shelf-move]");
    if (!btn || !draft) return;
    const id = btn.closest("[data-shelf-id]")?.dataset.shelfId;
    const dir = Number(btn.dataset.shelfMove);
    const from = draft.order.indexOf(id);
    const to = from + dir;
    if (from < 0 || to < 0 || to >= draft.order.length) return;
    draft.order.splice(from, 1);
    draft.order.splice(to, 0, id);
    renderDraft({ id, dir });
  });

  /** Called when Settings opens: edits apply only when the dialog is saved. */
  function beginEdit() {
    draft = { order: [...settings.order], hidden: [...settings.hidden] };
    renderDraft();
  }

  /** Applies the edited shelves. Returns true when anything changed. */
  function commitEdit() {
    if (!draft) return false;
    const next = shelves.normalizeShelfSettings(draft);
    draft = null;
    if (JSON.stringify(next) === JSON.stringify(settings)) return false;
    settings = next;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch { /* Kept for this session. */ }
    void window.lumex?.setPreferences?.({ homeShelves: settings })?.catch?.(() => {});
    return true;
  }

  /** Applies synced shelf preferences pulled from cloud sync. Returns true when anything changed. */
  function applySynced(remote) {
    if (!remote || typeof remote !== "object") return false;
    const next = shelves.normalizeShelfSettings(remote);
    if (JSON.stringify(next) === JSON.stringify(settings)) return false;
    settings = next;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch { /* Kept for this session. */ }
    return true;
  }

  document.getElementById("settingsBtn")?.addEventListener("click", beginEdit);

  window.LumexHomeShelves = { compute, commitEdit, applySynced, stats: memo.stats };
})();
