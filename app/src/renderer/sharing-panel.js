/** The macOS menu bar panel: the host this Mac streams from (or this Mac when there is none), and who is watching what. */
(() => {
"use strict";

const api = window.lumexPanel;
const $ = (id) => document.getElementById(id);
const switches = [...document.querySelectorAll("[data-switch]")];
const HINTS = Object.fromEntries(switches.map((el) => [el.dataset.switch, el.querySelector("[data-hint]").textContent]));
const COPIED_MS = 1500;
/** The arrow keys change a slider one step at a time, so wait for the last one before asking the host. */
const SLIDER_SETTLE_MS = 400;
const LIMIT_RESOLUTIONS = [[0, "Same as the movie"], [1080, "1080p"], [720, "720p"]];
/** The slider works like the one in the app's Sharing settings: the far right is the original, 0 here. */
const SLIDER_ORIGINAL = 201;
/** Whether the resolution was opened or closed by hand. Until then it is open only while one is set. */
let resolutionOpen = null;
/** The slider's bitrate while it is moved but not sent yet, as { mbps, timer, ready }. A refresh leaves it alone. */
let draft = null;
/** The last action's failure and the computer it happened on. It outranks a sharing service's own error until the next action. */
let actionError = null;
let lastState = null;
/** Actions still running, by computer and control. A remote computer can take several seconds to answer. */
const inFlight = new Map();
let copied = false;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function formatRate(bitsPerSecond) {
  const mbps = (Number(bitsPerSecond) || 0) / 1e6;
  if (mbps <= 0) return "0 Mbps";
  return mbps < 1 ? `${Math.round(mbps * 1000)} kbps` : `${mbps >= 100 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60) % 60).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${mm}:${String(s % 60).padStart(2, "0")}`;
}

function deliveryText(s) {
  if (s.delivery === "transcode") return s.target ? `Converted video, ${s.target}` : "Converted video";
  if (s.delivery === "remux") return "Original video, repackaged for this device";
  return "Original file";
}

/** One control per key: every choice in a group shares one, so a second pick waits for the first. */
function controlOf(action) {
  return [action.type, action.name ?? action.playbackId ?? action.ip].filter(Boolean).join(":");
}

const pendingAction = (control) => inFlight.get(`${lastState?.computer ?? ""}|${control}`);

/** aria-disabled instead of disabled, which would drop keyboard focus. act() ignores the extra clicks. */
function setBusy(node, disabled, busy = disabled) {
  node.setAttribute("aria-disabled", String(disabled));
  node.setAttribute("aria-busy", String(busy));
}

async function act(action) {
  const computer = lastState?.computer ?? "";
  const key = `${computer}|${controlOf(action)}`;
  if (inFlight.has(key)) return false;
  inFlight.set(key, action);
  actionError = null;
  if (lastState) render(lastState);
  let result;
  try {
    result = await api.act(action, computer);
  } catch (err) {
    result = { ok: false, message: err?.message };
  }
  const state = await api.getState().catch(() => lastState);
  inFlight.delete(key);
  if (!result.ok) actionError = { computer, text: result.message || "That did not work." };
  if (state) render(state);
  sendDraft();
  return result.ok;
}

function button(label, action, name) {
  const btn = el("button", "sp-action", label);
  btn.type = "button";
  if (name) btn.setAttribute("aria-label", `${label} ${name}`);
  btn.addEventListener("click", () => void act(action));
  return btn;
}

function createStreamRow(s) {
  const row = el("article", "sp-row sp-stream");
  const poster = el("img", "sp-poster");
  poster.alt = "";
  poster.hidden = true;
  const body = el("div", "sp-stream-body");
  const top = el("div", "sp-row-top");
  const title = el("div", "sp-title");
  top.append(title);
  const stop = s.playbackId ? button("Stop", { type: "stop-stream", playbackId: s.playbackId }, s.title) : null;
  if (stop) top.append(stop);
  const sub = el("div", "sp-sub");
  const specs = el("dl", "sp-specs");
  const values = {};
  // A converted stream's own size and HDR are not known here, so these describe the original movie.
  for (const [key, label] of [["resolution", "Movie"], ["hdr", "HDR"], ["rate", "Sending"]]) {
    const cell = el("div");
    values[key] = el("dd");
    cell.append(el("dt", "", label), values[key]);
    specs.append(cell);
  }
  const delivery = el("div", "sp-delivery");
  const progress = el("div", "sp-progress");
  const fill = el("span");
  progress.append(fill);
  body.append(top, sub, specs, delivery, progress);
  row.append(poster, body);
  row._parts = { poster, stop, title, sub, values, delivery, progress, fill };
  return row;
}

function updateStreamRow(row, s) {
  const p = row._parts;
  const hasTime = s.durationSec > 0 && typeof s.positionSec === "number";
  if (p.stop) setBusy(p.stop, Boolean(pendingAction(`stop-stream:${s.playbackId}`)));
  if (s.poster && p.poster.src !== s.poster) p.poster.src = s.poster;
  p.poster.hidden = !s.poster;
  setText(p.title, s.title);
  setText(p.sub, [s.device, s.status, hasTime ? `${formatClock(s.positionSec)} of ${formatClock(s.durationSec)}` : ""].filter(Boolean).join(" · "));
  setText(p.values.resolution, s.resolution || "Unknown");
  setText(p.values.hdr, s.hdr || (s.resolution ? "No" : "Unknown"));
  setText(p.values.rate, formatRate(s.bitsPerSecond));
  setText(p.delivery, deliveryText(s));
  p.progress.hidden = !hasTime;
  if (hasTime) p.fill.style.width = `${Math.min(100, Math.max(0, (s.positionSec / s.durationSec) * 100))}%`;
}

function createPendingRow(tv) {
  const row = el("article", "sp-row");
  const actions = el("div", "sp-row-actions");
  row._buttons = [["Allow once", "allow-once"], ["Always allow", "remember"], ["Block", "block"]].map(([label, decision]) => {
    const btn = button(label, { type: "answer-tv", ip: tv.ip, decision }, tv.name);
    btn._decision = decision;
    return btn;
  });
  actions.append(...row._buttons);
  row.append(el("div", "sp-title", `${tv.name} wants to connect`), el("div", "sp-sub", tv.ip), actions);
  return row;
}

function updatePendingRow(row, tv) {
  const pending = pendingAction(`answer-tv:${tv.ip}`);
  for (const btn of row._buttons) setBusy(btn, Boolean(pending), pending?.decision === btn._decision);
}

/**
 * One tab stop for the group. The arrows only move focus, and Space or Enter picks:
 * a pick can take seconds on another computer, so passing over a choice must not send it.
 */
function initRadioGroup(group) {
  group.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const radios = [...group.children];
    const at = radios.indexOf(document.activeElement);
    if (!step || at < 0) return;
    event.preventDefault();
    const next = radios[(at + step + radios.length) % radios.length];
    for (const radio of radios) radio.tabIndex = radio === next ? 0 : -1;
    next.focus();
  });
}

/** Choices are { key, label, action }, or { key, label, pick } when picking does more than send an action. */
function renderRadios(group, choices, selected, pending) {
  syncRows(group, choices, (c) => c.key, (choice) => {
    const btn = el("button", "sp-choice", choice.label);
    btn.type = "button";
    btn.setAttribute("role", "radio");
    btn.addEventListener("click", () => {
      if (btn.getAttribute("aria-disabled") === "true") return;
      const { pick, action } = btn._choice;
      if (pick) pick();
      else if (btn.getAttribute("aria-checked") !== "true") void act(action);
    });
    return btn;
  }, (btn, choice) => {
    btn._choice = choice; // A limit's action carries the other half of the current limit, which can change.
    btn.setAttribute("aria-checked", String(choice.key === selected));
    setBusy(btn, Boolean(pending), Boolean(pending) && choice.key === selected);
  });
  const radios = [...group.children];
  const stop = radios.find((r) => r === document.activeElement) || radios.find((r) => r.getAttribute("aria-checked") === "true") || radios[0];
  for (const radio of radios) radio.tabIndex = radio === stop ? 0 : -1;
}

function dropDraft() {
  clearTimeout(draft?.timer);
  draft = null;
}

const setLimit = (maxBitrateMbps, maxResolution) => void act({ type: "set-limit", maxBitrateMbps, maxResolution });

/** Sends where the slider was left. While an earlier change is on its way it waits, and act() calls this again. */
function sendDraft() {
  if (!draft?.ready || pendingAction("set-limit")) return;
  const { mbps } = draft;
  dropDraft();
  if (mbps === lastState.limit.maxBitrateMbps) render(lastState);
  else setLimit(mbps, lastState.limit.maxResolution);
}

function renderLimit(limit) {
  const pending = pendingAction("set-limit");
  const { maxBitrateMbps, maxResolution } = pending ?? limit;
  const mbps = draft?.mbps ?? maxBitrateMbps;
  const slider = $("limitSlider");
  const text = mbps ? `${mbps} Mbps` : "Original";
  if (!draft) slider.value = String(mbps || SLIDER_ORIGINAL);
  setText($("limitValue"), text);
  slider.setAttribute("aria-valuetext", text);
  slider.setAttribute("aria-busy", String(Boolean(pending)));

  // The lesser choice, so it stays folded unless one is set or it is opened.
  const open = resolutionOpen ?? maxResolution > 0;
  $("limitResolutionToggle").setAttribute("aria-expanded", String(open));
  $("limitResolutionChoices").hidden = !open;
  renderRadios($("limitResolutionChoices"), LIMIT_RESOLUTIONS.map(([value, label]) => ({
    key: String(value), label,
    pick: () => {
      if (value === maxResolution) return;
      dropDraft(); // It goes along with this.
      setLimit(mbps, value);
    },
  })), String(maxResolution), pending);
}

$("limitSlider").addEventListener("input", () => {
  if (!lastState) return;
  dropDraft();
  const value = Number($("limitSlider").value);
  draft = { mbps: value >= SLIDER_ORIGINAL ? 0 : value };
  render(lastState);
});
$("limitSlider").addEventListener("change", () => {
  if (!draft) return;
  clearTimeout(draft.timer);
  draft.timer = setTimeout(() => {
    draft.ready = true;
    sendDraft();
  }, SLIDER_SETTLE_MS);
});
$("limitResolutionToggle").addEventListener("click", () => {
  resolutionOpen = $("limitResolutionToggle").getAttribute("aria-expanded") !== "true";
  if (lastState) render(lastState);
});

function statusText(host) {
  if (host.online) return "Online";
  if (!host.lastSeenAt) return "Not reachable";
  const seen = new Date(host.lastSeenAt);
  const date = seen.toDateString() === new Date().toDateString() ? "" : `${seen.toLocaleDateString(undefined, { month: "short", day: "numeric" })} `;
  return `Not reachable, last seen ${date}${seen.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
}

function healthText({ health, streams }) {
  if (!health || (!streams.length && !health.driveBitsPerSecond)) return "";
  const conversions = health.conversions ? ` · ${health.conversions} of ${health.maxConversions} conversions in use` : "";
  return `Reading from Drive ${formatRate(health.driveBitsPerSecond)}${conversions}`;
}

/** A host's controls fold away at the end of the panel. This Mac's own are always open, at the top. */
function renderSettings(state) {
  const settings = $("settings");
  const local = !state.host;
  settings.hidden = !local && !state.host.online;
  if (settings.classList.contains("is-local") !== local) {
    settings.classList.toggle("is-local", local);
    (local ? $("pending") : $("bottom")).before(settings);
  }
  $("settingsToggle").hidden = local;
  $("settingsBody").hidden = !local && $("settingsToggle").getAttribute("aria-expanded") !== "true";

  const shown = {};
  for (const node of switches) {
    const name = node.dataset.switch;
    const pending = pendingAction(`switch:${name}`);
    const on = shown[name] = pending ? pending.on : state.switches[name].on;
    node.setAttribute("aria-checked", String(on));
    setBusy(node, Boolean(pending) || state.switches[name].busy);
    const code = name === "tv" && on && state.pairingCode;
    setText(node.querySelector("[data-hint]"), code ? `Pairing code ${state.pairingCode}` : HINTS[name]);
  }
  const code = shown.tv && state.pairingCode ? `, code ${state.pairingCode}` : "";
  setText($("settingsSummary"), `Browser ${shown.browser ? "on" : "off"}, TV ${shown.tv ? "on" : "off"}${code}`);

  $("limit").hidden = !state.limit;
  $("limitMissing").hidden = local || Boolean(state.limit);
  if (state.limit) renderLimit(state.limit);
  else dropDraft();
  setText($("limitNote"), `Also for browsers set to Auto. ${local ? "This Mac" : "The host"} converts movies above it, one at a time.`);
  $("copyLink").hidden = !state.publicUrl;
  setText($("copyLink"), copied ? "Copied" : "Copy browser link");
  setBusy($("copyLink"), Boolean(pendingAction("copy-link")));
}

/** Keeps existing rows in place, so a refresh never drops focus or a click. */
function syncRows(list, items, keyOf, create, update) {
  const old = new Map([...list.children].filter((n) => n.dataset.key).map((n) => [n.dataset.key, n]));
  const rows = items.map((item) => {
    const key = keyOf(item);
    const row = old.get(key) || create(item);
    row.dataset.key = key;
    update?.(row, item);
    return row;
  });
  for (const node of [...list.children]) if (!rows.includes(node)) node.remove();
  rows.forEach((row, i) => {
    if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
  });
}

function render(state) {
  // A slider being moved or a "Copied" belongs to the computer it was made on.
  if (lastState && lastState.computer !== state.computer) {
    copied = false;
    dropDraft();
  }
  lastState = state;
  const { host } = state;
  const offline = Boolean(host) && !host.online;
  setText($("title"), host?.name || "Sharing");
  $("status").hidden = !host;
  $("status").classList.toggle("is-online", !offline);
  setText($("status"), host ? statusText(host) : "");
  setText($("totalRate"), state.streams.length ? formatRate(state.bitsPerSecond) : "");

  const choosing = pendingAction("choose-computer");
  $("computers").hidden = !state.computers.length;
  renderRadios($("computers"), state.computers.map((c) => ({ key: c.id, label: c.name, action: { type: "choose-computer", id: c.id } })),
    choosing?.id ?? state.computer, choosing);

  $("offline").hidden = !offline;
  setBusy($("forgetHost"), Boolean(pendingAction("forget-host")));

  $("pending").hidden = offline || !state.pending.length;
  syncRows($("pending"), state.pending, (tv) => tv.ip, createPendingRow, updatePendingRow);
  $("streams").hidden = offline;
  if (state.streams.length) {
    syncRows($("streams"), state.streams, (s) => s.id, createStreamRow, updateStreamRow);
  } else if (!$("streams").querySelector(".sp-empty")) {
    $("streams").replaceChildren(el("p", "sp-empty", "Nobody is watching right now."));
  }
  const health = offline ? "" : healthText(state);
  $("health").hidden = !health;
  setText($("health"), health);

  renderSettings(state);

  const failed = actionError?.computer === state.computer ? actionError.text : "";
  const error = failed || Object.values(state.switches).map((s) => s.error).find(Boolean) || "";
  $("error").hidden = !error;
  setText($("error"), error);
  // These act on this Mac, which would be easy to misread under a host's name.
  setText($("openSharing"), host ? "This Mac's sharing" : "Sharing settings");
  fitHeight();
}

function fitHeight() {
  api.setHeight($("panel").scrollHeight);
}

async function copyLink() {
  copied = await act({ type: "copy-link" });
  if (!copied) return;
  render(lastState);
  setTimeout(() => {
    copied = false;
    render(lastState);
  }, COPIED_MS);
}

for (const node of switches) {
  node.addEventListener("click", () => {
    const name = node.dataset.switch;
    if (lastState && !lastState.switches[name].busy) void act({ type: "switch", name, on: !lastState.switches[name].on });
  });
}
for (const node of document.querySelectorAll("[data-action]")) {
  const type = node.dataset.action;
  node.addEventListener("click", () => void (type === "copy-link" ? copyLink() : act({ type })));
}
for (const id of ["computers", "limitResolutionChoices"]) initRadioGroup($(id));

$("settingsToggle").addEventListener("click", () => {
  const open = $("settingsToggle").getAttribute("aria-expanded") !== "true";
  $("settingsToggle").setAttribute("aria-expanded", String(open));
  $("settingsBody").hidden = !open;
  fitHeight();
  if (open) $("panel").scrollTop = $("panel").scrollHeight; // In a full panel they would otherwise open out of sight.
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Tab" || event.key.startsWith("Arrow")) document.body.classList.add("keyboard-nav");
});
document.addEventListener("pointerdown", () => document.body.classList.remove("keyboard-nav"));

api.onState(render);
void api.getState().then(render);
})();
