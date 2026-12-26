/** The macOS menu bar panel: sharing switches, TVs asking to connect, and who is watching what. */
(() => {
"use strict";

const api = window.lumexPanel;
const $ = (id) => document.getElementById(id);
const switches = [...document.querySelectorAll("[data-switch]")];
const HINTS = Object.fromEntries(switches.map((el) => [el.dataset.switch, el.querySelector("[data-hint]").textContent]));
/** The last action's failure. It outranks a sharing service's own error until the next action. */
let actionError = "";
let lastState = null;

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

async function act(action) {
  actionError = "";
  try {
    const result = await api.act(action, lastState?.computer ?? "");
    if (!result.ok) actionError = result.message || "That did not work.";
  } catch (err) {
    actionError = err?.message || "That did not work.";
  }
  render(await api.getState());
}

function button(label, action, name) {
  const btn = el("button", "sp-action", label);
  btn.type = "button";
  if (name) btn.setAttribute("aria-label", `${label} ${name}`);
  btn.addEventListener("click", () => void act(action));
  return btn;
}

function createStreamRow(s) {
  const row = el("article", "sp-row");
  const top = el("div", "sp-row-top");
  const title = el("div", "sp-title");
  top.append(title);
  if (s.playbackId) top.append(button("Stop", { type: "stop-stream", playbackId: s.playbackId }, s.title));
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
  row.append(top, sub, specs, delivery, progress);
  row._parts = { title, sub, values, delivery, progress, fill };
  return row;
}

function updateStreamRow(row, s) {
  const p = row._parts;
  const hasTime = s.durationSec > 0 && typeof s.positionSec === "number";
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
  for (const [label, decision] of [["Allow once", "allow-once"], ["Always allow", "remember"], ["Block", "block"]]) {
    actions.append(button(label, { type: "answer-tv", ip: tv.ip, decision }, tv.name));
  }
  row.append(el("div", "sp-title", `${tv.name} wants to connect`), el("div", "sp-sub", tv.ip), actions);
  return row;
}

function createComputer(computer) {
  const btn = el("button", "sp-computer", computer.name);
  btn.type = "button";
  btn.setAttribute("role", "radio");
  btn.addEventListener("click", () => void act({ type: "choose-computer", id: computer.id }));
  return btn;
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
  if (rows.length !== list.children.length || rows.some((row, i) => list.children[i] !== row)) list.replaceChildren(...rows);
}

function render(state) {
  // An error belongs to the computer it happened on.
  if (lastState && lastState.computer !== state.computer && state.computers.some((c) => c.id === lastState.computer)) actionError = "";
  lastState = state;
  $("computers").hidden = !state.computers.length;
  syncRows($("computers"), [{ id: "", name: "This Mac" }, ...state.computers], (c) => `computer:${c.id}`, createComputer,
    (btn, c) => btn.setAttribute("aria-checked", String(c.id === state.computer)));
  for (const node of switches) {
    const name = node.dataset.switch;
    const { on, busy } = state.switches[name];
    node.setAttribute("aria-checked", String(on));
    node.disabled = busy;
    const code = name === "tv" && on && state.pairingCode;
    setText(node.querySelector("[data-hint]"), code ? `Pairing code ${state.pairingCode}` : HINTS[name]);
  }
  const error = actionError || Object.values(state.switches).map((s) => s.error).find(Boolean) || "";
  $("error").hidden = !error;
  setText($("error"), error);

  $("pending").hidden = !state.pending.length;
  syncRows($("pending"), state.pending, (tv) => tv.ip, createPendingRow);
  if (state.streams.length) {
    syncRows($("streams"), state.streams, (s) => s.id, createStreamRow, updateStreamRow);
  } else if (!$("streams").querySelector(".sp-empty")) {
    $("streams").replaceChildren(el("p", "sp-empty", "Nobody is watching right now."));
  }
  setText($("totalRate"), state.streams.length ? formatRate(state.bitsPerSecond) : "");
  // These act on this computer, which would be easy to misread under another one's name.
  for (const name of ["open-sharing", "quit"]) document.querySelector(`[data-action="${name}"]`).hidden = Boolean(state.computer);
  api.setHeight($("panel").scrollHeight);
}

for (const node of switches) {
  node.addEventListener("click", () => {
    const name = node.dataset.switch;
    if (lastState) void act({ type: "switch", name, on: !lastState.switches[name].on });
  });
}
for (const node of document.querySelectorAll("[data-action]")) {
  node.addEventListener("click", () => void act({ type: node.dataset.action }));
}
document.addEventListener("keydown", (event) => {
  if (event.key === "Tab") document.body.classList.add("keyboard-nav");
});
document.addEventListener("pointerdown", () => document.body.classList.remove("keyboard-nav"));

api.onState(render);
void api.getState().then(render);
})();
