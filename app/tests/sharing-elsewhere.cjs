/** The Sharing page while another of the owner's computers shares a service that is off on this one. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../src/renderer/app/sharing-elsewhere.js"), "utf8");
const HTML = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");

function makeNode(tag) {
  return {
    tag, className: "", textContent: "", hidden: false, dataset: {}, style: {}, children: [], attributes: {}, listeners: {},
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    contains(node) { return node === this || this.children.some((c) => c.contains(node)); },
    matches(selector) { return selector.split(", ").includes(this.tag); },
  };
}
const textOf = (node) => [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(" | ");

const OFF = { on: false, busy: false };
const ON = { on: true, busy: false };
const pc = (switches, streams = []) => ({
  deviceId: "pc", deviceName: "DESKTOP-PC", switches: { browser: OFF, tv: OFF, dlna: OFF, ...switches }, streams, bitsPerSecond: 0, results: [],
});
const STREAM = {
  id: "browser:1", source: "browser", title: "Dune", device: "Browser", status: "Playing", delivery: "transcode",
  resolution: "4K", hdr: "HDR10", target: "1080p", bitsPerSecond: 8_000_000, positionSec: 60, durationSec: 120,
};

function setup(t) {
  const nodes = new Map();
  const $ = (id) => {
    if (!HTML.includes(`id="${id}"`)) return null;
    if (!nodes.has(id)) nodes.set(id, makeNode("div"));
    return nodes.get(id);
  };
  const env = { hosts: [], off: new Set(["browser", "tv", "dlna"]), now: 1_000_000, fail: false, changes: 0, tick: null };
  const document = { activeElement: null };
  const window = {};
  vm.runInNewContext(SOURCE, {
    window, document, Date: { now: () => env.now },
    setInterval: (fn) => { env.tick = fn; return 1; }, clearInterval: () => { env.tick = null; },
  });
  const elsewhere = window.LumexSharingElsewhere.init({
    $, setArt() {}, formatRate: (v) => `${v / 1e6} Mbps`, formatClock: String,
    el: (tag, className, text) => Object.assign(makeNode(tag), { className, textContent: text ?? "" }),
    lumex: { getRemoteSharing: async () => { if (env.fail) throw new Error("offline"); return env.hosts; } },
    isOff: (name) => env.off.has(name),
    onChange: () => { env.changes++; },
  });
  t.after(() => elsewhere.setLive(false));
  return { $, env, document, elsewhere };
}

test("a service that only the other computer shares shows that computer instead of the local dashboard", async (t) => {
  const { $, env, elsewhere } = setup(t);
  env.hosts = [pc({ browser: ON, dlna: ON }, [STREAM])];
  elsewhere.setLive(true);
  await env.tick();
  await new Promise(setImmediate);
  assert.deepEqual(["webShareLocalBody", "webShareViewerStatusPill", "browserElsewhere", "browserElsewherePill"].map((id) => $(id).hidden), [true, true, false, false]);
  assert.equal($("browserElsewherePill").textContent, "On at DESKTOP-PC");
  const shown = textOf($("browserElsewhereHosts"));
  for (const part of ["Streaming from DESKTOP-PC · 1", "Dune", "Transcode", "4K · HDR10 · sent as 1080p", "Browser · Playing · 60 / 120", "8 Mbps"]) {
    assert.ok(shown.includes(part), `${part} in ${shown}`);
  }
  assert.match(textOf($("dlnaElsewhereHosts")), /Nobody is watching/);
  assert.deepEqual([$("tvLocalBody").hidden, $("tvElsewhere").hidden], [false, true], "a service that is off everywhere keeps its own setup");
  assert.equal(elsewhere.summary(), "DESKTOP-PC is sharing Browser access and DLNA.");
  assert.equal(env.changes, 1);

  $("browserElsewhereToggle").listeners.click();
  assert.deepEqual([$("webShareLocalBody").hidden, $("browserElsewhereToggle").textContent], [false, "Hide this computer"]);

  env.off.delete("browser");
  elsewhere.render();
  assert.deepEqual([$("webShareLocalBody").hidden, $("webShareViewerStatusPill").hidden, $("browserElsewhere").hidden], [false, false, true],
    "turning it on here brings back the local dashboard");
});

test("the local dashboard returns when reports stop, and never leaves while someone types in it", async (t) => {
  const { $, env, document, elsewhere } = setup(t);
  env.hosts = [pc({ browser: ON })];
  const field = makeNode("input");
  $("webShareLocalBody").append(field);
  document.activeElement = field;
  elsewhere.setLive(true);
  await env.tick();
  await new Promise(setImmediate);
  assert.equal($("webShareLocalBody").hidden, false);
  document.activeElement = null;
  elsewhere.render();
  assert.equal($("webShareLocalBody").hidden, true);

  env.fail = true;
  env.now += 5_000;
  await env.tick();
  assert.equal($("webShareLocalBody").hidden, true, "one missed report changes nothing");
  env.now += 15_000;
  await env.tick();
  assert.deepEqual([$("webShareLocalBody").hidden, $("browserElsewhere").hidden, elsewhere.summary()], [false, true, ""]);
});
