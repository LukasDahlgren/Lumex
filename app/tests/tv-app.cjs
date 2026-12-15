// Samsung TV app (tv/tizen) and the Web Sharing paths it uses: bearer auth, CORS, standalone stream
// tokens, original-file streaming, shared track memory, plus a syntax check for old TV browsers.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { Readable } = require("node:stream");
const { test, after } = require("node:test");
const ts = require("typescript");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");
const { WebSharePairing } = require(path.join(distMain, "web-share-pairing.js"));
const ws = require(path.join(distMain, "web-share.js"));
const memory = require(path.join(distMain, "web-share-track-memory.js"));

const TV_DIR = path.resolve(__dirname, "../../tv/tizen");
const MEDIA = Buffer.alloc(1000, 7);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-tv-test-"));
const pagesDir = path.join(tmpRoot, "pages");
fs.mkdirSync(path.join(pagesDir, "assets"), { recursive: true });
for (const f of ["app.html", "player.html", "remote.html"]) fs.writeFileSync(path.join(pagesDir, f), "<!doctype html>");

after(async () => {
  await ws.stopWebShare({ silent: true });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function memoryStore() {
  const store = { data: null };
  store.load = () => (store.data ? JSON.parse(JSON.stringify(store.data)) : null);
  store.save = (d) => { store.data = JSON.parse(JSON.stringify(d)); };
  return store;
}

const savedTracks = [];
const movieInfo = {
  movieId: "movie1",
  delivery: "hls",
  audioTracks: [
    { id: "a0", label: "English · 7.1 · TrueHD Atmos", language: "eng", codec: "TrueHD Atmos", delivered: "aac", default: true },
    { id: "a1", label: "English · 5.1 · AC-3", language: "eng", codec: "AC-3", delivered: "copy" },
    { id: "a2", label: "Swedish · 5.1 · E-AC-3", language: "swe", codec: "E-AC-3", delivered: "copy" },
  ],
  subtitleTracks: [
    { id: "s0", label: "English", language: "eng", available: true },
    { id: "s1", label: "Swedish", language: "swe", available: true },
    { id: "sc0", label: "Sidecar", language: "eng", available: true },
  ],
  playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC Main 10" },
};

async function startServer(extra = {}) {
  const pairing = new WebSharePairing({ hostId: "hostTVTVTVTVTVTVTVTVTVTV", store: memoryStore(), ipMaxAttempts: 1000 });
  const state = await ws.startWebShare({
    pagesDir,
    bindAddress: "127.0.0.1",
    port: 0,
    pairing,
    heartbeatMs: 1000,
    watchNetworkMs: false,
    async library() {
      return { movies: [{ id: "movie1", title: "Fixture", playable: true, delivery: "hls" }], continueWatching: [] };
    },
    async openMedia(id) {
      if (id !== "movie1") return null;
      return { size: MEDIA.length, contentType: "video/mp4", createStream: (s, e) => Readable.from([MEDIA.subarray(s, e + 1)]) };
    },
    async openOriginal(id) {
      if (id !== "movie1") return null;
      return { size: MEDIA.length, contentType: "video/x-matroska", createStream: (s, e) => Readable.from([MEDIA.subarray(s, e + 1)]) };
    },
    streaming: {
      async movieInfo() { return JSON.parse(JSON.stringify(movieInfo)); },
      async hls() { return null; },
      async subtitle() { return { contentType: "text/vtt; charset=utf-8", body: Buffer.from("WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n") }; },
    },
    readTrackMemory() { return { audio: { id: 3, lang: "swe", codec: "eac3", ordinal: 0 }, subtitle: { off: true } }; },
    saveTrackMemory(id, patch) { savedTracks.push({ id, patch }); return id === "movie1"; },
    ...extra,
  });
  assert.equal(state.running, true, state.error);
  return { port: state.port, pairing };
}

function request(port, { method = "GET", reqPath = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1", port, path: reqPath, method,
      headers: { Host: `127.0.0.1:${port}`, ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json;
        try { json = JSON.parse(buf.toString("utf8")); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const TV_HEADERS = { Origin: "null", "Sec-Fetch-Site": "cross-site" };

async function pairTv(port) {
  const code = ws.getWebShareState().pairingCode;
  const res = await request(port, {
    method: "POST", reqPath: "/api/pair",
    headers: { ...TV_HEADERS, Authorization: "Bearer new" },
    body: { code, role: "player", deviceName: "Samsung TV" },
  });
  ws.newWebSharePairingCode();
  return res;
}

test("TV app pairs with a bearer credential: no cookie, CORS for its own origin", async () => {
  const { port } = await startServer();
  const res = await pairTv(port);
  assert.equal(res.status, 200, res.body.toString());
  assert.equal(res.headers["set-cookie"], undefined);
  assert.match(res.json.credential, /^[A-Za-z0-9._-]+$/);
  assert.equal(res.json.session.role, "player");
  assert.equal(res.headers["access-control-allow-origin"], "null");
  assert.equal(res.headers["access-control-allow-credentials"], undefined);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${res.json.credential}` };

  const lib = await request(port, { reqPath: "/api/library", headers: bearer });
  assert.equal(lib.status, 200);
  assert.equal(lib.headers["access-control-allow-origin"], "null");
  assert.equal(lib.headers["access-control-expose-headers"], "x-lumex-credential");

  // Preflight for API paths only.
  const pre = await request(port, { method: "OPTIONS", reqPath: "/api/library", headers: { Origin: "null", "Access-Control-Request-Headers": "authorization" } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers["access-control-allow-headers"], /authorization/);
  const prePage = await request(port, { method: "OPTIONS", reqPath: "/", headers: { Origin: "null" } });
  assert.equal(prePage.status, 405);

  // Bearer POSTs need no CSRF token (the credential is never ambient).
  const st = await request(port, {
    method: "POST", reqPath: "/api/state", headers: bearer,
    body: { sessionSeq: 1, movieId: "movie1", status: "paused", positionSec: 42, volume: 1, muted: false },
  });
  assert.equal(st.status, 200, st.body.toString());

  // A wrong bearer is just unpaired.
  const bad = await request(port, { reqPath: "/api/library", headers: { ...TV_HEADERS, Authorization: "Bearer lx1.nope.nope" } });
  assert.equal(bad.status, 401);
  await ws.stopWebShare({ silent: true });
});

test("browsers keep the cookie-only CSRF defences", async () => {
  const { port } = await startServer();
  const code = ws.getWebShareState().pairingCode;
  const evil = await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" },
    body: { code, role: "player", deviceName: "x" },
  });
  assert.equal(evil.status, 403);
  // A same-origin browser pair still gets an HttpOnly cookie and no credential in the body.
  const ok = await request(port, {
    method: "POST", reqPath: "/api/pair", headers: { Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" },
    body: { code, role: "player", deviceName: "Browser" },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.credential, undefined);
  const cookie = ok.headers["set-cookie"][0].split(";")[0];
  assert.equal(ok.headers["access-control-allow-origin"], undefined);
  const noCsrf = await request(port, {
    method: "POST", reqPath: "/api/state", headers: { Cookie: cookie },
    body: { sessionSeq: 1, status: "idle", positionSec: 0, volume: 1, muted: false },
  });
  assert.equal(noCsrf.status, 403);
  // A token a cookie browser got is not standalone.
  ws.newWebSharePairingCode();
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: { Cookie: cookie } });
  const bare = await request(port, { reqPath: `/s/${tok.json.token}/media/movie1` });
  assert.equal(bare.status, 401);
  await ws.stopWebShare({ silent: true });
});

test("TV stream tokens work without a credential (AVPlay), for that movie only, until revoked", async () => {
  const { port, pairing } = await startServer();
  const paired = await pairTv(port);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: bearer });
  assert.equal(tok.status, 200);
  const token = tok.json.token;

  const media = await request(port, { reqPath: `/s/${token}/media/movie1`, headers: { Range: "bytes=0-9" } });
  assert.equal(media.status, 206);
  assert.equal(media.body.length, 10);

  const file = await request(port, { reqPath: `/s/${token}/file/movie1`, headers: { Range: "bytes=10-19" } });
  assert.equal(file.status, 206);
  assert.equal(file.headers["content-type"], "video/x-matroska");

  const subs = await request(port, { reqPath: `/s/${token}/subs/movie1/s0.vtt`, headers: { Origin: "null" } });
  assert.equal(subs.status, 200);
  assert.equal(subs.headers["access-control-allow-origin"], "null");

  const other = await request(port, { reqPath: `/s/${token}/file/movie2` });
  assert.equal(other.status, 403);
  const forged = await request(port, { reqPath: `/s/${"A".repeat(32)}/file/movie1` });
  assert.equal(forged.status, 401);

  pairing.revoke(paired.json.session.deviceId);
  const revoked = await request(port, { reqPath: `/s/${token}/file/movie1` });
  assert.equal(revoked.status, 401);
  await ws.stopWebShare({ silent: true });
});

test("/file/ is absent unless the host provides originals", async () => {
  const { port } = await startServer({ openOriginal: undefined });
  const paired = await pairTv(port);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const tok = await request(port, { reqPath: "/api/stream/movie1", headers: bearer });
  const file = await request(port, { reqPath: `/s/${tok.json.token}/file/movie1` });
  assert.equal(file.status, 404);
  await ws.stopWebShare({ silent: true });
});

test("track memory: movie info carries the remembered tracks and /api/tracks saves a choice", async () => {
  savedTracks.length = 0;
  const { port } = await startServer();
  const paired = await pairTv(port);
  const bearer = { ...TV_HEADERS, Authorization: `Bearer ${paired.json.credential}` };
  const info = await request(port, { reqPath: "/api/movie/movie1", headers: bearer });
  assert.equal(info.status, 200);
  assert.deepEqual(info.json.remembered, { audioTrackId: "a2", subtitleTrackId: null });

  const save = await request(port, { method: "POST", reqPath: "/api/tracks", headers: bearer, body: { movieId: "movie1", audioTrackId: "a1", subtitleTrackId: "s1" } });
  assert.equal(save.status, 200, save.body.toString());
  assert.deepEqual(savedTracks[0].patch.audio, { id: 2, ordinal: 1, lang: "eng", codec: "ac3" });
  assert.deepEqual(savedTracks[0].patch.subtitle, { id: 2, ordinal: 0, lang: "swe", forced: false });

  const bad = await request(port, { method: "POST", reqPath: "/api/tracks", headers: bearer, body: { movieId: "movie1", audioTrackId: "../x" } });
  assert.equal(bad.status, 400);
  await ws.stopWebShare({ silent: true });
});

test("track memory maps desktop (mpv) choices to web track ids and back", () => {
  const tracks = movieInfo.audioTracks;
  // The desktop chose mpv aid 2 (the AC-3 track).
  assert.equal(memory.resolveWebTrack(tracks, "audio", { id: 2, lang: "eng", codec: "ac3", ordinal: 1, title: "Surround" }), "a1");
  // The file changed order: matched by language and codec instead.
  assert.equal(memory.resolveWebTrack(tracks, "audio", { id: 9, lang: "eng", codec: "ac3", ordinal: 1 }), "a1");
  assert.equal(memory.resolveWebTrack(tracks, "audio", { id: 1, lang: "fin" }), undefined);
  assert.equal(memory.resolveWebTrack(movieInfo.subtitleTracks, "sub", { off: true }), null);
  assert.equal(memory.resolveWebTrack(movieInfo.subtitleTracks, "sub", { external: "Movie.en.srt" }), undefined);
  assert.equal(memory.describeWebTrack(movieInfo.subtitleTracks, "sub", "sc0"), undefined);
  assert.equal(memory.codecNameFromLabel("E-AC-3 Atmos"), "eac3");
  assert.equal(memory.codecNameFromLabel("DTS-HD MA"), "dts");
  for (const t of tracks) {
    const choice = memory.describeWebTrack(tracks, "audio", t.id);
    assert.equal(memory.resolveWebTrack(tracks, "audio", choice), t.id);
  }
});

// ---------- TV app sources ----------

const tvScripts = fs.readdirSync(path.join(TV_DIR, "js")).filter((f) => f.endsWith(".js"));

test("TV app scripts parse and avoid syntax and APIs newer than Chromium 47 (Tizen 3, 2017 TVs)", () => {
  const banned = [
    [ts.SyntaxKind.QuestionDotToken, "optional chaining"],
    [ts.SyntaxKind.QuestionQuestionToken, "??"],
    [ts.SyntaxKind.QuestionQuestionEqualsToken, "??="],
    [ts.SyntaxKind.BarBarEqualsToken, "||="],
    [ts.SyntaxKind.AmpersandAmpersandEqualsToken, "&&="],
    [ts.SyntaxKind.SpreadAssignment, "object spread"],
    [ts.SyntaxKind.ImportDeclaration, "import"],
    [ts.SyntaxKind.ExportDeclaration, "export"],
    [ts.SyntaxKind.PropertyDeclaration, "class fields"],
    [ts.SyntaxKind.PrivateIdentifier, "#private"],
    [ts.SyntaxKind.BigIntLiteral, "BigInt"],
    [ts.SyntaxKind.ForOfStatement, "for await"],
    [ts.SyntaxKind.AsyncKeyword, "async"],
    [ts.SyntaxKind.AwaitExpression, "await"],
    [ts.SyntaxKind.ClassDeclaration, "class (needs strict mode before Chromium 49)"],
    [ts.SyntaxKind.ObjectBindingPattern, "destructuring"],
    [ts.SyntaxKind.ArrayBindingPattern, "destructuring"],
  ];
  for (const file of tvScripts) {
    const text = fs.readFileSync(path.join(TV_DIR, "js", file), "utf8");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    assert.equal(sf.parseDiagnostics.length, 0, `${file}: ${sf.parseDiagnostics.map((d) => d.messageText).join("; ")}`);
    const visit = (node) => {
      for (const [kind, name] of banned) {
        if (node.kind === kind && !(kind === ts.SyntaxKind.ForOfStatement && !node.awaitModifier)) {
          assert.fail(`${file}: ${name} at ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
      }
      if (node.kind === ts.SyntaxKind.CatchClause && !node.variableDeclaration) {
        assert.fail(`${file}: catch without a binding at ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      if (ts.isVariableDeclarationList(node) && node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) {
        assert.fail(`${file}: let/const (needs strict mode before Chromium 49) at ${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      }
      if (ts.isParameter(node) && node.initializer) assert.fail(`${file}: default parameter (Chromium 49)`);
      if (node.kind === ts.SyntaxKind.NumericLiteral && node.getText(sf).includes("_")) assert.fail(`${file}: numeric separator`);
      ts.forEachChild(node, visit);
    };
    visit(sf);
    const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const api of [/\.padStart\(/, /\.padEnd\(/, /\.finally\(/, /\.flat\(/, /\.flatMap\(/, /AbortController/, /Object\.fromEntries/, /\.replaceAll\(/, /\.at\(/, /structuredClone/, /Object\.(values|entries)\(/, /URLSearchParams/, /\.(append|prepend|before|after|replaceWith)\(/, /new ResizeObserver/]) {
      assert.doesNotMatch(code, api, `${file} uses ${api}`);
    }
  }
});

test("TV app CSS avoids properties newer than Chromium 47 (CSS variables are flattened when packaged)", async () => {
  const css = fs.readFileSync(path.join(TV_DIR, "css", "tv.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const re of [/(^|[\s;{])gap\s*:/m, /(^|[\s;{])inset\s*:/m, /aspect-ratio/, /clamp\(/, /display\s*:\s*grid/, /:focus-visible/, /\bdvh\b/, /#[0-9a-f]{8}\b/i, /:is\(|:where\(/, /display\s*:\s*contents/, /position\s*:\s*sticky/]) {
    assert.doesNotMatch(css, re, `tv.css uses ${re}`);
  }
  // Unprefixed filter arrived in Chromium 53.
  const filters = css.match(/(^|[\s;{])filter\s*:/gm) || [];
  const prefixed = css.match(/-webkit-filter\s*:/g) || [];
  assert.equal(prefixed.length, filters.length, "every filter: needs a -webkit-filter: next to it");

  const { flattenCssVars } = await import(path.resolve(__dirname, "../scripts/tizen-css.mjs"));
  const flat = flattenCssVars(css);
  assert.doesNotMatch(flat, /var\(/, "packaged tv.css still uses var()");
  assert.doesNotMatch(flat, /--[\w-]+\s*:/, "packaged tv.css still defines custom properties");
  assert.match(flat, /border-color: #ededed;/, "var(--accent) became its value");
  assert.equal(flattenCssVars(":root{--a:1px;--b:var(--a)}\nx{margin:var(--b) var(--c, 2px)}"), "x{margin:1px 2px}");
});

test("TV app config.xml and index.html reference what the package needs", () => {
  const config = fs.readFileSync(path.join(TV_DIR, "config.xml"), "utf8");
  const pkg = /package="([^"]+)"/.exec(config)[1];
  assert.match(pkg, /^[A-Za-z0-9]{10}$/, "Tizen package ids are exactly 10 letters or digits");
  assert.match(config, new RegExp(`id="${pkg}\\.[A-Za-z0-9]+"`));
  assert.match(config, /privilege\/tv\.inputdevice/);
  assert.match(config, /privilege\/avplay/);
  const html = fs.readFileSync(path.join(TV_DIR, "index.html"), "utf8");
  for (const file of tvScripts) assert.match(html, new RegExp(`src="js/${file}"`), `${file} is loaded`);
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  for (const file of tvScripts) {
    const text = fs.readFileSync(path.join(TV_DIR, "js", file), "utf8");
    for (const m of text.matchAll(/\$\("([A-Za-z]+)"\)/g)) assert.ok(ids.has(m[1]), `${file}: #${m[1]} exists in index.html`);
  }
});

test("TV player: WebVTT parsing and time formatting", () => {
  const ctx = {
    window: { localStorage: { getItem: () => null, setItem() {} } },
    document: { addEventListener() {}, body: {} },
    WeakMap,
    console,
  };
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  for (const f of ["api.js", "nav.js", "engine.js", "player.js"]) {
    vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", f), "utf8").replace(/\bwindow\.Lumex\b/g, "window.Lumex"), ctx, { filename: f });
  }
  const L = ctx.window.Lumex;
  const cues = L.player.parseVtt("WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\n<i>Hello</i> &amp; bye\n\n00:03.000 --> 00:04.000 line:90%\nTwo\nlines\n");
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, "Hello & bye");
  assert.equal(cues[0].start, 1);
  assert.equal(cues[0].end, 2.5);
  assert.equal(cues[1].text, "Two\nlines");
  assert.equal(L.player.fmt(3725), "1:02:05");
  assert.equal(L.player.fmt(65), "1:05");
  assert.equal(L.api.normalizeServer("192.168.1.20"), "http://192.168.1.20:47100");
  assert.equal(L.api.normalizeServer("http://Lumex.local:8080/x"), "http://lumex.local:8080");
  assert.equal(L.api.normalizeServer("bad host"), null);
  assert.equal(L.api.normalizeServer("Lumex.Example.com"), "https://lumex.example.com", "a domain uses HTTPS");
  assert.equal(L.api.normalizeServer("https://lumex.example.com/"), "https://lumex.example.com");
  assert.equal(L.api.normalizeServer("lumex.local"), "http://lumex.local:47100");
  assert.equal(L.api.normalizeServer("http://lumex.example.com"), "http://lumex.example.com:47100");
});

// A tiny DOM for nav.js: [attr] selectors, fixed rects, and a count of layout reads.
function fakeNavDom() {
  const stats = { rects: 0 };
  class El {
    constructor(attrs, rect) {
      this.attrs = { ...attrs };
      this.rect = rect; // { left, top, width, height } or null for display:none
      this.children = [];
      this.parentNode = null;
      this.disabled = false;
      this.scrollLeft = 0;
      this.scrollTop = 0;
      this.tagName = "BUTTON";
    }
    add(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } return this; }
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); }
    getAttribute(n) { return this.hasAttribute(n) ? String(this.attrs[n]) : null; }
    matches(sel) { return this.hasAttribute(/^\[([\w-]+)\]$/.exec(sel)[1]); }
    closest(sel) { for (let e = this; e; e = e.parentNode) if (e.matches(sel)) return e; return null; }
    contains(o) { for (let e = o; e; e = e.parentNode) if (e === this) return true; return false; }
    querySelectorAll(sel) { const out = []; const walk = (e) => e.children.forEach((c) => { if (c.matches(sel)) out.push(c); walk(c); }); walk(this); return out; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    shown() { for (let e = this; e; e = e.parentNode) if (!e.rect) return false; return true; }
    get offsetParent() { return this.shown() ? this.parentNode || {} : null; }
    getBoundingClientRect() {
      stats.rects += 1;
      const r = this.shown() ? this.rect : { left: 0, top: 0, width: 0, height: 0 };
      return { ...r, right: r.left + r.width, bottom: r.top + r.height };
    }
    focus() { doc.activeElement = this; }
  }
  const body = new El({}, { left: 0, top: 0, width: 1920, height: 1080 });
  const doc = { body, activeElement: body, addEventListener() {} };
  const ctx = { document: doc, WeakMap, console };
  ctx.window = { requestAnimationFrame() {}, matchMedia: null };
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  vm.runInContext("var window = this.window;" + fs.readFileSync(path.join(TV_DIR, "js", "nav.js"), "utf8"), ctx, { filename: "nav.js" });
  ctx.window.Lumex.reducedMotion = true;
  return { El, body, doc, stats, nav: ctx.window.Lumex.nav };
}

test("TV nav: rows step in DOM order, Up/Down keep row memory, and a press measures only nearby rows", () => {
  const { El, body, doc, stats, nav } = fakeNavDom();
  const focusable = (id, left, top, w = 220, h = 330) => new El({ "data-focus": true, id }, { left, top, width: w, height: h });
  const tabs = new El({ "data-row": true }, { left: 80, top: 30, width: 900, height: 60 });
  ["home", "movies", "search"].forEach((t, i) => tabs.add(focusable("tab-" + t, 80 + i * 170, 30, 150, 60)));
  const shelves = new El({ "data-scroll-y": "0" }, { left: 0, top: 500, width: 1920, height: 580 });
  const rows = [];
  for (let r = 0; r < 8; r += 1) {
    const row = new El({ "data-row": true, "data-scroll-x": "80" }, { left: 0, top: 540 + r * 420, width: 1920, height: 360 });
    for (let i = 0; i < 30; i += 1) row.add(focusable(`r${r}c${i}`, 80 + i * 250, 554 + r * 420));
    rows.push(row);
    shelves.add(new El({ "data-anchor": true }, { left: 0, top: 500 + r * 420, width: 1920, height: 420 }).add(row));
  }
  rows[0].children[2].disabled = true;
  const hiddenView = new El({}, null);
  for (let i = 0; i < 50; i += 1) hiddenView.add(focusable("hidden" + i, 80 + (i % 7) * 250, 200));
  const screen = new El({}, { left: 0, top: 0, width: 1920, height: 1080 }).add(tabs, shelves, hiddenView);
  body.add(screen);
  nav.setScope(screen);
  const at = () => doc.activeElement.getAttribute("id");
  const press = (dir) => { stats.rects = 0; nav.move(dir); return at(); };

  assert.equal(press("down"), "tab-home", "nothing focused: the first visible focusable");
  assert.equal(press("down"), "r0c0");
  assert.equal(press("right"), "r0c1");
  assert.ok(stats.rects <= 6, `Right measured ${stats.rects} rects (2 to step, 4 to scroll into view)`);
  assert.equal(press("right"), "r0c3", "a disabled card is skipped");
  assert.equal(press("down"), "r1c3");
  assert.ok(stats.rects < 70, `Down measured ${stats.rects} rects for 240 cards`);
  assert.equal(press("right"), "r1c4");
  assert.equal(press("up"), "r0c3", "Up returns to the row's last focused card");
  assert.equal(press("down"), "r1c4", "and so does Down");
  assert.equal(press("left"), "r1c3");
  nav.focus(rows[1].children[0]);
  assert.equal(press("left"), "r1c0", "Left at a row's start stays put");
  nav.focus(rows[1].children[29]);
  assert.equal(press("right"), "r1c29", "Right at a row's end stays put");
  nav.focus(rows[2].children[0]);
  assert.equal(press("up"), "r1c0", "memory (r1c29) is ignored while that card is scrolled out of its row");
  nav.focus(rows[0].children[0]);
  assert.equal(press("up"), "tab-home");
  assert.equal(press("up"), "tab-home", "nothing above the tabs");
});

test("TV nav: Up/Down skips a row with nothing focusable and still reaches loose buttons and grids", () => {
  const { El, body, doc, nav } = fakeNavDom();
  const focusable = (id, left, top, w = 220, h = 80) => new El({ "data-focus": true, id }, { left, top, width: w, height: h });
  // Movie page for an unplayable movie: the actions row only holds a message.
  const actions = new El({ "data-row": true }, { left: 80, top: 600, width: 1200, height: 80 }).add(new El({}, { left: 80, top: 600, width: 400, height: 40 }));
  const back = focusable("back", 80, 300);
  const similar = new El({ "data-row": true }, { left: 0, top: 800, width: 1920, height: 400 });
  for (let i = 0; i < 5; i += 1) similar.add(focusable("s" + i, 80 + i * 250, 820, 220, 330));
  // A wrapped grid of loose cards below: Down lands on the card right below.
  const grid = new El({}, { left: 0, top: 1300, width: 1920, height: 800 });
  for (let i = 0; i < 14; i += 1) grid.add(focusable("g" + i, 80 + (i % 7) * 250, 1300 + Math.floor(i / 7) * 374, 220, 330));
  const screen = new El({}, { left: 0, top: 0, width: 1920, height: 1080 }).add(back, actions, similar, grid);
  body.add(screen);
  nav.setScope(screen);
  nav.focus(similar.children[2]);
  nav.move("up");
  assert.equal(doc.activeElement.getAttribute("id"), "back");
  nav.move("down");
  assert.equal(doc.activeElement.getAttribute("id"), "s2", "the row remembers s2");
  nav.focus(similar.children[3]);
  nav.move("down");
  assert.equal(doc.activeElement.getAttribute("id"), "g3");
  nav.move("down");
  assert.equal(doc.activeElement.getAttribute("id"), "g10");
  nav.move("up");
  nav.move("up");
  assert.equal(doc.activeElement.getAttribute("id"), "s3", "back into the row at the remembered card");
});

function loadTvScripts(extra = {}) {
  const ctx = {
    window: { localStorage: { getItem: () => null, setItem() {} } },
    document: { addEventListener() {}, body: {}, getElementsByTagName: () => [] },
    WeakMap,
    console,
    ...extra,
  };
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  for (const f of ["api.js", "nav.js", "engine.js", "player.js"]) {
    vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", f), "utf8"), ctx, { filename: f });
  }
  return ctx;
}

test("TV player: subtitle cue cursor matches a full scan, forwards, backwards and with overlaps", () => {
  const L = loadTvScripts().window.Lumex;
  const cues = [];
  for (let i = 0; i < 400; i += 1) cues.push({ start: i * 2, end: i * 2 + 1.5, text: "c" + i });
  cues.push({ start: 10, end: 300, text: "long" }); // overlaps many later cues
  cues.push({ start: 101, end: 101.2, text: "short" });
  cues.sort((a, b) => a.start - b.start);
  const scan = (sec) => cues.filter((c) => c.start <= sec && c.end > sec).map((c) => c.text);
  const cursor = L.player.cueCursor(cues);
  const times = [];
  for (let t = 0; t < 820; t += 0.25) times.push(t); // playback
  times.push(500, 12, 11.9, 101.1, 9.99, 10, 299.9, 300, 790, 0, 805, 1.6); // seeks both ways
  for (const t of times) assert.deepEqual(Array.from(cursor.lookup(t)), scan(t), "at " + t);
  assert.deepEqual(Array.from(L.player.cueCursor([]).lookup(5)), []);
  const vtt = L.player.parseVtt("WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nA\n\n00:00:02.000 --> 00:00:03.000\nB\n");
  assert.deepEqual(Array.from(L.player.cueCursor(vtt).lookup(2.5)), ["A", "B"]);
});

test("TV api: large art blob URLs are evicted and revoked, but never while shown", async () => {
  let n = 0;
  const revoked = [];
  const shown = new Set();
  const ctx = loadTvScripts({
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => null }, blob: async () => ({}) }),
    URL: { createObjectURL: () => "blob:" + (n += 1), revokeObjectURL: (u) => revoked.push(u) },
    setTimeout,
    clearTimeout,
    Promise,
  });
  ctx.document.getElementsByTagName = () => Array.from(shown, (src) => ({ getAttribute: () => src }));
  ctx.window.localStorage.getItem = () => JSON.stringify({ server: "http://tv.test:47100", credential: "c" });
  // api.js read the config at load; reload it with a server configured.
  vm.runInContext(fs.readFileSync(path.join(TV_DIR, "js", "api.js"), "utf8"), ctx, { filename: "api.js" });
  const api = ctx.window.Lumex.api;
  const first = await api.image("/api/art/m0/backdrop");
  shown.add(first);
  const second = await api.image("/api/art/m1/backdrop");
  for (let i = 2; i < 30; i += 1) await api.image("/api/art/m" + i + "/backdrop");
  assert.ok(!revoked.includes(first), "a URL still set as an img src is kept");
  assert.ok(revoked.includes(second), "older unused art is revoked");
  assert.equal(revoked.length, 30 - 20);
  assert.equal(await api.image("/api/art/m0/backdrop"), first, "kept entry stays cached");
  const again = await api.image("/api/art/m1/backdrop");
  assert.notEqual(again, second, "evicted entry is fetched again");
  const posters = [];
  for (let i = 0; i < 25; i += 1) posters.push(await api.image("/api/poster/p" + i));
  assert.ok(posters.every((u) => !revoked.includes(u)), "posters use a larger cap");
});
