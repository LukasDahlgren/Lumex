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
const local = (over) => ({
  computers: [], computer: "", switches: { browser: OFF, tv: OFF, dlna: OFF }, pending: [], streams: [], transfers: [], bitsPerSecond: 0,
  home: OFF, away: OFF, awayKind: "tailscale", ...over,
});
const hosted = (over) => local({
  computers: [{ id: "pc", name: "TEST-PC", online: true }, { id: "", name: "This Mac" }],
  computer: "pc", host: { name: "TEST-PC", online: true }, switches: { browser: ON, tv: OFF, dlna: ON },
  home: OFF, away: ON, awayKind: "domain",
  limit: { maxBitrateMbps: 0, maxResolution: 0 }, publicUrl: "https://example.invalid", ...over,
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
  vm.runInNewContext(SOURCE, { window: { lumexPanel }, document, setTimeout: (fn) => env.timers.push(fn), clearTimeout: (id) => { if (id) env.timers[id - 1] = null; } });
  await settle();
  const $ = document.getElementById;
  const radio = (group, label) => $(group).children.find((n) => n.textContent === label);
  const checked = (group) => $(group).children.filter((n) => n.getAttribute("aria-checked") === "true").map((n) => n.textContent);
  const hidden = (...ids) => ids.map((id) => $(id).hidden);
  /** Moves the slider without letting go; `release` lets go and waits until it is sent. */
  const drag = (value) => { $("limitSlider").value = String(value); $("limitSlider").fire("input"); };
  const release = () => { $("limitSlider").fire("change"); for (const fn of env.timers.splice(0)) fn?.(); };
  const slider = () => [$("limitSlider").value, $("limitValue").textContent];
  return { document, env, $, radio, checked, hidden, drag, release, slider };
}

test("an online host shows the Sharing page ways to watch, streams with posters, and health", async () => {
  const { document, env, $, hidden } = await open(hosted({
    streams: [STREAM], bitsPerSecond: 8e6, health: { driveBitsPerSecond: 42e6, conversions: 1, maxConversions: 1 },
  }));
  assert.deepEqual([hidden("headRow"), $("streamsMeta").textContent], [[true], "1 stream · 8.0 Mbps"], "the switcher already names the host");
  assert.equal($("health").textContent, "Reading from Drive 42.0 Mbps · 1 of 1 conversions in use");
  const { poster } = $("streams").children[0]._parts;
  assert.equal(poster.hidden, true, "no empty frame while a poster loads");
  env.push({ ...env.state, streams: [{ ...STREAM, poster: "data:image/jpeg;base64,AA" }] });
  assert.deepEqual([poster.hidden, poster.src], [false, "data:image/jpeg;base64,AA"]);
  assert.equal($("openSharing").textContent, "This Mac's sharing");
  assert.deepEqual(
    hidden("computers", "offline", "transfers", "pending", "streamsSection", "streamsHead", "browserSection", "copyLink", "settings", "homeSwitch", "awaySwitch", "browserSwitch"),
    [false, true, true, true, false, false, false, false, false, false, false, true],
  );
  assert.equal($("homeSwitch").querySelector("[data-hint]").textContent, "Your Wi-Fi");
  assert.equal($("awaySwitch").querySelector("[data-hint]").textContent, "Your domain");
  const inside = (id, name) => $(id).querySelectorAll("[data-switch]").some((n) => n.dataset.switch === name);
  assert.deepEqual(["home", "away", "browser", "dlna"].map((name) => [inside("browserSection", name), inside("settings", name)]), [[true, false], [true, false], [true, false], [false, true]]);
  assert.equal($("limit").hidden, false, "the TV limit is in view while TVs are on");

  const stop = $("streams").children[0]._parts.stop;
  stop.focus();
  env.push(hosted({ streams: [{ ...STREAM, id: "s0", playbackId: "p0" }, STREAM], health: { driveBitsPerSecond: 0, conversions: 0, maxConversions: 1 } }));
  assert.equal(document.activeElement, stop, "a new stream does not move focus");
  assert.equal($("health").textContent, "Reading from Drive 0 Mbps");
  env.push(hosted({ health: { driveBitsPerSecond: 0, conversions: 0, maxConversions: 1 } }));
  assert.deepEqual([$("health").hidden, $("streamsHead").hidden, $("streams").textContent], [true, true, "Nobody is watching right now."]);
});

test("an older host still shows one Browser streaming switch", async () => {
  const older = hosted({ home: undefined, away: undefined, awayKind: undefined });
  delete older.home;
  delete older.away;
  delete older.awayKind;
  const { $, hidden } = await open(older);
  assert.deepEqual(hidden("homeSwitch", "awaySwitch", "browserSwitch"), [true, true, false]);
  assert.equal($("browserSwitch").querySelector("[data-hint]").textContent, "Watch from any browser");
});

test("an offline host keeps transfers visible and lets you switch to This Mac or forget it", async () => {
  const seen = new Date();
  const time = (d) => d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const offline = (lastSeenAt, over = {}) => hosted({
    computers: [{ id: "pc", name: "TEST-PC", online: false }, { id: "", name: "This Mac" }],
    host: { name: "TEST-PC", online: false, lastSeenAt },
    switches: local().switches,
    limit: undefined,
    ...over,
  });
  const { env, $, hidden } = await open(offline(seen.getTime(), {
    transfers: [{ id: "t1", title: "Dune", kind: "Upload", status: "running", percent: 42, bytesPerSecond: 10 * 1024 * 1024, etaSec: 125 }],
  }));
  assert.equal($("status").textContent, `Not reachable, last seen ${time(seen)}`);
  assert.equal($("offlineMessage").textContent, "Lumex isn't answering on TEST-PC. It may be off or asleep.");
  assert.deepEqual(hidden("offline", "headRow", "status", "transfers", "browserSection", "streamsSection", "health", "settings"), [false, false, false, false, true, true, true, true]);
  assert.equal($("transfersMeta").textContent, "1 active · 10.0 MB/s");
  assert.equal($("transfersList").children[0]._parts.stat.textContent, "42%");
  assert.equal($("transfersList").children[0]._parts.meta.textContent, "Upload · 10.0 MB/s · 2m left");
  env.push(offline(new Date(2020, 0, 5, 14, 32).getTime()));
  assert.match($("status").textContent, /last seen .*5.* /);
  env.push(offline());
  assert.equal($("status").textContent, "Not reachable");
  $("switchLocal").click();
  await settle();
  $("forgetHost").click();
  assert.deepEqual(env.sent, [[{ type: "choose-computer", id: "" }, "pc"], [{ type: "forget-host" }, "pc"]]);
});

test("without a host the panel is about this Mac, with the same layout", async () => {
  const { env, $, hidden } = await open(local());
  assert.deepEqual([$("title").textContent, $("openSharing").textContent], ["Sharing", "Sharing settings"]);
  assert.deepEqual(hidden("computers", "headRow", "title", "status", "browserSection", "settings", "limit", "limitMissing", "copyLink"), [true, false, false, true, false, false, true, true, true]);
  env.push(local({ switches: { browser: OFF, tv: OFF, dlna: ON }, limit: { maxBitrateMbps: 20, maxResolution: 1080 } }));
  assert.equal($("limit").hidden, false);
  env.push(local({ limit: { maxBitrateMbps: 20, maxResolution: 0 } }));
  assert.equal($("limit").hidden, true, "no slider without a TV service");
});

test("Away from home says who can connect", async () => {
  const { env, $, radio, checked, hidden } = await open(hosted());
  const hint = () => $("awaySwitch").querySelector("[data-hint]").textContent;
  assert.deepEqual([hidden("accessMode"), hint()], [[true], "Your domain"], "a host that does not report it");
  env.push(hosted({ accessMode: "tailscale" }));
  assert.deepEqual([hidden("accessMode"), checked("accessModeChoices"), hint()], [[false], ["Tailscale only"], "Your domain · Tailscale only"]);
  radio("accessModeChoices", "Public").click();
  assert.equal(hint(), "Your domain · Public");
  assert.deepEqual(env.sent, [[{ type: "set-access-mode", mode: "public" }, "pc"]]);
  await settle();
});

test("At home and Away from home send their own switches", async () => {
  const { env, $ } = await open(local());
  $("homeSwitch").click();
  await settle();
  $("awaySwitch").click();
  await settle();
  assert.deepEqual(env.sent, [[{ type: "switch", name: "home", on: true }, ""], [{ type: "switch", name: "away", on: true }, ""]]);
});

test("transfers section formats paused, queued, remote device, and overflow count", async () => {
  const many = Array.from({ length: 6 }, (_, i) => ({
    id: `t${i}`,
    title: `Movie ${i}`,
    kind: i === 0 ? "URL download" : "Upload",
    status: i === 0 ? "running" : i === 1 ? "paused" : "queued",
    ...(i === 0 ? { percent: 80, bytesPerSecond: 512 * 1024, etaSec: 30, deviceName: "TEST-PC" } : {}),
    ...(i === 1 ? { percent: 25 } : {}),
  }));
  const { $, hidden } = await open(local({ transfers: many }));
  assert.deepEqual(hidden("transfers", "transfersMore"), [false, false]);
  assert.equal($("transfersMeta").textContent, "6 active · 512 KB/s");
  assert.equal($("transfersList").children.length, 5);
  assert.equal($("transfersMore").textContent, "+1 more in Lumex");
  assert.equal($("transfersList").children[0]._parts.meta.textContent, "URL download · TEST-PC · 512 KB/s · 30s left");
  assert.equal($("transfersList").children[1]._parts.stat.textContent, "Paused · 25%");
  assert.equal($("transfersList").children[2]._parts.stat.textContent, "Queued");
});

test("the limit slider matches the app's, and a change keeps the resolution and waits for the host", async () => {
  const { env, $, radio, checked, hidden, drag, release, slider } = await open(hosted());
  const app = fs.readFileSync(path.join(renderer, "index.html"), "utf8").match(/<input id="dlnaMaxBitrateSlider"[^>]*>/)[0];
  for (const name of ["min", "max", "step"]) assert.equal($("limitSlider").getAttribute(name), new RegExp(` ${name}="(\\d+)"`).exec(app)[1]);
  assert.deepEqual([slider(), hidden("limitResolutionChoices")], [["201", "Original"], [true]], "resolution is folded away");
  $("limitResolutionToggle").click();
  assert.deepEqual([checked("limitResolutionChoices"), hidden("limitResolutionChoices")], [["Same as the movie"], [false]]);
  $("limitResolutionToggle").click();
  assert.deepEqual(hidden("limitResolutionChoices"), [true]);
  env.push(hosted({ limit: { maxBitrateMbps: 20, maxResolution: 1080 } }));
  assert.deepEqual([slider(), checked("limitResolutionChoices")], [["20", "20 Mbps"], ["1080p"]]);

  let answer;
  env.answer = () => new Promise((resolve) => { answer = resolve; });
  drag(35);
  env.push(env.state);
  assert.deepEqual([slider(), env.sent], [["35", "35 Mbps"], []], "a refresh does not move it, and nothing is sent until it is let go");
  drag(40);
  release();
  drag(60);
  release();
  assert.deepEqual(env.sent.splice(0), [[{ type: "set-limit", maxBitrateMbps: 40, maxResolution: 1080 }, "pc"]], "a second change waits");
  assert.deepEqual([slider(), $("limitSlider").getAttribute("aria-busy")], [["60", "60 Mbps"], "true"]);
  env.state = hosted({ limit: { maxBitrateMbps: 40, maxResolution: 1080 } });
  answer({ ok: true });
  await settle();
  assert.deepEqual(env.sent.splice(0), [[{ type: "set-limit", maxBitrateMbps: 60, maxResolution: 1080 }, "pc"]], "and follows");
  answer({ ok: false, message: "TEST-PC did not answer." });
  await settle();
  assert.deepEqual([slider(), $("error").textContent], [["40", "40 Mbps"], "TEST-PC did not answer."], "a failed change goes back");

  drag(201);
  radio("limitResolutionChoices", "720p").click();
  release();
  assert.deepEqual(env.sent.splice(0), [[{ type: "set-limit", maxBitrateMbps: 0, maxResolution: 720 }, "pc"]], "one change with both");
  answer({ ok: false });
  await settle();
  drag(90);
  env.push(hosted({ computer: "nas" }));
  release();
  assert.deepEqual([slider(), env.sent, $("error").hidden], [["201", "Original"], [], true], "a move and an error belong to the other computer");
});

test("a host that cannot report its limit says what to update", async () => {
  const { env, $, hidden } = await open(hosted({ limit: undefined }));
  assert.deepEqual(hidden("limit", "limitMissing"), [true, false]);
  env.push(hosted());
  assert.deepEqual(hidden("limit", "limitMissing"), [false, true]);
  assert.match($("limitNote").textContent, /^TVs can't change quality\. The host converts movies above it/);
  env.push(hosted({ limit: undefined, switches: { browser: ON, tv: OFF, dlna: OFF } }));
  assert.deepEqual(hidden("limit", "limitMissing"), [true, true]);
});

test("the other controls send their action for the computer shown", async () => {
  const { document, env, $, radio } = await open(hosted({
    computers: [{ id: "pc", name: "TEST-PC", online: true }, { id: "nas", name: "TEST-NAS", online: true }, { id: "", name: "This Mac" }],
    pending: [{ ip: "192.0.2.7", name: "Test TV" }],
  }));
  const take = async () => { await settle(); return env.sent.splice(0).map(([action, computer]) => { assert.equal(computer, "pc"); return action; }); };
  $("pending").children[0]._buttons[1].click();
  assert.deepEqual(await take(), [{ type: "answer-tv", ip: "192.0.2.7", decision: "remember" }]);
  document.querySelectorAll("[data-switch]").find((n) => n.dataset.switch === "dlna").click();
  assert.deepEqual(await take(), [{ type: "switch", name: "dlna", on: false }]);
  $("copyLink").click();
  assert.deepEqual(await take(), [{ type: "copy-link" }]);
  assert.equal($("copyLink").textContent, "Copied");
  env.timers.pop()();
  assert.equal($("copyLink").textContent, "Copy browser link");

  const [pc, nas, mac] = $("computers").children;
  assert.deepEqual([pc.tabIndex, nas.tabIndex, mac.tabIndex], [0, -1, -1]);
  mac.focus();
  env.push(env.state);
  assert.equal(document.activeElement, mac, "refresh preserves focus on This Mac tab");
  pc.focus();
  pc.fire("keydown", { key: "ArrowRight" });
  env.push(env.state);
  assert.deepEqual([document.activeElement, pc.tabIndex, nas.tabIndex, await take()], [nas, -1, 0, []], "arrows move focus only");
  radio("computers", "TEST-NAS").click();
  assert.deepEqual(await take(), [{ type: "choose-computer", id: "nas" }]);
});
