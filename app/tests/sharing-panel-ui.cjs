/** The menu bar sharing panel's page: the real HTML and script on a small hand-made DOM. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const renderer = path.join(__dirname, "../src/renderer");
const HTML = fs.readFileSync(path.join(renderer, "sharing-panel.html"), "utf8");
const SOURCE = fs.readFileSync(path.join(renderer, "sharing-panel.js"), "utf8");

function makeDocument() {
  const document = { activeElement: null, listeners: {} };
  class Node {
    constructor(tag) {
      Object.assign(this, { tag, id: "", hidden: false, children: [], parent: null, attributes: {}, dataset: {}, style: {}, listeners: {}, className: "", text: "", value: "", scrollHeight: 300 });
      const names = () => this.className.split(" ").filter(Boolean);
      this.classList = {
        contains: (name) => names().includes(name),
        toggle: (name, on) => { this.className = [...names().filter((n) => n !== name), ...(on ? [name] : [])].join(" "); },
        add: (name) => this.classList.toggle(name, true), remove: (name) => this.classList.toggle(name, false),
      };
    }
    get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
    set textContent(text) { this.replaceChildren(); this.text = text; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    insertBefore(node, next) {
      node.remove();
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
      node.parent = this;
    }
    append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
    before(node) { this.parent.insertBefore(node, this); }
    remove() {
      if (!this.parent) return;
      if (this.contains(document.activeElement)) document.activeElement = null; // A detached node loses focus.
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    }
    replaceChildren(...nodes) { for (const node of [...this.children]) node.remove(); this.text = ""; this.append(...nodes); }
    contains(node) { return Boolean(node) && (node === this || this.contains(node.parent)); }
    all() { return this.children.flatMap((c) => [c, ...c.all()]); }
    querySelectorAll(selector) {
      const data = /^\[data-(\w+)\]$/.exec(selector)?.[1];
      return this.all().filter((n) => (data ? data in n.dataset : n.classList.contains(selector.slice(1))));
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    fire(type, event = {}) {
      const full = { preventDefault() {}, ...event };
      for (let n = this; n; n = n.parent) for (const fn of n.listeners[type] ?? []) fn(full);
    }
    focus() {
      const from = document.activeElement;
      document.activeElement = this;
      if (from && from !== this) from.fire("focusout", { relatedTarget: this });
    }
    blur() { document.activeElement = null; this.fire("focusout", { relatedTarget: null }); }
    select() {}
    click() { if (this.tag === "button") this.focus(); this.fire("click"); }
  }
  const root = new Node("root");
  let at = root;
  for (const [, close, tag, attrs, text] of HTML.replace(/<!--.*?-->|<!DOCTYPE[^>]*>/gs, "").matchAll(/<(\/?)(\w+)([^>]*)>([^<]*)/g)) {
    if (close) at = at.parent;
    else {
      const node = new Node(tag);
      for (const [, name, value = ""] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        node.attributes[name] = value;
        if (name === "id") node.id = value;
        if (name === "class") node.className = value;
        if (name === "hidden") node.hidden = true;
        if (name.startsWith("data-")) node.dataset[name.slice(5)] = value;
      }
      at.append(node);
      if (!["meta", "link", "input"].includes(tag)) at = node;
      node.text = text.trim();
    }
  }
  return Object.assign(document, {
    body: root.all().find((n) => n.tag === "body"),
    createElement: (tag) => new Node(tag),
    getElementById: (id) => root.all().find((n) => n.id === id) ?? null,
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    addEventListener: (type, fn) => { document.listeners[type] = fn; },
  });
}

const OFF = { on: false, busy: false };
const ON = { on: true, busy: false };
const STREAM = { id: "s1", source: "browser", title: "Test Movie", device: "Browser", status: "Playing", delivery: "direct", bitsPerSecond: 8e6, playbackId: "p1" };
const local = (over) => ({ computers: [], computer: "", switches: { browser: OFF, tv: OFF, dlna: OFF }, pending: [], streams: [], bitsPerSecond: 0, ...over });
const hosted = (over) => local({
  computer: "pc", host: { name: "TEST-PC", online: true }, switches: { browser: ON, tv: ON, dlna: OFF }, pairingCode: "123456",
  limit: { maxBitrateMbps: 0, maxResolution: 0 }, quality: "original", publicUrl: "https://example.invalid", ...over,
});
const settle = () => new Promise(setImmediate);

async function open(state) {
  const document = makeDocument();
  const env = { state, sent: [], heights: [], timers: [], answer: async () => ({ ok: true }) };
  const lumexPanel = {
    getState: async () => env.state,
    act: (action, computer) => { env.sent.push([{ ...action }, computer]); return env.answer(action); },
    setHeight: (height) => env.heights.push(height),
    onState: (cb) => { env.push = (next) => { env.state = next; cb(next); }; },
  };
  vm.runInNewContext(SOURCE, { window: { lumexPanel }, document, setTimeout: (fn) => env.timers.push(fn) });
  await settle();
  const $ = document.getElementById;
  const radio = (group, label) => $(group).children.find((n) => n.textContent === label);
  const checked = (group) => $(group).children.filter((n) => n.getAttribute("aria-checked") === "true").map((n) => n.textContent);
  const hidden = (...ids) => ids.map((id) => $(id).hidden);
  const type = (value) => { $("customMbps").value = value; $("customMbps").fire("input"); };
  return { document, env, $, radio, checked, hidden, type };
}

test("an online host shows its name, streams with posters, health, and folded settings", async () => {
  const { document, env, $, hidden } = await open(hosted({
    streams: [STREAM], bitsPerSecond: 8e6, health: { driveBitsPerSecond: 42e6, conversions: 1, maxConversions: 1 },
  }));
  assert.deepEqual([$("title").textContent, $("status").textContent, $("totalRate").textContent], ["TEST-PC", "Online", "8.0 Mbps"]);
  assert.equal($("health").textContent, "Reading from Drive 42.0 Mbps · 1 of 1 conversions in use");
  const { poster } = $("streams").children[0]._parts;
  assert.equal(poster.hidden, true, "no empty frame while a poster loads");
  env.push({ ...env.state, streams: [{ ...STREAM, poster: "data:image/jpeg;base64,AA" }] });
  assert.deepEqual([poster.hidden, poster.src], [false, "data:image/jpeg;base64,AA"]);
  assert.equal($("openSharing").textContent, "This Mac's sharing");
  assert.deepEqual(hidden("computers", "offline", "pending", "streams", "settings", "settingsToggle", "settingsBody"), [true, true, true, false, false, false, true]);
  assert.equal($("settingsSummary").textContent, "Browser on, TV on, code 123456");

  $("panel").scrollHeight = 600;
  $("settingsToggle").click();
  assert.deepEqual([$("settingsBody").hidden, env.heights.at(-1)], [false, 600], "the window grows with the settings");

  const stop = $("streams").children[0]._parts.stop;
  stop.focus();
  env.push(hosted({ streams: [{ ...STREAM, id: "s0", playbackId: "p0" }, STREAM], health: { driveBitsPerSecond: 0, conversions: 0, maxConversions: 1 } }));
  assert.equal(document.activeElement, stop, "a new stream does not move focus");
  assert.equal($("health").textContent, "Reading from Drive 0 Mbps");
  env.push(hosted({ health: { driveBitsPerSecond: 0, conversions: 0, maxConversions: 1 } }));
  assert.deepEqual([$("health").hidden, $("streams").textContent, $("settingsBody").hidden], [true, "Nobody is watching right now.", false]);
});

test("an offline host keeps what works without it, and can be swapped for this Mac", async () => {
  const seen = new Date();
  const time = (d) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const offline = (lastSeenAt) => hosted({ host: { name: "TEST-PC", online: false, lastSeenAt }, switches: local().switches, limit: undefined });
  const { env, $, hidden } = await open(offline(seen.getTime()));
  assert.equal($("status").textContent, `Not reachable, last seen ${time(seen)}`);
  assert.deepEqual(hidden("offline", "streams", "health", "settings", "quality"), [false, true, true, true, false]);
  env.push(offline(new Date(2020, 0, 5, 14, 32).getTime()));
  assert.match($("status").textContent, /last seen .*5.* /);
  env.push(offline());
  assert.equal($("status").textContent, "Not reachable");
  $("forgetHost").click();
  assert.deepEqual(env.sent, [[{ type: "forget-host" }, "pc"]]);
});

test("without a host the panel is about this Mac, with its switches open at the top", async () => {
  const { env, $, hidden } = await open(local());
  assert.deepEqual([$("title").textContent, $("openSharing").textContent], ["Sharing", "Sharing settings"]);
  assert.deepEqual(hidden("status", "settingsToggle", "settingsBody", "limit", "copyLink", "quality"), [true, true, false, true, true, true]);
  const order = () => $("panel").children.map((n) => n.id).filter((id) => ["settings", "streams", "bottom"].includes(id));
  assert.deepEqual(order(), ["settings", "streams", "bottom"]);
  env.push(hosted());
  assert.deepEqual([order(), $("settingsBody").hidden], [["streams", "settings", "bottom"], true]);
});

test("the limit matches a preset or gets its own entry, and a change stays busy until the host answers", async () => {
  const { env, $, radio, checked } = await open(hosted({ limit: { maxBitrateMbps: 8, maxResolution: 720 } }));
  assert.deepEqual([checked("limitChoices"), $("limitChoices").children.length], [["720p"], 5]);
  env.push(hosted({ limit: { maxBitrateMbps: 25, maxResolution: 1080 } }));
  assert.deepEqual([checked("limitChoices"), $("limitChoices").children.length], [["25 Mbps, 1080p"], 6]);

  let answer;
  env.answer = () => new Promise((resolve) => { answer = resolve; });
  radio("limitChoices", "1080p").click();
  radio("limitChoices", "Off").click();
  env.push(env.state);
  assert.deepEqual(env.sent, [[{ type: "set-limit", maxBitrateMbps: 15, maxResolution: 1080 }, "pc"]], "a second pick waits");
  assert.deepEqual([checked("limitChoices"), radio("limitChoices", "1080p").getAttribute("aria-busy")], [["1080p"], "true"]);
  answer({ ok: false, message: "TEST-PC did not answer." });
  await settle();
  assert.deepEqual([checked("limitChoices"), $("error").hidden, $("error").textContent], [["25 Mbps, 1080p"], false, "TEST-PC did not answer."]);
  assert.equal(radio("limitChoices", "1080p").getAttribute("aria-disabled"), "false");
  env.push(hosted({ computer: "nas" }));
  assert.equal($("error").hidden, true, "the error belongs to the other computer");
});

test("a custom quality survives refreshes while typed, and is sent on Enter or when leaving", async () => {
  const { document, env, $, radio, checked, hidden, type } = await open(hosted());
  assert.deepEqual([$("qualityToggle").textContent, ...hidden("quality", "qualityBody")], ["Quality on this Mac", false, true], "only the title until it is opened");
  $("qualityToggle").click();
  env.push(hosted());
  assert.equal($("qualityBody").hidden, false, "a refresh does not fold it");
  radio("qualityChoices", "Custom").click();
  assert.deepEqual([$("customMbps").value, document.activeElement, env.sent], ["20", $("customMbps"), []]);
  type("3");
  env.push(hosted());
  assert.deepEqual([$("customMbps").value, document.activeElement, hidden("customField"), checked("qualityChoices")], ["3", $("customMbps"), [false], ["Custom"]]);

  radio("qualityChoices", "1080p").click();
  assert.deepEqual(env.sent.splice(0), [[{ type: "set-quality", quality: "1080p" }, "pc"]], "another choice replaces the typed number");
  await settle();
  radio("qualityChoices", "Custom").click();
  type("35");
  env.answer = async () => { env.state = hosted({ quality: "35mbps" }); return { ok: true }; };
  $("customMbps").fire("keydown", { key: "Enter" });
  await settle();
  $("customMbps").blur();
  assert.deepEqual(env.sent.splice(0), [[{ type: "set-quality", quality: "35mbps" }, "pc"]], "Enter and leaving send it once");
  assert.deepEqual([checked("qualityChoices"), $("customMbps").value], [["Custom"], "35"]);

  type("500");
  env.answer = async () => { throw new Error("No answer."); };
  $("customMbps").blur();
  assert.equal(env.sent[0][0].quality, "100mbps");
  await settle();
  assert.deepEqual([$("customMbps").value, $("error").textContent], ["35", "No answer."]);
});

test("the other controls send their action for the computer shown", async () => {
  const { document, env, $, radio } = await open(hosted({ computers: [{ id: "pc", name: "TEST-PC" }, { id: "nas", name: "TEST-NAS" }], pending: [{ ip: "192.0.2.7", name: "Test TV" }] }));
  const take = async () => { await settle(); return env.sent.splice(0).map(([action, computer]) => { assert.equal(computer, "pc"); return action; }); };
  $("pending").children[0]._buttons[1].click();
  assert.deepEqual(await take(), [{ type: "answer-tv", ip: "192.0.2.7", decision: "remember" }]);
  document.querySelectorAll("[data-switch]")[1].click();
  assert.deepEqual(await take(), [{ type: "switch", name: "tv", on: false }]);
  $("copyLink").click();
  assert.deepEqual(await take(), [{ type: "copy-link" }]);
  assert.equal($("copyLink").textContent, "Copied");
  env.timers.pop()();
  assert.equal($("copyLink").textContent, "Copy browser link");

  const [pc, nas] = $("computers").children;
  assert.deepEqual([pc.tabIndex, nas.tabIndex], [0, -1]);
  pc.focus();
  pc.fire("keydown", { key: "ArrowRight" });
  env.push(env.state);
  assert.deepEqual([document.activeElement, pc.tabIndex, nas.tabIndex, await take()], [nas, -1, 0, []], "arrows move focus only");
  radio("computers", "TEST-NAS").click();
  assert.deepEqual(await take(), [{ type: "choose-computer", id: "nas" }]);
});
