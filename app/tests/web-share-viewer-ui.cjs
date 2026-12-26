/**
 * Phase 2 frontend track tests (headless, mocked API responses only).
 * Covers:
 * - Login page template, CSP hygiene, anonymous assets, gateway interface doc, and login.js controller
 * - BrowserSession (viewer) vs future admin vs legacy paired capabilities in api.js & bridge.js
 * - Viewer home UI (app.js): shared lists, playback launch, suppression of transfers/private calls,
 *   sign-out (POST /logout), session expiry cleanup -> /login, and future admin preservation
 * - Viewer player UI (player.js): viewer playback, busy (429/503) & unavailable states, expired session
 *   stop/clear -> /login, in-memory playhead/track/quality choices (zero localStorage/state/SSE writes)
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const moduleApi = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test } = require("node:test");

const srcRoot = path.resolve(__dirname, "..", "src");
const webShareRoot = path.join(srcRoot, "web-share");
const read = (rel) => fs.readFileSync(path.join(webShareRoot, rel), "utf8");
const loadWebShare = (rel, query = "") => import(`${pathToFileURL(path.join(webShareRoot, rel)).href}${query}`);

// Map browser `/assets/...` specifiers to src/web-share/ and propagate `?run=<id>` so each
// end-to-end scenario loads fresh isolated module instances of app.js, player.js, and api.js.
if (typeof moduleApi.registerHooks === "function") {
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentQuery = context.parentURL && context.parentURL.includes("?run=")
        ? context.parentURL.slice(context.parentURL.indexOf("?run="))
        : "";
      if (specifier.startsWith("/assets/app-ui/")) {
        const target = path.join(webShareRoot, "app-ui", specifier.slice("/assets/app-ui/".length));
        return { url: `${pathToFileURL(target).href}${parentQuery}`, shortCircuit: true };
      }
      if (specifier.startsWith("/assets/")) {
        const target = path.join(webShareRoot, "assets", specifier.slice("/assets/".length));
        return { url: `${pathToFileURL(target).href}${parentQuery}`, shortCircuit: true };
      }
      if (parentQuery && (specifier.startsWith("./") || specifier.startsWith("../"))) {
        const resolved = nextResolve(specifier, context);
        if (resolved.url.startsWith("file://") && !resolved.url.includes("?run=")) {
          return { ...resolved, url: `${resolved.url}${parentQuery}` };
        }
        return resolved;
      }
      return nextResolve(specifier, context);
    },
  });
}

const VIEWER_SESSION = Object.freeze({
  role: "viewer",
  permissions: ["browse", "play", "editFavorites", "editWatchlist"],
  csrfToken: "viewer-csrf-token-123",
  expiresAtMs: Date.now() + 60 * 60_000,
});

const ADMIN_SESSION = Object.freeze({
  role: "admin",
  permissions: ["browse", "play", "editFavorites", "editWatchlist", "viewTransfers", "upload", "cancelTransfer"],
  csrfToken: "admin-csrf-token-456",
  expiresAtMs: Date.now() + 60 * 60_000,
});

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

// ---------- Minimal DOM + Browser Harness (headless, zero dependencies) ----------

class FakeClassList {
  constructor(el) { this.el = el; }
  _set() { return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean)); }
  _write(set) { this.el.className = [...set].join(" "); }
  add(...names) { const s = this._set(); names.forEach((n) => s.add(n)); this._write(s); }
  remove(...names) { const s = this._set(); names.forEach((n) => s.delete(n)); this._write(s); }
  toggle(name, force) {
    const s = this._set();
    const on = force === undefined ? !s.has(name) : Boolean(force);
    if (on) s.add(name); else s.delete(name);
    this._write(s);
    return on;
  }
  contains(name) { return this._set().has(name); }
}

class FakeStyle {
  constructor() { this.props = new Map(); }
  setProperty(k, v) { this.props.set(k, String(v)); }
  getPropertyValue(k) { return this.props.get(k) || ""; }
}

class FakeText {
  constructor(text) { this.textContent = String(text); this.parentNode = null; }
}

class FakeElement {
  constructor(tag, id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = new FakeStyle();
    this.className = "";
    this.classList = new FakeClassList(this);
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.value = "";
    this.type = "";
    this.name = "";
    this.src = "";
    this.href = "";
    this.title = "";
    this.min = "0";
    this.max = "100";
    this.step = "1";
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollWidth = 0;
    this.clientWidth = 0;
    this.offsetLeft = 0;
    this.offsetWidth = 100;
    this.focused = false;
    this.selected = false;
    this._text = "";
    this._listeners = new Map();
    this.elements = {};
    // Media element fields for <video>
    this.paused = true;
    this.ended = false;
    this.seeking = false;
    this.readyState = 0;
    this.currentTime = 0;
    this.duration = NaN;
    this.volume = 1;
    this.muted = false;
    this.playbackRate = 1;
    this.buffered = { length: 0, start: () => 0, end: () => 0 };
    this.error = null;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.track = { mode: "hidden", activeCues: [], addEventListener() {} };
  }
  get isConnected() { return true; }
  set textContent(v) { this._text = v === null || v === undefined ? "" : String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent || "").join(""); }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (k === "id") this.id = String(v);
    if (k === "class") this.className = String(v);
    if (k === "name") this.name = String(v);
    if (k === "type") this.type = String(v);
    if (k === "value") this.value = String(v);
  }
  getAttribute(k) {
    if (k === "src") return this.src || this.attributes.src || null;
    return this.attributes[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attributes[k];
    if (k === "src") this.src = "";
  }
  append(...nodes) {
    for (const n of nodes) {
      const node = typeof n === "string" ? new FakeText(n) : n;
      node.parentNode = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    this.children = [];
    this._text = "";
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  replaceWith(...nodes) {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx < 0) return;
    const wrapped = nodes.map((n) => {
      const node = typeof n === "string" ? new FakeText(n) : n;
      node.parentNode = this.parentNode;
      return node;
    });
    this.parentNode.children.splice(idx, 1, ...wrapped);
    this.parentNode = null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(event) {
    const ev = {
      type: event.type,
      target: event.target || this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...event,
    };
    for (const fn of [...(this._listeners.get(ev.type) || [])]) {
      fn.call(this, ev);
    }
    if (this.parentNode && event.bubbles !== false) {
      this.parentNode.dispatchEvent({ ...ev, currentTarget: this.parentNode });
    }
    return !ev.defaultPrevented;
  }
  click() { this.dispatchEvent({ type: "click", target: this, bubbles: true }); }
  focus() { this.focused = true; }
  blur() { this.focused = false; }
  select() { this.selected = true; }
  reset() { this.value = ""; }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent({ type: "close", bubbles: false }); }
  requestSubmit() { this.dispatchEvent({ type: "submit", bubbles: false }); }
  canPlayType() { return ""; }
  load() { this._loaded = (this._loaded || 0) + 1; }
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 20 }; }
  all() { return [this, ...this.children.flatMap((c) => (c instanceof FakeElement ? c.all() : []))]; }
  matches(selector) {
    return selector.split(",").map((s) => s.trim()).some((part) => {
      if (!part) return false;
      if (part.includes(" ")) {
        const tokens = part.split(/\s+/);
        if (!this.matches(tokens[tokens.length - 1])) return false;
        let cur = this.parentNode;
        let ti = tokens.length - 2;
        while (cur && ti >= 0) {
          if (cur instanceof FakeElement && cur.matches(tokens[ti])) ti -= 1;
          cur = cur.parentNode;
        }
        return ti < 0;
      }
      if (part.includes(":not(")) {
        const m = /^(.*):not\(([^)]+)\)$/.exec(part);
        if (m) return (!m[1] || this.matches(m[1])) && !this.matches(m[2]);
      }
      let rem = part;
      const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rem);
      if (tagMatch) {
        if (this.tagName !== tagMatch[0].toUpperCase()) return false;
        rem = rem.slice(tagMatch[0].length);
      }
      while (rem.length > 0) {
        if (rem.startsWith("#")) {
          const m = /^#([A-Za-z0-9_-]+)/.exec(rem);
          if (!m || this.id !== m[1]) return false;
          rem = rem.slice(m[0].length);
        } else if (rem.startsWith(".")) {
          const m = /^\.([A-Za-z0-9_-]+)/.exec(rem);
          if (!m || !this.classList.contains(m[1])) return false;
          rem = rem.slice(m[0].length);
        } else if (rem.startsWith("[")) {
          const m = /^\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]/.exec(rem);
          if (!m) return false;
          const attr = m[1];
          const expected = m[2];
          let actual;
          if (attr.startsWith("data-")) {
            const camel = attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            actual = this.dataset[camel];
          } else {
            actual = this.attributes[attr];
          }
          if (expected === undefined ? actual === undefined : String(actual) !== expected) return false;
          rem = rem.slice(m[0].length);
        } else {
          return false;
        }
      }
      return true;
    });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur instanceof FakeElement && cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(selector) {
    return this.all().slice(1).filter((n) => n.matches(selector));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function createFakeStorage() {
  const map = new Map();
  const writes = [];
  return {
    map,
    writes,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { writes.push([k, String(v)]); map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function createFakeDocument(ids) {
  const docEl = new FakeElement("html");
  const body = new FakeElement("body");
  docEl.append(body);
  const byId = new Map();
  for (const [id, spec] of Object.entries(ids)) {
    const tag = typeof spec === "string" ? spec : spec.tag;
    const el = new FakeElement(tag, id);
    if (typeof spec === "object" && spec) {
      if (spec.hidden) el.hidden = true;
      if (spec.value !== undefined) el.value = spec.value;
      if (spec.checked !== undefined) el.checked = spec.checked;
      if (spec.type) el.type = spec.type;
      if (spec.name) el.name = spec.name;
      if (spec.className) el.className = spec.className;
    }
    byId.set(id, el);
    body.append(el);
  }
  const listeners = new Map();
  const doc = {
    documentElement: docEl,
    body,
    title: "",
    visibilityState: "visible",
    activeElement: null,
    fullscreenElement: null,
    webkitFullscreenElement: null,
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      return body.all().find((n) => n.id === id) || null;
    },
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (t) => new FakeText(t),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
    },
  };
  return { doc, byId };
}

function makeJsonResponse(status, body, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const textBody = body === undefined || body === null ? "" : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    text: async () => textBody,
    json: async () => (textBody ? JSON.parse(textBody) : null),
  };
}

function makeMockFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, method: (init.method || "GET").toUpperCase(), init });
    return handler(url, init, calls);
  };
  fn.calls = calls;
  return fn;
}

// ---------- 1. Login page, assets, CSP hygiene, and gateway contract ----------

test("login.html enforces strict CSP hygiene, minimal anonymous assets, and gateway form contract", () => {
  const html = read("login.html");
  const css = read("assets/login.css");
  const tokens = read("assets/tokens.css");
  const js = read("assets/login.js");
  const doc = read("LOGIN-GATEWAY.md");

  // Strict CSP hygiene
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /\bsrc="\/assets\/login\.js"/);
  assert.equal(scripts[0][2].trim(), "");
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /<meta name="referrer" content="no-referrer" \/>/);

  // Only minimal anonymous local assets referenced
  const refs = [
    ...[...html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/gi)].map((m) => m[1]),
    ...[...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => m[1]),
  ];
  assert.deepEqual(refs.sort(), ["/assets/login.css", "/assets/login.js", "/assets/tokens.css"]);
  for (const ref of refs) {
    assert.ok(fs.existsSync(path.join(webShareRoot, ref.slice(1))), `asset exists: ${ref}`);
  }

  // login.js stays self-contained (zero imports) so /assets/api.js stays behind auth
  assert.doesNotMatch(js, /^\s*import\b/m, "login.js must have zero module imports");
  assert.doesNotMatch(js, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|eval\s*\(|new Function/);

  // Form contract for gateway GET /login and password managers
  assert.match(html, /<form[^>]*id="loginForm"[^>]*method="post"[^>]*action="\/login"/);
  assert.match(html, /<input[^>]*id="csrfTokenInput"[^>]*type="hidden"[^>]*name="csrfToken"[^>]*value="__LUMEX_CSRF_TOKEN__"/);
  const pwdTag = /<input[^>]*id="passwordInput"[^>]*>/i.exec(html);
  assert.ok(pwdTag, "passwordInput exists");
  assert.match(pwdTag[0], /\btype="password"/);
  assert.match(pwdTag[0], /\bname="password"/);
  assert.match(pwdTag[0], /\bautocomplete="current-password"/);
  assert.doesNotMatch(pwdTag[0], /\bmaxlength=/i, "never silently truncate long passphrases");

  const remTag = /<input[^>]*id="rememberDeviceInput"[^>]*>/i.exec(html);
  assert.ok(remTag, "rememberDeviceInput exists");
  assert.match(remTag[0], /\btype="checkbox"/);
  assert.match(remTag[0], /\bname="rememberDevice"/);
  assert.match(remTag[0], /\bchecked\b/i, "rememberDevice is checked by default");

  // Every class in login.html is styled by tokens.css + login.css, and reduced motion is respected
  const styles = tokens + css;
  const classes = new Set();
  for (const [, list] of html.matchAll(/\sclass="([^"]+)"/g)) {
    list.split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
  }
  const unstyled = [...classes].filter((c) => !new RegExp(`\\.${c.replace(/-/g, "\\-")}(?![\\w-])`).test(styles));
  assert.deepEqual(unstyled, [], `unstyled login classes: ${unstyled.join(", ")}`);
  assert.match(tokens, /@media \(prefers-reduced-motion: reduce\)/);

  // Gateway integration doc covers expected Phase 3 interface
  for (const needle of [
    "GET /login",
    "POST /login",
    "POST /logout",
    "__LUMEX_CSRF_TOKEN__",
    "x-lumex-csrf",
    "/assets/tokens.css",
    "/assets/login.css",
    "/assets/login.js",
    "/assets/fonts/Inter.ttf",
    "rememberDevice",
  ]) {
    assert.ok(doc.includes(needle), `LOGIN-GATEWAY.md documents ${needle}`);
  }
});

// ---------- 2. Login controller runtime tests ----------

async function buildLoginHarness({ csrfValue = "prelogin-csrf-abc", fetchHandler, notice = null } = {}) {
  const loginMod = await loadWebShare("assets/login.js");
  const { doc, byId } = createFakeDocument({
    loginForm: "form",
    csrfTokenInput: { tag: "input", type: "hidden", name: "csrfToken", value: csrfValue },
    passwordInput: { tag: "input", type: "password", name: "password", value: "" },
    rememberDeviceInput: { tag: "input", type: "checkbox", name: "rememberDevice", checked: false },
    passwordToggleBtn: "button",
    loginSubmitBtn: "button",
    loginReloadBtn: { tag: "button", hidden: true },
    loginError: { tag: "p", hidden: true },
    loginNotice: { tag: "p", hidden: true },
  });
  byId.get("loginForm").elements = { csrfToken: byId.get("csrfTokenInput") };

  const storage = createFakeStorage();
  if (notice) storage.setItem(loginMod.LOGIN_NOTICE_KEY, notice);
  const fetchImpl = makeMockFetch(fetchHandler || (() => makeJsonResponse(200, { ok: true, session: VIEWER_SESSION })));
  const navigated = [];
  let reloads = 0;
  const intervals = new Map();
  let nextInterval = 1;

  const controller = loginMod.createLoginController({
    doc,
    fetchImpl,
    storage,
    navigate: (url) => navigated.push(url),
    reload: () => { reloads += 1; },
    setIntervalFn: (fn, ms) => {
      const id = nextInterval++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn: (id) => intervals.delete(id),
  });
  controller.init();
  return {
    controller,
    byId,
    storage,
    fetchImpl,
    navigated,
    get reloads() { return reloads; },
    tickInterval() { for (const entry of [...intervals.values()]) entry.fn(); },
    activeIntervals: () => intervals.size,
  };
}

test("login.js submits POST /login JSON { password, rememberDevice } with x-lumex-csrf and navigates to /", async () => {
  const h = await buildLoginHarness({
    notice: "expired",
    fetchHandler: () => makeJsonResponse(200, { ok: true, session: VIEWER_SESSION }),
  });

  // Notice rendered once and cleared from sessionStorage; rememberDevice checked by default.
  assert.equal(h.byId.get("loginNotice").hidden, false);
  assert.match(h.byId.get("loginNotice").textContent, /session expired/i);
  assert.equal(h.storage.map.size, 0, "notice cleared immediately");
  assert.equal(h.byId.get("rememberDeviceInput").checked, true, "rememberDevice defaults on");

  // Long passphrase with spaces sent verbatim (never trimmed or truncated).
  const passphrase = "  correct horse battery staple lumex cinema 2026 passphrase with spaces  ";
  h.byId.get("passwordInput").value = passphrase;

  const result = await h.controller.submit();
  assert.equal(result.ok, true);
  assert.equal(h.fetchImpl.calls.length, 1);
  const [req] = h.fetchImpl.calls;
  assert.equal(req.url, "/login");
  assert.equal(req.method, "POST");
  assert.equal(req.init.credentials, "same-origin");
  assert.equal(req.init.headers["Content-Type"], "application/json");
  assert.equal(req.init.headers["x-lumex-csrf"], "prelogin-csrf-abc");
  assert.deepEqual(JSON.parse(req.init.body), { password: passphrase, rememberDevice: true });

  // Password field cleared; redirected to "/"; no secret written to storage.
  assert.equal(h.byId.get("passwordInput").value, "");
  assert.deepEqual(h.navigated, ["/"]);
  assert.equal(h.storage.map.size, 0);
});

test("login.js validates empty password and missing/placeholder CSRF token locally", async () => {
  const empty = await buildLoginHarness();
  empty.byId.get("passwordInput").value = "";
  const r1 = await empty.controller.submit();
  assert.equal(r1.ok, false);
  assert.equal(r1.error, "bad_request");
  assert.equal(empty.fetchImpl.calls.length, 0);
  assert.equal(empty.byId.get("loginError").hidden, false);

  const placeholder = await buildLoginHarness({ csrfValue: "__LUMEX_CSRF_TOKEN__" });
  placeholder.byId.get("passwordInput").value = "some-secret-passphrase";
  const r2 = await placeholder.controller.submit();
  assert.equal(r2.ok, false);
  assert.equal(r2.error, "missing_csrf");
  assert.equal(placeholder.fetchImpl.calls.length, 0);
  assert.equal(placeholder.byId.get("loginReloadBtn").hidden, false);
  placeholder.byId.get("loginReloadBtn").click();
  assert.equal(placeholder.reloads, 1);
});

test("login.js handles invalid_credentials, rate_limited countdown, forbidden, unavailable, and password toggle", async () => {
  const bad = await buildLoginHarness({
    fetchHandler: () => makeJsonResponse(401, { ok: false, error: "invalid_credentials" }),
  });
  bad.byId.get("passwordInput").value = "wrong";
  const rBad = await bad.controller.submit();
  assert.equal(rBad.error, "invalid_credentials");
  assert.match(bad.byId.get("loginError").textContent, /Incorrect password/);
  assert.equal(bad.byId.get("passwordInput").focused, true);

  // Password visibility toggle
  bad.byId.get("passwordToggleBtn").click();
  assert.equal(bad.byId.get("passwordInput").type, "text");
  assert.equal(bad.byId.get("passwordToggleBtn").getAttribute("aria-pressed"), "true");
  bad.byId.get("passwordToggleBtn").click();
  assert.equal(bad.byId.get("passwordInput").type, "password");

  // Rate-limited countdown (429 + retryAfterSec)
  const limited = await buildLoginHarness({
    fetchHandler: () => makeJsonResponse(429, { ok: false, error: "rate_limited", retryAfterSec: 3 }),
  });
  limited.byId.get("passwordInput").value = "attempt";
  const rLim = await limited.controller.submit();
  assert.equal(rLim.error, "rate_limited");
  assert.equal(limited.byId.get("loginSubmitBtn").disabled, true);
  assert.match(limited.byId.get("loginError").textContent, /3 seconds/);
  // Rapid resubmit blocked while cooling down
  const blocked = await limited.controller.submit();
  assert.equal(blocked.error, "busy");
  assert.equal(limited.fetchImpl.calls.length, 1);
  limited.tickInterval();
  limited.tickInterval();
  limited.tickInterval();
  assert.equal(limited.byId.get("loginSubmitBtn").disabled, false);
  assert.equal(limited.activeIntervals(), 0);

  // Forbidden (expired pre-login CSRF) reveals Reload button
  const expiredCsrf = await buildLoginHarness({
    fetchHandler: () => makeJsonResponse(403, { ok: false, error: "forbidden" }),
  });
  expiredCsrf.byId.get("passwordInput").value = "attempt";
  await expiredCsrf.controller.submit();
  assert.equal(expiredCsrf.byId.get("loginReloadBtn").hidden, false);
  assert.match(expiredCsrf.byId.get("loginError").textContent, /Reload/);

  // Unavailable (503)
  const down = await buildLoginHarness({
    fetchHandler: () => makeJsonResponse(503, { ok: false, error: "unavailable" }),
  });
  down.byId.get("passwordInput").value = "attempt";
  await down.controller.submit();
  assert.match(down.byId.get("loginError").textContent, /currently unavailable/i);
});

// ---------- 3. Session capabilities, api.js, bridge.js, and view.js ----------

test("api.js capability model isolates viewer, future admin, and legacy paired sessions", async () => {
  const api = await loadWebShare("assets/api.js", "?run=caps-1");

  const viewerCaps = api.getSessionCapabilities(VIEWER_SESSION);
  assert.equal(viewerCaps.authenticated, true);
  assert.equal(viewerCaps.isBrowser, true);
  assert.equal(viewerCaps.isViewer, true);
  assert.equal(viewerCaps.isAdmin, false);
  assert.equal(viewerCaps.canBrowse, true);
  assert.equal(viewerCaps.canPlay, true);
  assert.equal(viewerCaps.canEditFavorites, true);
  assert.equal(viewerCaps.canEditWatchlist, true);
  assert.equal(viewerCaps.canViewTransfers, false);
  assert.equal(viewerCaps.canUpload, false);
  assert.equal(viewerCaps.canCancelTransfer, false);
  assert.equal(viewerCaps.useEvents, false);
  assert.equal(viewerCaps.reportState, false);
  assert.equal(viewerCaps.usePrefetch, false);
  assert.equal(viewerCaps.persistTrackChoices, false);
  assert.equal(viewerCaps.rememberTracks, true);
  assert.equal(viewerCaps.allowHistory, true);
  assert.equal(viewerCaps.allowRemoteControls, false);
  assert.equal(viewerCaps.authRedirectUrl, "/login");

  // Even a spoofed legacy canUpload or extra transfer permission on role:"viewer" never grants transfer access.
  const spoofedViewer = api.getSessionCapabilities({
    ...VIEWER_SESSION,
    canUpload: true,
    permissions: [...VIEWER_SESSION.permissions, "viewTransfers", "upload", "cancelTransfer"],
  });
  assert.equal(spoofedViewer.canViewTransfers, false);
  assert.equal(spoofedViewer.canUpload, false);
  assert.equal(spoofedViewer.canCancelTransfer, false);

  // Future admin session retains transfer capabilities.
  const adminCaps = api.getSessionCapabilities(ADMIN_SESSION);
  assert.equal(adminCaps.isAdmin, true);
  assert.equal(adminCaps.canViewTransfers, true);
  assert.equal(adminCaps.canUpload, true);
  assert.equal(adminCaps.canCancelTransfer, true);

  // Legacy paired player preserves native compatibility while ignoring legacy canUpload grant.
  const legacyPlayer = api.getSessionCapabilities({
    paired: true, role: "player", deviceId: "d1", deviceName: "TV", csrfToken: "c1", hostName: "Home", canUpload: true,
  });
  assert.equal(legacyPlayer.authenticated, true);
  assert.equal(legacyPlayer.isBrowser, false);
  assert.equal(legacyPlayer.canPlay, true);
  assert.equal(legacyPlayer.useEvents, true);
  assert.equal(legacyPlayer.reportState, true);
  assert.equal(legacyPlayer.usePrefetch, true);
  assert.equal(legacyPlayer.allowHistory, true);
  assert.equal(legacyPlayer.canViewTransfers, false, "legacy canUpload ignored");
  assert.equal(legacyPlayer.canUpload, false, "legacy canUpload ignored");
  assert.equal(legacyPlayer.canCancelTransfer, false, "legacy canUpload ignored");

  // In gateway mode the legacy listener keeps phones as remote-only controllers: no list edits or history.
  const remoteOnly = api.getSessionCapabilities({
    paired: true, role: "remote", deviceId: "d2", deviceName: "Phone", csrfToken: "c2", hostName: "Home", remoteOnly: true,
  });
  assert.equal(remoteOnly.allowRemoteControls, true);
  assert.equal(remoteOnly.canEditFavorites, false);
  assert.equal(remoteOnly.canEditWatchlist, false);
  assert.equal(remoteOnly.allowHistory, false);

  // Error classifier covers busy, rate_limited, expired, unavailable, not_found
  assert.equal(api.classifyPlaybackError({ status: 401, code: "unauthenticated" }).kind, "expired");
  const busy = api.classifyPlaybackError({ status: 503, code: "busy", retryAfterSec: 25 });
  assert.equal(busy.kind, "busy");
  assert.match(busy.title, /busy/i);
  assert.match(busy.message, /25 seconds/);
  assert.equal(api.classifyPlaybackError({ status: 503, code: "unavailable" }).kind, "unavailable");
  assert.equal(api.classifyPlaybackError({ status: 404, code: "not_found" }).kind, "not_found");
});

test("api.js caches BrowserSession CSRF token and logoutSession sends bodyless POST /logout", async () => {
  const api = await loadWebShare("assets/api.js", "?run=api-logout-1");
  const prevFetch = globalThis.fetch;
  const mockFetch = makeMockFetch((url) => {
    if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
    if (url === "/logout") return makeJsonResponse(200, { ok: true });
    return makeJsonResponse(404, { ok: false, error: "not_found" });
  });
  globalThis.fetch = mockFetch;
  try {
    const sess = await api.getSession();
    assert.equal(sess.role, "viewer");
    assert.equal(api.getCachedSession().csrfToken, VIEWER_SESSION.csrfToken);

    await api.logoutSession();
    const logoutReq = mockFetch.calls.find((c) => c.url === "/logout");
    assert.ok(logoutReq, "POST /logout called");
    assert.equal(logoutReq.method, "POST");
    assert.equal(logoutReq.init.credentials, "same-origin");
    assert.equal(logoutReq.init.headers["x-lumex-csrf"], VIEWER_SESSION.csrfToken);
    assert.equal(logoutReq.init.body, undefined, "POST /logout sends no unexpected request body");
    assert.equal(logoutReq.init.headers["Content-Type"], undefined);
    assert.equal(api.getCachedSession(), null, "session cleared after logout");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("bridge.js suppresses viewer transfers locally, shares playback history, and preserves future admin transfers", async () => {
  const api = await loadWebShare("assets/api.js", "?run=bridge-1");
  const { createWebBridge, BridgeError } = await loadWebShare("app-ui/bridge.js", "?run=bridge-1");

  const viewerFetch = makeMockFetch((url) => {
    if (url === "/api/library") {
      return makeJsonResponse(200, {
        movies: [
          { id: "m1", title: "Arrival", year: 2016, durationSec: 6960, resumeSec: 1200, playable: true, favorite: true, inWatchlist: false },
        ],
        continueWatching: ["m1"],
        watchlist: [],
      });
    }
    if (url === "/api/movie/m1") {
      return makeJsonResponse(200, {
        movieId: "m1",
        delivery: "hls",
        audioTracks: [],
        subtitleTracks: [],
        playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC" },
        remembered: { audioTrackId: "a2", subtitleTrackId: "s1" },
      });
    }
    if (url === "/api/favorite" || url === "/api/watchlist") {
      return makeJsonResponse(200, { ok: true, movieId: "m1", on: true });
    }
    return makeJsonResponse(500, { ok: false, error: "unexpected" });
  });

  const viewerBridge = createWebBridge({
    fetch: viewerFetch,
    csrfToken: () => VIEWER_SESSION.csrfToken,
    capabilities: () => api.getSessionCapabilities(VIEWER_SESSION),
  });

  const lib = await viewerBridge.getLibrary();
  assert.equal(lib.files.length, 1);
  assert.equal(lib.files[0].progress.positionSec, 1200);
  assert.deepEqual(lib.continueWatching, ["m1"]);

  const info = await viewerBridge.getMovieInfo("m1");
  assert.deepEqual(info.remembered, { audioTrackId: "a2", subtitleTrackId: "s1" }, "viewer keeps the host's remembered tracks");

  assert.equal(await viewerBridge.setFavorite("m1", false), true);
  assert.equal(await viewerBridge.setWatchlist("m1", true), true);

  const countBefore = viewerFetch.calls.length;
  await assert.rejects(viewerBridge.getTransfers(), (e) => e instanceof BridgeError && e.code === "forbidden" && e.status === 403);
  await assert.rejects(viewerBridge.uploadUrl({ url: "https://example.com/a.mkv" }), (e) => e instanceof BridgeError && e.code === "forbidden");
  await assert.rejects(viewerBridge.cancelTransfer("job1"), (e) => e instanceof BridgeError && e.code === "forbidden");
  assert.equal(viewerFetch.calls.length, countBefore, "viewer transfer calls never touch the network");

  // Simulated future admin retains transfer access through the same bridge.
  const adminFetch = makeMockFetch((url) => {
    if (url === "/api/transfers") return makeJsonResponse(200, { transfers: [{ id: "j1", title: "Dune", filename: "Dune.mkv", kind: "copyurl", status: "running", pct: 40, canCancel: true }] });
    if (url === "/api/transfers/url") return makeJsonResponse(200, { ok: true, jobId: "j2" });
    if (url === "/api/transfers/cancel") return makeJsonResponse(200, { ok: true });
    return makeJsonResponse(404, { ok: false, error: "not_found" });
  });
  const adminBridge = createWebBridge({
    fetch: adminFetch,
    csrfToken: () => ADMIN_SESSION.csrfToken,
    capabilities: () => api.getSessionCapabilities(ADMIN_SESSION),
  });
  const transfers = await adminBridge.getTransfers();
  assert.equal(transfers.length, 1);
  assert.equal((await adminBridge.uploadUrl({ url: "https://example.com/b.mkv" })).jobId, "j2");
  assert.equal((await adminBridge.cancelTransfer("j1")).ok, true);
});

test("view.js omits resume/progress controls when allowHistory is false", async () => {
  const view = await loadWebShare("app-ui/view.js", "?run=view-1");
  const { doc } = createFakeDocument({});
  const item = {
    id: "m1",
    name: "Blade Runner 2049",
    _parsed: { title: "Blade Runner 2049", year: "2017" },
    meta: { duration: 9840 },
    progress: { positionSec: 2400, durationSec: 9840 },
    playable: true,
    favorite: false,
    inWatchlist: true,
    badges: ["4K"],
  };
  const detail = view.buildMoviePage(doc, item, {
    role: "viewer",
    canEdit: true,
    canEditFavorites: true,
    canEditWatchlist: true,
    allowHistory: false,
  });
  const all = detail.all();
  const playBtn = all.find((n) => n.dataset.action === "play");
  assert.equal(playBtn.textContent, "Play", "never says Resume when history is off");
  assert.equal(all.find((n) => n.dataset.action === "play-start"), undefined, "no restart button when history is off");
  assert.equal(all.find((n) => n.classList.contains("card-poster-progress")), undefined, "no progress bar when history is off");
  assert.ok(all.find((n) => n.dataset.action === "favorite"));
  assert.ok(all.find((n) => n.dataset.action === "watchlist"));
});

// ---------- 4. End-to-end mocked runtime tests for app.js (Home UI) ----------

async function runAppScenario(runId, { fetchHandler, initialSearch = "", initialHash = "", phone = false }) {
  const { doc, byId } = createFakeDocument({
    sidebar: "aside",
    sidebarBackBtn: { tag: "button", disabled: true },
    brandBtn: "button",
    sidebarCloseBtn: "button",
    sidebarNav: "nav",
    sidebarScrim: "div",
    sidebarRail: "div",
    sidebarOpenBtn: "button",
    searchBox: "div",
    searchInput: "input",
    searchClear: "button",
    searchKbd: "span",
    phoneSearchSlot: "div",
    tabBar: "nav",
    meBadge: { tag: "span", hidden: true },
    addMovieBtn: { tag: "button", hidden: true },
    transfersWrap: { tag: "div", hidden: true },
    transfersBtn: "button",
    transfersBadge: { tag: "span", hidden: true },
    transfersPopover: { tag: "div", hidden: true },
    transfersSummary: "span",
    transfersList: "div",
    connectPhoneBtn: { tag: "button", hidden: true },
    screenChip: { tag: "button", hidden: true },
    screenChipName: "span",
    screenChipDot: "span",
    menuBtn: "button",
    menu: { tag: "div", hidden: true },
    menuDeviceName: "strong",
    menuHostName: "span",
    avatarInitial: "span",
    modeLink: { tag: "a", hidden: true },
    modeLinkLabel: "span",
    settingsBtn: "button",
    disconnectBtn: "button",
    disconnectBtnLabel: "span",
    connectionStatus: "p",
    connectionText: "span",
    mainPane: "div",
    libraryView: "div",
    pageTitle: "h2",
    home: "main",
    loading: "div",
    moviePage: { tag: "section", hidden: true },
    moviePageContent: "div",
    settingsDialog: "dialog",
    settingsClose: "button",
    subtitleSettings: "form",
    subtitlePreview: "div",
    subtitleColor: { tag: "select", value: "white" },
    subtitleBackground: { tag: "input", type: "checkbox", checked: false },
    subtitleSettingsError: { tag: "p", hidden: true },
    uploadDialog: "dialog",
    uploadDialogClose: "button",
    uploadForm: "form",
    uploadUrlInput: "input",
    uploadFilenameInput: "input",
    uploadDeepClean: { tag: "input", type: "checkbox", checked: false },
    uploadError: { tag: "p", hidden: true },
    uploadCancelBtn: "button",
    uploadSubmitBtn: "button",
    screenDialog: "dialog",
    screenDialogClose: "button",
    screenChoices: "div",
    downloadDialog: "dialog",
    downloadDialogClose: "button",
    downloadChoices: "div",
    screenChoicesEmpty: { tag: "p", hidden: true },
    connectDialog: "dialog",
    connectDialogClose: "button",
    connectQr: "div",
    connectExpiry: "p",
    pairDialog: "dialog",
    pairForm: "form",
    pairHostSubtitle: "p",
    pairCodeInput: "input",
    rolePlayerCard: "label",
    roleRemoteCard: "label",
    rolePlayerInput: { tag: "input", type: "radio" },
    roleRemoteInput: { tag: "input", type: "radio" },
    deviceNameInput: "input",
    guestCheckbox: { tag: "input", type: "checkbox" },
    pairError: { tag: "p", hidden: true },
    pairSubmitBtn: "button",
    toast: "div",
    toastText: "span",
  });

  const mockFetch = makeMockFetch(fetchHandler);
  const localStorage = createFakeStorage();
  const sessionStorage = createFakeStorage();
  const navigated = [];
  const sseUrls = [];
  const winListeners = new Map();
  const timers = new Set();

  const fakeWin = {
    location: {
      origin: "https://lumex.example",
      pathname: "/",
      search: initialSearch,
      hash: initialHash,
      href: `https://lumex.example/${initialSearch}${initialHash}`,
      replace(url) { navigated.push(url); },
      reload() { navigated.push("RELOAD"); },
    },
    fetch: mockFetch,
    scrollY: 0,
    scrollTo() {},
    // A phone matches every max-width query (the narrow sidebar and the tab bar).
    matchMedia: (query) => ({ matches: phone && /max-width/.test(query) }),
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); id.unref?.(); timers.add(id); return id; },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(winListeners.get(event.type) || [])]) fn(event);
    },
  };

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    history: globalThis.history,
    EventSource: globalThis.EventSource,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => { const id = origSetTimeout(fn, ms); id.unref?.(); timers.add(id); return id; };
  globalThis.clearTimeout = (id) => { timers.delete(id); origClearTimeout(id); };
  globalThis.window = fakeWin;
  globalThis.document = doc;
  globalThis.fetch = mockFetch;
  globalThis.localStorage = localStorage;
  globalThis.sessionStorage = sessionStorage;
  // A session history like the browser's: entries with state + URL, popstate on back/forward (async).
  const historyEntries = [{ state: null, url: `/${initialSearch}${initialHash}` }];
  const historyNav = { index: 0, leftApp: 0 };
  const showUrl = (url) => {
    const at = url.indexOf("#");
    fakeWin.location.hash = at < 0 ? "" : url.slice(at);
    fakeWin.location.href = `https://lumex.example${url}`;
  };
  const fakeHistory = {
    get state() { return historyEntries[historyNav.index].state; },
    get length() { return historyEntries.length; },
    pushState(state, _title, url) {
      historyEntries.splice(historyNav.index + 1);
      historyEntries.push({ state: structuredClone(state), url: url ?? historyEntries[historyNav.index].url });
      historyNav.index += 1;
      showUrl(historyEntries[historyNav.index].url);
    },
    replaceState(state, _title, url) {
      historyEntries[historyNav.index] = { state: structuredClone(state), url: url ?? historyEntries[historyNav.index].url };
      showUrl(historyEntries[historyNav.index].url);
    },
    go(delta) {
      const next = historyNav.index + delta;
      if (next < 0) { historyNav.leftApp += 1; return; }
      if (next >= historyEntries.length) return;
      historyNav.index = next;
      showUrl(historyEntries[next].url);
      setImmediate(() => fakeWin.dispatchEvent({ type: "popstate", state: historyEntries[next].state }));
    },
    back() { this.go(-1); },
    forward() { this.go(1); },
  };
  globalThis.history = fakeHistory;
  globalThis.EventSource = class FakeEventSource {
    constructor(url) { sseUrls.push(url); }
    addEventListener() {}
    close() {}
  };
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0" }, configurable: true });

  await loadWebShare("app-ui/app.js", `?run=${runId}`);
  await flushMicrotasks();

  return {
    doc,
    byId,
    mockFetch,
    localStorage,
    sessionStorage,
    navigated,
    sseUrls,
    fakeWin,
    history: fakeHistory,
    historyEntries,
    historyNav,
    cleanup() {
      for (const id of timers) origClearTimeout(id);
      globalThis.setTimeout = saved.setTimeout;
      globalThis.clearTimeout = saved.clearTimeout;
      globalThis.window = saved.window;
      globalThis.document = saved.document;
      globalThis.fetch = saved.fetch;
      globalThis.localStorage = saved.localStorage;
      globalThis.sessionStorage = saved.sessionStorage;
      globalThis.history = saved.history;
      globalThis.EventSource = saved.EventSource;
      if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
      else delete globalThis.navigator;
    },
  };
}

test("app.js viewer session: shared lists work, transfers/private calls suppressed, sign-out & expiry return to /login", async () => {
  let favoriteOn = false;
  let watchlistOn = false;
  const h = await runAppScenario("app-viewer-1", {
    fetchHandler: (url, init) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/library") {
        return makeJsonResponse(200, {
          movies: [
            {
              id: "m1",
              title: "Interstellar",
              year: 2014,
              durationSec: 10140,
              resumeSec: 3600,
              playable: true,
              delivery: "hls",
              posterUrl: "/api/poster/m1",
              backdropUrl: "/api/art/m1/backdrop",
              favorite: favoriteOn,
              inWatchlist: watchlistOn,
            },
          ],
          continueWatching: ["m1"],
          watchlist: watchlistOn ? ["m1"] : [],
        });
      }
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [],
          subtitleTracks: [],
          playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC", width: 3840, hdr: "HDR10" },
        });
      }
      if (url === "/api/favorite") {
        const body = JSON.parse(init.body);
        favoriteOn = body.on;
        return makeJsonResponse(200, { ok: true, movieId: body.movieId, on: body.on });
      }
      if (url === "/api/watchlist") {
        const body = JSON.parse(init.body);
        watchlistOn = body.on;
        return makeJsonResponse(200, { ok: true, movieId: body.movieId, on: body.on });
      }
      if (url === "/logout") return makeJsonResponse(200, { ok: true });
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });

  try {
    // Viewer UI hides transfers, remote controls, connect phone, and SSE status; menu says Sign out.
    assert.equal(h.byId.get("addMovieBtn").hidden, true);
    assert.equal(h.byId.get("transfersWrap").hidden, true);
    assert.equal(h.byId.get("connectPhoneBtn").hidden, true);
    assert.equal(h.byId.get("screenChip").hidden, true);
    assert.equal(h.byId.get("modeLink").hidden, true);
    assert.equal(h.byId.get("connectionStatus").hidden, true);
    assert.equal(h.byId.get("disconnectBtnLabel").textContent, "Sign out");
    assert.equal(h.byId.get("pairDialog").open, false);

    // Shared progress is visible and resumes from the movie page.
    const rows = h.byId.get("home").querySelectorAll("section");
    assert.equal(rows.some((r) => r.dataset.homeRow === "continue"), true, "Continue Watching for viewer");
    assert.ok(h.byId.get("home").querySelectorAll(".card-art-progress").length > 0);

    // Open detail sheet and toggle Favorites + Watchlist.
    const card = h.byId.get("home").querySelector(".home-grid .movie-card");
    assert.ok(card, "poster card rendered");
    card.click();
    await flushMicrotasks();

    const favBtn = h.byId.get("moviePageContent").querySelector('[data-action="favorite"]');
    const wlBtn = h.byId.get("moviePageContent").querySelector('[data-action="watchlist"]');
    assert.ok(favBtn && wlBtn, "viewer can edit Favorites and Watchlist");
    favBtn.click();
    await flushMicrotasks();
    wlBtn.click();
    await flushMicrotasks();

    const favReq = h.mockFetch.calls.find((c) => c.url === "/api/favorite");
    const wlReq = h.mockFetch.calls.find((c) => c.url === "/api/watchlist");
    assert.ok(favReq && wlReq);
    assert.equal(favReq.init.headers["x-lumex-csrf"], VIEWER_SESSION.csrfToken);
    assert.deepEqual(JSON.parse(favReq.init.body), { movieId: "m1", on: true });
    assert.equal(wlReq.init.headers["x-lumex-csrf"], VIEWER_SESSION.csrfToken);
    assert.deepEqual(JSON.parse(wlReq.init.body), { movieId: "m1", on: true });

    // Click Play -> opens embedded /player iframe with the shared startSec.
    const playBtn = h.byId.get("moviePageContent").querySelector('[data-action="play"]');
    playBtn.click();
    const frame = h.doc.getElementById("playerFrame");
    assert.ok(frame, "embedded player frame opened");
    assert.equal(frame.src, "/player?movieId=m1&startSec=3600");

    // Save subtitle settings in viewer mode -> kept in page memory, NEVER written to localStorage!
    h.byId.get("settingsBtn").click();
    h.byId.get("subtitleColor").value = "yellow";
    h.byId.get("subtitleSettings").requestSubmit();
    assert.equal(h.localStorage.writes.length, 0, "viewer never writes localStorage");

    // Verify ZERO private/transfer/SSE calls were ever made!
    assert.equal(h.sseUrls.length, 0, "viewer never opens /api/events SSE");
    const calledUrls = h.mockFetch.calls.map((c) => c.url);
    for (const forbidden of [
      "/api/transfers",
      "/api/transfers/url",
      "/api/transfers/cancel",
      "/api/screens",
      "/api/prefetch",
      "/api/invite",
      "/api/command",
      "/api/state",
      "/api/events",
      "/api/pair",
      "/api/unpair",
    ]) {
      assert.equal(calledUrls.includes(forbidden), false, `viewer must not call ${forbidden}`);
    }

    // Sign out -> POST /logout (no body, CSRF header), clears DOM, navigates to /login.
    h.byId.get("disconnectBtn").click();
    await flushMicrotasks();
    const logoutReq = h.mockFetch.calls.find((c) => c.url === "/logout");
    assert.ok(logoutReq, "viewer sign-out posts to /logout");
    assert.equal(logoutReq.init.headers["x-lumex-csrf"], VIEWER_SESSION.csrfToken);
    assert.equal(logoutReq.init.body, undefined);
    assert.equal(h.doc.getElementById("playerFrame"), null, "player frame closed on sign-out");
    assert.equal(h.byId.get("home").children.length, 0, "home DOM cleared on sign-out");
    assert.deepEqual(h.navigated, ["/login"]);
  } finally {
    h.cleanup();
  }
});

test("app.js gives each screen an address: Back/Forward, reload and deep links work", async () => {
  const library = () => makeJsonResponse(200, {
    movies: [
      { id: "m1", title: "Arrival", year: 2016, playable: true, delivery: "hls", favorite: true },
      { id: "m2", title: "Blade Runner", year: 1982, playable: true, delivery: "hls" },
    ],
    watchlist: [],
  });
  const fetchHandler = (url) => {
    if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
    if (url === "/api/library") return library();
    return makeJsonResponse(404, { ok: false, error: "not_found" });
  };
  const moviePageOpen = (h) => h.byId.get("moviePage").hidden === false;
  const settle = () => flushMicrotasks();

  const h = await runAppScenario("app-routes-1", { fetchHandler });
  try {
    assert.equal(h.fakeWin.location.hash, "", "Home has the bare address");
    assert.equal(h.history.state?.lumexRoute?.view, "all");

    // A sidebar list gets its own entry; Back returns Home.
    h.byId.get("sidebarNav").querySelector('[data-sidebar-filter="favorites"]').click();
    await settle();
    assert.equal(h.fakeWin.location.hash, "#/favorites");
    assert.equal(h.byId.get("pageTitle").textContent, "Favorites");

    // A movie from that list: Back closes it to the list, Back again to Home, Forward reopens.
    h.byId.get("home").querySelector(".movie-card").click();
    await settle();
    assert.equal(h.fakeWin.location.hash, "#/movie/m1");
    assert.equal(moviePageOpen(h), true);
    h.history.back();
    await settle();
    assert.equal(moviePageOpen(h), false);
    assert.equal(h.fakeWin.location.hash, "#/favorites");
    assert.equal(h.byId.get("pageTitle").textContent, "Favorites");
    h.history.back();
    await settle();
    assert.equal(h.fakeWin.location.hash, "");
    assert.equal(h.byId.get("pageTitle").textContent, "");
    h.history.forward();
    await settle();
    h.history.forward();
    await settle();
    assert.equal(moviePageOpen(h), true, "Forward reopens the movie");

    // The page's own close button steps back like browser Back.
    h.byId.get("sidebarBackBtn").click();
    await settle();
    assert.equal(moviePageOpen(h), false);
    assert.equal(h.fakeWin.location.hash, "#/favorites");

    // Search: one entry for the whole query; clearing steps back to the list.
    const input = h.byId.get("searchInput");
    for (const value of ["b", "bl", "bla"]) {
      input.value = value;
      input.dispatchEvent({ type: "input", target: input, bubbles: false });
    }
    await settle();
    assert.equal(h.fakeWin.location.hash, "#/search/bla");
    const depth = h.historyNav.index;
    input.value = "";
    input.dispatchEvent({ type: "input", target: input, bubbles: false });
    await settle();
    assert.equal(h.historyNav.index, depth - 1, "clearing the search unwinds its entry");
    assert.equal(h.fakeWin.location.hash, "#/favorites");
    assert.equal(input.value, "");
    assert.equal(h.historyNav.leftApp, 0, "Back never left the app");

    // Playing adds an entry at the same address: Back asks the player to stop (it saves the resume point).
    h.byId.get("home").querySelector(".movie-card").click();
    await settle();
    h.byId.get("moviePageContent").querySelector('[data-action="play"]').click();
    const frame = h.doc.getElementById("playerFrame");
    assert.ok(frame, "player opened");
    assert.equal(h.history.state?.lumexRoute?.player, true);
    assert.equal(h.fakeWin.location.hash, "#/movie/m1");
    let stops = 0;
    frame.contentWindow = { lumexStopFromHost: () => { stops += 1; } };
    h.history.back();
    await settle();
    assert.equal(stops, 1, "Back stops through the player");
    assert.equal(moviePageOpen(h), true, "the movie page stays under the player");
    // The player reports closed after saving: the frame goes and history stays put.
    const index = h.historyNav.index;
    h.fakeWin.dispatchEvent({ type: "message", origin: "https://lumex.example", source: frame.contentWindow, data: { type: "lumex-player-closed" } });
    await settle();
    assert.equal(h.doc.getElementById("playerFrame"), null);
    assert.equal(h.historyNav.index, index);

    // The player's own Stop drops its entry, so the next Back closes the movie page.
    h.byId.get("moviePageContent").querySelector('[data-action="play"]').click();
    const frame2 = h.doc.getElementById("playerFrame");
    frame2.contentWindow = {};
    h.fakeWin.dispatchEvent({ type: "message", origin: "https://lumex.example", source: frame2.contentWindow, data: { type: "lumex-player-closed" } });
    await settle();
    assert.equal(h.history.state?.lumexRoute?.player, false);
    assert.equal(h.fakeWin.location.hash, "#/movie/m1");
  } finally {
    h.cleanup();
  }

  // A deep link (or reload) opens the movie; closing it shows Home without leaving the site.
  const deep = await runAppScenario("app-routes-2", { fetchHandler, initialHash: "#/movie/m2" });
  try {
    assert.equal(moviePageOpen(deep), true, "deep link opens the movie page");
    deep.byId.get("sidebarBackBtn").click();
    await settle();
    assert.equal(moviePageOpen(deep), false);
    assert.equal(deep.fakeWin.location.hash, "");
    assert.equal(deep.historyNav.leftApp, 0);
  } finally {
    deep.cleanup();
  }

  // A stale link to a movie that is gone falls back to Home.
  const stale = await runAppScenario("app-routes-3", { fetchHandler, initialHash: "#/movie/gone" });
  try {
    assert.equal(moviePageOpen(stale), false);
    assert.equal(stale.fakeWin.location.hash, "");
  } finally {
    stale.cleanup();
  }
});

test("app.js redirects to /login and clears view when GET /api/session returns 401 unauthenticated", async () => {
  const h = await runAppScenario("app-expired-1", {
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(401, { ok: false, error: "unauthenticated" });
      return makeJsonResponse(401, { ok: false, error: "unauthenticated" });
    },
  });
  try {
    assert.deepEqual(h.navigated, ["/login"]);
    assert.equal(h.byId.get("pairDialog").open, false);
    assert.equal(h.byId.get("home").children.length, 0);
    assert.equal(h.mockFetch.calls.map((c) => c.url).join(","), "/api/session");
  } finally {
    h.cleanup();
  }
});

test("app.js preserves transfer UI for a simulated future admin session", async () => {
  const h = await runAppScenario("app-admin-1", {
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, ADMIN_SESSION);
      if (url === "/api/library") return makeJsonResponse(200, { movies: [], watchlist: [] });
      if (url === "/api/transfers") {
        return makeJsonResponse(200, {
          transfers: [{ id: "t1", title: "Dune", filename: "Dune.mkv", kind: "copyurl", status: "running", pct: 60, canCancel: true }],
        });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  try {
    assert.equal(h.byId.get("addMovieBtn").hidden, false, "admin sees Add movie");
    assert.equal(h.byId.get("transfersWrap").hidden, false, "admin sees Transfers");
    assert.equal(h.byId.get("transfersBadge").hidden, false);
    assert.equal(h.byId.get("transfersBadge").textContent, "1");
    assert.equal(h.mockFetch.calls.some((c) => c.url === "/api/transfers"), true);
  } finally {
    h.cleanup();
  }
});

test("app.js on a phone: a Home / Search / Me tab bar, with the lists and settings under Me", async () => {
  const h = await runAppScenario("app-phone-tabs-1", {
    phone: true,
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, ADMIN_SESSION);
      if (url === "/api/library") return makeJsonResponse(200, { movies: [], watchlist: [] });
      if (url === "/api/transfers") {
        return makeJsonResponse(200, {
          transfers: [{ id: "t1", title: "Dune", filename: "Dune.mkv", kind: "copyurl", status: "running", pct: 60, canCancel: true }],
        });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  const settle = () => flushMicrotasks();
  const tab = (name) => {
    const btn = h.doc.createElement("button");
    btn.dataset.tab = name;
    h.byId.get("tabBar").append(btn);
    return btn;
  };
  try {
    await settle();
    const body = h.doc.body;
    assert.equal(body.classList.contains("phone-tabs"), true);
    assert.equal(h.byId.get("searchBox").parentNode, h.byId.get("phoneSearchSlot"), "the search field moves out of the sidebar");
    assert.equal(h.byId.get("meBadge").hidden, false, "active transfers badge the Me tab");
    assert.equal(h.byId.get("meBadge").textContent, "1");

    const me = tab("me");
    me.click();
    await settle();
    assert.equal(h.fakeWin.location.hash, "#/me");
    assert.equal(me.attributes["aria-current"], "page");
    const home = h.byId.get("home");
    assert.equal(home.querySelectorAll(".me-page").length, 1);
    const actions = home.querySelectorAll("[data-me-action]").map((n) => n.dataset.meAction);
    assert.deepEqual(actions, ["add-movie", "settings", "sign-out"]);
    assert.deepEqual(home.querySelectorAll("[data-me-view]").map((n) => n.dataset.meView), ["favorites", "watchlist"]);
    assert.equal(home.querySelectorAll(".transfer-row").length, 1, "transfers list inline on Me");

    home.querySelector('[data-me-view="favorites"]').click();
    await settle();
    assert.equal(h.fakeWin.location.hash, "#/favorites");
    assert.equal(me.attributes["aria-current"], "page", "a list opened from Me keeps the Me tab lit");

    tab("me").click();
    await settle();
    home.querySelector('[data-me-action="settings"]').click();
    assert.equal(h.byId.get("settingsDialog").open, true, "Subtitle appearance opens Settings");
    h.byId.get("settingsDialog").close();

    tab("search").click();
    await settle();
    assert.equal(h.fakeWin.location.hash, "#/search");
    assert.equal(body.classList.contains("tab-search"), true);
    assert.equal(h.byId.get("searchInput").focused, true, "the Search tab raises the keyboard");

    tab("home").click();
    await settle();
    assert.equal(h.fakeWin.location.hash, "");
    assert.equal(body.classList.contains("tab-search"), false);
  } finally {
    h.cleanup();
  }
});

// ---------- 5. End-to-end mocked runtime tests for player.js ----------

async function runPlayerScenario(runId, { search = "?movieId=m1", fetchHandler, hostFrame = null, canPlayType, userAgent = "Mozilla/5.0" }) {
  const { doc, byId } = createFakeDocument({
    roleMismatchView: { tag: "main", hidden: true },
    playerStage: { tag: "main", hidden: true },
    videoEl: "video",
    subtitleOverlay: "div",
    subtitleText: { tag: "div", hidden: true },
    infoPanel: { tag: "aside", hidden: true },
    infoClose: "button",
    infoRows: "dl",
    streamGraph: "canvas",
    streamLogCopy: "button",
    bufferingOverlay: { tag: "div", hidden: true },
    gestureOverlay: { tag: "div", hidden: true },
    gestureMovieTitle: "p",
    playFullscreenBtn: "button",
    errorOverlay: { tag: "div", hidden: true },
    errorTitle: "p",
    errorMessage: "p",
    retryBtn: "button",
    errorReadyBtn: "button",
    hudTop: "header",
    stopBtn: "button",
    hudCenterTransport: "div",
    backBtn: "button",
    playPauseBtn: "button",
    playPausePath: "path",
    forwardBtn: "button",
    hudBottom: "section",
    hudMovieTitle: "h1",
    hudMovieMeta: "span",
    muteBtn: "button",
    volumeWavesPath: "path",
    volumeRange: { tag: "input", value: "100" },
    audioWrap: { tag: "div", hidden: true },
    audioBtn: "button",
    audioMenu: { tag: "div", hidden: true },
    audioList: "div",
    subtitleWrap: { tag: "div", hidden: true },
    subtitleBtn: "button",
    subtitleMenu: { tag: "div", hidden: true },
    subtitleTracksView: { tag: "div", hidden: false },
    subtitleSettingsView: { tag: "div", hidden: true },
    subSettingsBtn: "button",
    subSettingsBack: "button",
    subtitleList: "div",
    subSize: { tag: "input", value: "100", attributes: { min: "50", max: "200" } },
    subSizeOut: "output",
    subBrightness: { tag: "input", value: "100", attributes: { min: "20", max: "100" } },
    subBrightnessOut: "output",
    subHeight: { tag: "input", value: "0", attributes: { min: "-8", max: "80" } },
    subHeightOut: "output",
    qualityWrap: { tag: "div", hidden: true },
    qualityBtn: "button",
    qualityMenu: { tag: "div", hidden: true },
    qualityList: "div",
    qualityCustomPanel: { tag: "div", hidden: true },
    qualityBitrate: { tag: "input", value: "40", attributes: { min: "4", max: "100" } },
    qualityBitrateOut: "output",
    qualityBitrateApply: "button",
    infoBtn: "button",
    airplayBtn: { tag: "button", hidden: true },
    pipBtn: { tag: "button", hidden: true },
    rotateBtn: { tag: "button", hidden: true },
    fullscreenBtn: "button",
    fullscreenPath: "path",
    seekPreview: { tag: "output", hidden: true },
    elapsedLabel: "span",
    seekRange: { tag: "input", value: "0" },
    durationLabel: "span",
  });
  if (canPlayType) byId.get("videoEl").canPlayType = canPlayType;
  byId.get("errorTitle").textContent = "Playback error";

  const mockFetch = makeMockFetch(fetchHandler);
  const localStorage = createFakeStorage();
  const sessionStorage = createFakeStorage();
  const navigated = [];
  const parentMessages = [];
  const sseUrls = [];
  const timers = new Set();

  const fakeParent = hostFrame
    ? {
        location: { origin: "https://lumex.example" },
        postMessage(msg) { parentMessages.push(msg); },
      }
    : null;

  const fakeWin = {
    location: {
      origin: "https://lumex.example",
      pathname: "/player",
      search,
      hash: "",
      replace(url) { navigated.push(url); },
      reload() { navigated.push("RELOAD"); },
    },
    parent: fakeParent || null,
    frameElement: hostFrame ? { ...hostFrame, ownerDocument: doc } : null,
    fetch: mockFetch,
    scrollTo() {},
    matchMedia: () => ({ matches: false }),
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); id.unref?.(); timers.add(id); return id; },
    clearTimeout: (id) => { timers.delete(id); clearTimeout(id); },
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); id.unref?.(); timers.add(id); return id; },
    clearInterval: (id) => { timers.delete(id); clearInterval(id); },
    addEventListener() {},
    removeEventListener() {},
  };
  if (!fakeParent) fakeWin.parent = fakeWin;

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    EventSource: globalThis.EventSource,
    HTMLMediaElement: globalThis.HTMLMediaElement,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };

  globalThis.window = fakeWin;
  globalThis.document = doc;
  globalThis.fetch = mockFetch;
  globalThis.localStorage = localStorage;
  globalThis.sessionStorage = sessionStorage;
  globalThis.HTMLMediaElement = { HAVE_FUTURE_DATA: 3 };
  globalThis.EventSource = class FakeEventSource {
    constructor(url) { sseUrls.push(url); }
    addEventListener() {}
    close() {}
  };
  Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });

  await loadWebShare("assets/player.js", `?run=${runId}`);
  await flushMicrotasks();

  return {
    doc,
    byId,
    mockFetch,
    localStorage,
    sessionStorage,
    navigated,
    parentMessages,
    sseUrls,
    cleanup() {
      for (const id of timers) { clearTimeout(id); clearInterval(id); }
      globalThis.window = saved.window;
      globalThis.document = saved.document;
      globalThis.fetch = saved.fetch;
      globalThis.localStorage = saved.localStorage;
      globalThis.sessionStorage = saved.sessionStorage;
      globalThis.EventSource = saved.EventSource;
      globalThis.HTMLMediaElement = saved.HTMLMediaElement;
      if (saved.navigator) Object.defineProperty(globalThis, "navigator", saved.navigator);
      else delete globalThis.navigator;
    },
  };
}

test("player.js viewer playback starts HLS without SSE, /api/state, or localStorage writes", async () => {
  const h = await runPlayerScenario("player-viewer-ok-1", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Arrival", year: 2016, durationSec: 6960, delivery: "hls" } },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [{ id: "a1", label: "English", codec: "aac", delivered: "copy", default: true }],
          subtitleTracks: [{ id: "s1", label: "English", available: true }],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
        });
      }
      if (url === "/api/stream/m1") {
        return makeJsonResponse(200, { token: "stream-tok-xyz", idleTimeoutSec: 600 });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });

  try {
    assert.equal(h.byId.get("roleMismatchView").hidden, true, "viewer role is accepted by player");
    assert.equal(h.byId.get("playerStage").hidden, false);
    assert.equal(h.byId.get("hudMovieTitle").textContent, "Arrival");
    assert.match(h.byId.get("videoEl").src, /^\/s\/stream-tok-xyz\/hls\/m1\/master\.m3u8\?/);
    assert.equal(h.byId.get("errorOverlay").hidden, true);

    // Opening subtitle settings switches the popup to Size/Height/Brightness and disables HUD subtitle lift.
    h.byId.get("subtitleBtn").click();
    h.byId.get("subSettingsBtn").click();
    assert.equal(h.byId.get("subtitleTracksView").hidden, true);
    assert.equal(h.byId.get("subtitleSettingsView").hidden, false);
    assert.equal(h.byId.get("playerStage").classList.contains("sub-settings-open"), true);

    // Adjusting subtitle size, height (including below 0), and brightness in viewer mode stays in page memory only.
    h.byId.get("subSize").value = "130";
    h.byId.get("subSize").dispatchEvent({ type: "input", bubbles: false });
    assert.equal(h.byId.get("subSizeOut").textContent, "130%");
    assert.equal(h.byId.get("playerStage").style.getPropertyValue("--sub-scale"), "1.3");

    h.byId.get("subHeight").value = "-8";
    h.byId.get("subHeight").dispatchEvent({ type: "input", bubbles: false });
    assert.equal(h.byId.get("subHeightOut").textContent, "-8%");
    assert.equal(h.byId.get("playerStage").style.getPropertyValue("--sub-raise"), "-8");

    h.byId.get("subBrightness").value = "80";
    h.byId.get("subBrightness").dispatchEvent({ type: "input", bubbles: false });
    assert.equal(h.localStorage.writes.length, 0, "viewer never writes subtitle style to localStorage");

    // Returning from subtitle settings restores tracks view and removes sub-settings-open.
    h.byId.get("subSettingsBack").click();
    assert.equal(h.byId.get("subtitleTracksView").hidden, false);
    assert.equal(h.byId.get("subtitleSettingsView").hidden, true);
    assert.equal(h.byId.get("playerStage").classList.contains("sub-settings-open"), false);

    // Stopping playback closes frame without calling POST /api/state.
    h.byId.get("stopBtn").click();
    await flushMicrotasks();
    assert.equal(h.sseUrls.length, 0, "viewer player never opens /api/events");
    const calledUrls = h.mockFetch.calls.map((c) => c.url);
    assert.equal(calledUrls.includes("/api/state"), false, "viewer player never posts /api/state");
    assert.equal(calledUrls.includes("/api/tracks"), false, "viewer player posts /api/tracks only for a track pick");
    assert.equal(calledUrls.includes("/api/events"), false);
    assert.equal(h.parentMessages.some((m) => m.type === "lumex-player-closed"), true);
  } finally {
    h.cleanup();
  }
});

test("player.js shows clear busy state with retry guidance when all playback slots are busy", async () => {
  const h = await runPlayerScenario("player-viewer-busy-1", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Heat", year: 1995, delivery: "hls" } },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [],
          subtitleTracks: [],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
        });
      }
      if (url === "/api/stream/m1") {
        return makeJsonResponse(503, { ok: false, error: "busy", retryAfterSec: 45 });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });

  try {
    assert.equal(h.byId.get("errorOverlay").hidden, false);
    assert.equal(h.byId.get("errorTitle").textContent, "All playback slots are busy");
    assert.match(h.byId.get("errorMessage").textContent, /45 seconds/);
    assert.equal(h.navigated.length, 0, "busy state does not kick viewer to login");
  } finally {
    h.cleanup();
  }
});

test("player.js stops playback, clears view, and returns to /login on session expiry", async () => {
  let expired = false;
  const h = await runPlayerScenario("player-viewer-expired-1", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    fetchHandler: (url) => {
      if (url === "/api/session") {
        return expired
          ? makeJsonResponse(401, { ok: false, error: "unauthenticated" })
          : makeJsonResponse(200, VIEWER_SESSION);
      }
      if (url === "/api/library") {
        return makeJsonResponse(200, { movies: [{ id: "m1", title: "Dune", delivery: "hls", playable: true }], watchlist: [] });
      }
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [],
          subtitleTracks: [],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
        });
      }
      if (url === "/api/stream/m1") {
        return makeJsonResponse(200, { token: "stream-tok-exp", idleTimeoutSec: 600 });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });

  try {
    assert.match(h.byId.get("videoEl").src, /^\/s\/stream-tok-exp\/hls\/m1\/master\.m3u8\?/);
    assert.equal(h.byId.get("playerStage").hidden, false);

    // Mid-playback media error when session has expired -> stop media, clear stage/title, redirect to /login.
    expired = true;
    h.byId.get("videoEl").error = { code: 2 };
    h.byId.get("videoEl").dispatchEvent({ type: "error", bubbles: false });
    await flushMicrotasks();

    assert.equal(h.byId.get("videoEl").src, "", "video src cleared on expiry");
    assert.equal(h.byId.get("playerStage").hidden, true, "stage hidden on expiry");
    assert.equal(h.byId.get("hudMovieTitle").textContent, "", "title cleared on expiry");
    assert.deepEqual(h.navigated, ["/login"]);
    assert.equal(h.sessionStorage.getItem("lumex_web_share_login_notice"), "expired");
  } finally {
    h.cleanup();
  }
});

test("app.js handles embedded player expiry, unavailable library retry, and legacy paired compatibility without canUpload", async () => {
  // 1. Embedded player sends lumex-player-expired -> closes frame, clears view, redirects to /login.
  let libraryDown = true;
  const h = await runAppScenario("app-unavailable-and-expiry-1", {
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/library") {
        if (libraryDown) return makeJsonResponse(503, { ok: false, error: "unavailable" });
        return makeJsonResponse(200, {
          movies: [{ id: "m1", title: "Arrival", year: 2016, playable: true, delivery: "hls" }],
          watchlist: [],
        });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  try {
    // Unavailable state renders with Try again button and recovers on click.
    const retryBtn = h.byId.get("home").querySelector('[data-action="retry-library"]');
    assert.ok(retryBtn, "unavailable state offers retry button");
    libraryDown = false;
    retryBtn.click();
    await flushMicrotasks();
    assert.ok(h.byId.get("home").querySelector(".movie-card"), "library loads on retry");

    // Open embedded player and simulate lumex-player-expired message from iframe.
    h.byId.get("home").querySelector(".movie-card").click();
    await flushMicrotasks();
    h.byId.get("moviePageContent").querySelector('[data-action="play"]').click();
    const frame = h.doc.getElementById("playerFrame");
    assert.ok(frame);
    const fakeFrameWindow = {};
    frame.contentWindow = fakeFrameWindow;
    h.fakeWin.dispatchEvent({
      type: "message",
      origin: "https://lumex.example",
      source: fakeFrameWindow,
      data: { type: "lumex-player-expired" },
    });
    assert.equal(h.doc.getElementById("playerFrame"), null, "player frame removed on expiry");
    assert.equal(h.byId.get("home").children.length, 0, "home DOM cleared on expiry");
    assert.deepEqual(h.navigated, ["/login"]);
  } finally {
    h.cleanup();
  }

  // 2. Legacy paired player preserves native features while ignoring legacy canUpload grant.
  const legacy = await runAppScenario("app-legacy-compat-1", {
    fetchHandler: (url) => {
      if (url === "/api/session") {
        return makeJsonResponse(200, {
          paired: true,
          role: "player",
          deviceId: "dev1",
          deviceName: "Living Room TV",
          csrfToken: "legacy-csrf",
          hostName: "Studio",
          canUpload: true, // Legacy grant must NOT unlock transfer UI!
        });
      }
      if (url === "/api/library") {
        return makeJsonResponse(200, {
          movies: [{ id: "m1", title: "Heat", year: 1995, durationSec: 10200, resumeSec: 1200, playable: true }],
          continueWatching: ["m1"],
          watchlist: [],
        });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  try {
    assert.equal(legacy.byId.get("connectPhoneBtn").hidden, false, "legacy player keeps Connect phone");
    assert.equal(legacy.byId.get("disconnectBtnLabel").textContent, "Disconnect");
    assert.equal(legacy.sseUrls.includes("/api/events"), true, "legacy player keeps SSE events");
    assert.equal(legacy.byId.get("home").querySelectorAll('[data-home-row="continue"]').length, 1, "legacy player keeps Continue Watching");
    assert.equal(legacy.byId.get("addMovieBtn").hidden, true, "legacy canUpload grant ignored");
    assert.equal(legacy.byId.get("transfersWrap").hidden, true, "legacy canUpload grant ignored");
    assert.equal(legacy.mockFetch.calls.some((c) => c.url === "/api/transfers"), false, "no /api/transfers call for legacy canUpload");
  } finally {
    legacy.cleanup();
  }
});

test("player.js handles 401/503/404 during embedded playback and on initial session check", async () => {
  // Embedded player receiving 401 on GET /api/stream/:id notifies parent with lumex-player-expired.
  const exp = await runPlayerScenario("player-embedded-expired-1", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Arrival", delivery: "hls" } },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [],
          subtitleTracks: [],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
        });
      }
      if (url === "/api/stream/m1") {
        return makeJsonResponse(401, { ok: false, error: "unauthenticated" });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  try {
    assert.equal(exp.parentMessages.some((m) => m.type === "lumex-player-expired"), true);
    assert.equal(exp.byId.get("playerStage").hidden, true);
  } finally {
    exp.cleanup();
  }

  // Standalone player receiving 503 unavailable on GET /api/session shows clean error instead of legacy pairing redirect.
  const down = await runPlayerScenario("player-unavailable-1", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    fetchHandler: () => makeJsonResponse(503, { ok: false, error: "unavailable" }),
  });
  try {
    assert.equal(down.byId.get("playerStage").hidden, false);
    assert.equal(down.byId.get("errorOverlay").hidden, false);
    assert.equal(down.byId.get("errorTitle").textContent, "Lumex is unavailable");
    assert.equal(down.navigated.length, 0);
  } finally {
    down.cleanup();
  }
});

test("original-only (MP4) movies are listed as needing a clean and never opened by the player", async () => {
  const movie = { id: "m1", title: "Clip", playable: true, delivery: "original" };
  const api = await loadWebShare("assets/api.js", "?run=original-only");
  const h = await runPlayerScenario("player-original-only", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: movie },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/library") return makeJsonResponse(200, { movies: [movie, { id: "m2", title: "Ok", playable: true, delivery: "hls" }] });
      if (url === "/api/movie/m1") return makeJsonResponse(200, { movieId: "m1", delivery: "original", audioTracks: [], subtitleTracks: [] });
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  try {
    assert.equal(h.byId.get("errorTitle").textContent, "Clean this movie first");
    assert.ok(!h.byId.get("videoEl").src);
    assert.equal(h.mockFetch.calls.some((c) => c.url.startsWith("/api/stream/")), false, "no playback slot is taken");
    const { movies } = await api.getLibrary();
    assert.deepEqual(movies.map((m) => m.playable), [false, true]);
    assert.equal(movies[0].unplayableReason, api.ORIGINAL_ONLY_REASON);
  } finally {
    h.cleanup();
  }
});

test("bridge.js refreshes a stale CSRF token once for list edits", async () => {
  const api = await loadWebShare("assets/api.js", "?run=bridge-csrf");
  const { createWebBridge } = await loadWebShare("app-ui/bridge.js", "?run=bridge-csrf");
  let token = "stale";
  const fetch = makeMockFetch((url, init) => init.headers["x-lumex-csrf"] === "fresh"
    ? makeJsonResponse(200, { ok: true })
    : makeJsonResponse(403, { ok: false, error: "forbidden" }));
  let refreshes = 0;
  const bridge = createWebBridge({
    fetch,
    csrfToken: () => token,
    refreshCsrf: async () => { refreshes += 1; token = "fresh"; return token; },
    capabilities: () => api.getSessionCapabilities(VIEWER_SESSION),
  });
  assert.equal(await bridge.setWatchlist("m1", true), true);
  assert.equal(refreshes, 1);
  assert.deepEqual(fetch.calls.map((c) => c.init.headers["x-lumex-csrf"]), ["stale", "fresh"]);

  // A second rejection with an unchanged token is surfaced instead of looping.
  token = "stale";
  const stuck = createWebBridge({
    fetch,
    csrfToken: () => token,
    refreshCsrf: async () => { refreshes += 1; return token; },
    capabilities: () => api.getSessionCapabilities(VIEWER_SESSION),
  });
  await assert.rejects(stuck.setFavorite("m1", true));
  assert.equal(refreshes, 2);
});

test("player.js fetches paged WebVTT subtitles, renders active cues, and loads new pages on seek", async () => {
  const token = "S".repeat(32);
  const subRequests = [];
  const makeVttResponse = (vtt) => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === "content-type" ? "text/vtt; charset=utf-8" : null) },
    text: async () => vtt,
    json: async () => { throw new Error("not json"); },
  });
  const env = await runPlayerScenario("player-paged-subs-1", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Arrival", delivery: "hls" } },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [],
          subtitleTracks: [{ id: "s0", label: "English", available: true, language: "eng", pageSeconds: 30 }],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
        });
      }
      if (url === "/api/stream/m1") return makeJsonResponse(200, { token, idleTimeoutSec: 30 });
      if (url === `/s/${token}/subs/m1/s0.vtt?page=0`) {
        subRequests.push(url);
        return makeVttResponse("WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<i>Hello</i> &amp; welcome\n");
      }
      if (url === `/s/${token}/subs/m1/s0.vtt?page=1`) {
        subRequests.push(url);
        return makeVttResponse("WEBVTT\n\n00:00:31.000 --> 00:00:34.000\nSecond page\n");
      }
      if (url === `/s/${token}/subs/m1/s0.vtt?page=4`) {
        subRequests.push(url);
        return makeVttResponse("WEBVTT\n\n00:02:04.000 --> 00:02:07.000\nAfter seek\n");
      }
      if (url === `/s/${token}/subs/m1/s0.vtt?page=5`) {
        subRequests.push(url);
        return makeVttResponse("WEBVTT\n");
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  try {
    const video = env.byId.get("videoEl");
    const subText = env.byId.get("subtitleText");
    const subList = env.byId.get("subtitleList");
    // Subtitle menu has "Off" and "English"
    assert.equal(subList.children.length, 2);
    video.currentTime = 2;
    // Select English (second option)
    subList.children[1].click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(subRequests.includes(`/s/${token}/subs/m1/s0.vtt?page=0`), true, "fetches page 0");
    assert.equal(subRequests.includes(`/s/${token}/subs/m1/s0.vtt?page=1`), true, "prefetches page 1");
    assert.equal(subText.hidden, false, "renders active cue at t=2s");
    assert.equal(subText.children.length, 1);
    assert.equal(subText.children[0].textContent, "Hello & welcome");

    // Advance past cue end -> clears overlay
    video.currentTime = 10;
    video.dispatchEvent({ type: "timeupdate", bubbles: false });
    assert.equal(subText.hidden, true, "hides overlay when no cue is active");

    // Seek to 125s -> fetches page 4 and renders its cue
    video.currentTime = 125;
    video.dispatchEvent({ type: "seeked", bubbles: false });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(subRequests.includes(`/s/${token}/subs/m1/s0.vtt?page=4`), true, "fetches page 4 on seek");
    assert.equal(subText.hidden, false, "renders active cue at t=125s");
    assert.equal(subText.children[0].textContent, "After seek");

    // Turn subtitles off -> clears overlay
    subList.children[0].click();
    assert.equal(subText.hidden, true, "clears overlay when Off selected");
  } finally {
    env.cleanup();
  }
});

test("viewer retries a rejected Dolby copy as AAC, preserving position and admission", async () => {
  const h = await runPlayerScenario("viewer-dolby-retry", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Movie", delivery: "hls" } },
    fetchHandler(url) {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/stream/m1") return makeJsonResponse(200, { token: "same" });
      if (url === "/api/movie/m1") return makeJsonResponse(200, {
        movieId: "m1", delivery: "hls", sourceVideo: { codec: "h264" },
        audioTracks: [{ id: "a0", label: "English", codec: "E-AC-3", delivered: "copy" }],
        subtitleTracks: [], playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
      });
      return makeJsonResponse(404, {});
    },
  });
  try {
    const video = h.byId.get("videoEl");
    const first = new URL(video.src, "https://lumex.example");
    assert.equal(first.pathname, "/s/same/hls/m1/master.m3u8");
    assert.equal(first.searchParams.has("aacOnly"), false);
    assert.equal(h.byId.get("qualityWrap").hidden, false);
    video.dispatchEvent({ type: "loadedmetadata" });
    video.currentTime = 42;
    for (const aac of [true]) {
      video.error = { code: 3 };
      video.dispatchEvent({ type: "error" });
      await flushMicrotasks();
      const url = new URL(video.src, "https://lumex.example");
      assert.equal(url.pathname, "/s/same/hls/m1/master.m3u8");
      assert.equal(url.searchParams.get("start"), "42.000");
      assert.equal(url.searchParams.get("audio"), "a0");
      assert.equal(url.searchParams.has("aacOnly"), aac);
    }
    assert.equal(h.mockFetch.calls.filter(c => c.url === "/api/stream/m1").length, 1);
  } finally { h.cleanup(); }
});

test("player.js releases handed-off detail preload store and stream token when movie info fails", async () => {
  const clearedReasons = [];
  let consumed = false;
  const preload = {
    movieId: "m1",
    startSec: 0,
    streamToken: "tok_handed_early",
    store: {
      hasData: true,
      coversTime: () => true,
      clear: (reason) => { clearedReasons.push(reason); },
    },
    markConsumed: () => { consumed = true; },
    releaseOrClear: () => {},
  };
  const h = await runPlayerScenario("viewer-preload-fail-cleanup", {
    hostFrame: {
      lumexInitialMovie: { id: "m1", title: "Movie", delivery: "hls" },
      lumexPreload: preload,
    },
    fetchHandler(url, opts) {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") return makeJsonResponse(404, { ok: false, error: "not_found" });
      if (url === "/api/playback" && opts && opts.method === "POST") return makeJsonResponse(200, { ok: true });
      return makeJsonResponse(404, {});
    },
  });
  try {
    assert.equal(consumed, true);
    assert.deepEqual(clearedReasons, ["error"]);
    const stops = h.mockFetch.calls.filter((c) => c.url === "/api/playback");
    assert.equal(stops.length, 1);
    assert.deepEqual(JSON.parse(stops[0].init.body), { token: "tok_handed_early", stop: true });
  } finally {
    h.cleanup();
  }
});

test("player.js custom bitrate opens slider on Custom, waits for Apply, and reflects applied state", async () => {
  const h = await runPlayerScenario("viewer-custom-bitrate", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Movie", delivery: "hls" } },
    fetchHandler(url) {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/stream/m1") return makeJsonResponse(200, { token: "tok_cb" });
      if (url === "/api/movie/m1") return makeJsonResponse(200, {
        movieId: "m1", delivery: "hls", sourceVideo: { codec: "hevc", is10Bit: true, range: "PQ" },
        audioTracks: [{ id: "a0", label: "English · 7.1 · DTS-HD MA", codec: "DTS-HD MA", channels: 8, delivered: "aac", lossless: true }],
        subtitleTracks: [], playback: { mode: "compatible", container: "MKV", videoCodec: "HEVC Main 10", bitrateKbps: 84_000 },
      });
      return makeJsonResponse(404, {});
    },
  });
  try {
    const video = h.byId.get("videoEl");
    video.dispatchEvent({ type: "loadedmetadata" });
    video.currentTime = 120;
    const beforeSrc = video.src;
    const qualityBtn = h.byId.get("qualityBtn");
    const qualityMenu = h.byId.get("qualityMenu");
    const qualityList = h.byId.get("qualityList");
    const panel = h.byId.get("qualityCustomPanel");
    const slider = h.byId.get("qualityBitrate");
    const out = h.byId.get("qualityBitrateOut");
    const applyBtn = h.byId.get("qualityBitrateApply");

    // Open Quality menu: slider panel starts hidden until Custom is pressed.
    qualityBtn.click();
    assert.equal(qualityMenu.hidden, false);
    assert.equal(panel.hidden, true);
    const customBtn = qualityList.children[qualityList.children.length - 1];
    assert.equal(customBtn.getAttribute("aria-checked"), "false");
    assert.equal(customBtn.children.length, 1, "unchecked Custom row should not display an unapplied bitrate note");

    // Pressing Custom reveals the slider panel without closing the menu or reloading HLS.
    customBtn.click();
    assert.equal(qualityMenu.hidden, false);
    assert.equal(panel.hidden, false);
    assert.equal(applyBtn.disabled, false);
    assert.equal(applyBtn.textContent, "Apply");
    assert.equal(video.src, beforeSrc);

    // Dragging and releasing updates the readout without applying until Apply is pressed.
    slider.value = "36";
    slider.dispatchEvent({ type: "input" });
    slider.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.equal(out.textContent, "36 Mbps");
    assert.equal(video.src, beforeSrc);
    assert.equal(applyBtn.disabled, false);
    assert.equal(applyBtn.textContent, "Apply");

    // Pressing Apply commits custom bitrate ?quality=36mbps at the same position (and keeps AAC, not FLAC).
    applyBtn.click();
    await flushMicrotasks();
    assert.equal(qualityMenu.hidden, true);
    assert.equal(panel.hidden, true);
    const url = new URL(video.src, "https://lumex.example");
    assert.equal(url.pathname, "/s/tok_cb/hls/m1/master.m3u8");
    assert.equal(url.searchParams.get("quality"), "36mbps");
    assert.equal(url.searchParams.get("start"), "120.000");
    assert.equal(url.searchParams.has("sound"), false);

    // Reopening Quality shows Custom checked with the applied 36 Mbps note; pressing Custom shows "Applied" until changed.
    qualityBtn.click();
    const appliedCustomBtn = qualityList.children[qualityList.children.length - 1];
    assert.equal(appliedCustomBtn.getAttribute("aria-checked"), "true");
    assert.equal(appliedCustomBtn.children[1].textContent, "36 Mbps");
    appliedCustomBtn.click();
    assert.equal(panel.hidden, false);
    assert.equal(applyBtn.disabled, true);
    assert.equal(applyBtn.textContent, "Applied");

    slider.value = "24";
    slider.dispatchEvent({ type: "input" });
    assert.equal(out.textContent, "24 Mbps");
    assert.equal(appliedCustomBtn.children[1].textContent, "36 Mbps");
    assert.equal(applyBtn.disabled, false);
    assert.equal(applyBtn.textContent, "Apply");

    // Info panel displays Custom (36 Mbps).
    h.byId.get("infoBtn").click();
    const texts = (el) => [el.textContent, ...(el.children || []).flatMap(texts)];
    const text = texts(h.byId.get("infoRows"));
    assert.ok(text.includes("Custom (36 Mbps)"), `expected Custom (36 Mbps) in info rows: ${JSON.stringify(text)}`);
  } finally {
    h.cleanup();
  }
});

test("player.js viewer starts on the host's remembered tracks and saves a new pick to /api/tracks", async () => {
  const h = await runPlayerScenario("player-remembered-tracks-1", {
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Dune", year: 2021, delivery: "hls" } },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [
            { id: "a0", label: "English · TrueHD", language: "eng", codec: "aac", delivered: "aac", default: true },
            { id: "a1", label: "English · AC-3", language: "eng", codec: "aac", delivered: "aac" },
          ],
          subtitleTracks: [
            { id: "s0", label: "English", language: "eng", available: true },
            { id: "s1", label: "Swedish", language: "swe", available: true },
          ],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
          remembered: { audioTrackId: "a1", subtitleTrackId: "s1" },
        });
      }
      if (url === "/api/tracks") return makeJsonResponse(200, { ok: true });
      if (url === "/api/stream/m1") return makeJsonResponse(200, { token: "tok_remembered", idleTimeoutSec: 600 });
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });

  try {
    const checked = (list) => list.children.filter((btn) => btn.getAttribute("aria-checked") === "true")
      .map((btn) => btn.children[0].textContent);
    const subList = h.byId.get("subtitleList");
    // Audio rows show the language; the format comes back as the note only to tell the two English tracks apart.
    assert.deepEqual(checked(h.byId.get("audioList")), ["English"]);
    assert.deepEqual(h.byId.get("audioList").children.map((btn) => btn.children[1].textContent), ["TrueHD", "AC-3"]);
    assert.deepEqual(checked(subList), ["Swedish"]);
    assert.equal(h.mockFetch.calls.some((c) => c.url === "/api/tracks"), false, "starting on remembered tracks saves nothing");

    h.byId.get("subtitleBtn").click();
    subList.children[0].click(); // Off
    await flushMicrotasks();
    const posts = h.mockFetch.calls.filter((c) => c.url === "/api/tracks");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].method, "POST");
    assert.deepEqual(JSON.parse(posts[0].init.body), { movieId: "m1", subtitleTrackId: null });
  } finally {
    h.cleanup();
  }
});

test("player.js loads the remembered subtitle track once the source is ready", async () => {
  const h = await runPlayerScenario("player-remembered-subs-1", {
    userAgent: "Safari",
    canPlayType: () => "probably",
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Arrival", delivery: "hls" } },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [],
          subtitleTracks: [{ id: "s0", label: "English", available: true }, { id: "s1", label: "Swedish", available: true }],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
          remembered: { subtitleTrackId: "s1" },
        });
      }
      if (url === "/api/stream/m1") return makeJsonResponse(200, { token: "tok_subs", idleTimeoutSec: 600 });
      if (url === "/s/tok_subs/subs/m1/s1.vtt") {
        return { ok: true, status: 200, headers: { get: () => "text/vtt" }, text: async () => "WEBVTT\n", json: async () => null };
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });
  try {
    h.byId.get("videoEl").dispatchEvent({ type: "loadedmetadata" });
    await flushMicrotasks();
    const urls = h.mockFetch.calls.map((c) => c.url);
    assert.equal(urls.includes("/s/tok_subs/subs/m1/s1.vtt"), true, JSON.stringify(urls));
    assert.equal(urls.includes("/api/tracks"), false);
  } finally {
    h.cleanup();
  }
});

test("player.js filters default audio and subtitle menus to English, Swedish, untagged, and original language with Show all tracks toggle", async () => {
  const h = await runPlayerScenario("player-lang-filter-1", {
    hostFrame: { lumexInitialMovie: { id: "m1", title: "Spirited Away", year: 2001, delivery: "hls", originalLanguage: "ja" } },
    fetchHandler: (url) => {
      if (url === "/api/session") return makeJsonResponse(200, VIEWER_SESSION);
      if (url === "/api/movie/m1") {
        return makeJsonResponse(200, {
          movieId: "m1",
          delivery: "hls",
          audioTracks: [
            { id: "a0", label: "Japanese · 5.1", language: "jpn", codec: "aac", delivered: "aac", default: true },
            { id: "a1", label: "English · 5.1", language: "eng", codec: "aac", delivered: "aac" },
            { id: "a2", label: "Swedish · Stereo", language: "swe", codec: "aac", delivered: "aac" },
            { id: "a3", label: "French · 5.1", language: "fra", codec: "aac", delivered: "aac" },
          ],
          subtitleTracks: [
            { id: "s0", label: "English", language: "eng", available: true },
            { id: "s1", label: "Swedish", language: "swe", available: true },
            { id: "s2", label: "Japanese", language: "jpn", available: true },
            { id: "s3", label: "German", language: "deu", available: true },
            { id: "s4", label: "Spanish", language: "spa", available: true },
            { id: "s5", label: "Track 6", available: true },
          ],
          playback: { mode: "compatible", container: "MKV", videoCodec: "H.264" },
        });
      }
      if (url === "/api/stream-token/m1") {
        return makeJsonResponse(200, { token: "tok_lang", idleTimeoutSec: 600 });
      }
      return makeJsonResponse(404, { ok: false, error: "not_found" });
    },
  });

  try {
    const labelsOf = (list) => list.children.map((btn) => btn.children[0].textContent);
    const subList = h.byId.get("subtitleList");
    const audioList = h.byId.get("audioList");

    // Default view shows Off, English, Swedish, Japanese (originalLanguage), untagged, and "Show all tracks".
    assert.deepEqual(labelsOf(subList), ["Off", "English", "Swedish", "Japanese", "Track 6", "Show all tracks"]);
    assert.deepEqual(labelsOf(audioList), ["Japanese", "English", "Swedish", "Show all tracks"]);
    assert.deepEqual(audioList.children.slice(0, 3).map((btn) => btn.children[1].textContent), ["5.1", "5.1", "Stereo"]);

    // Clicking "Show all tracks" in Subtitles reveals German and Spanish without closing the menu.
    h.byId.get("subtitleBtn").click();
    assert.equal(h.byId.get("subtitleMenu").hidden, false);
    subList.children[subList.children.length - 1].click();
    assert.equal(h.byId.get("subtitleMenu").hidden, false);
    assert.deepEqual(labelsOf(subList), [
      "Off", "English", "Swedish", "Japanese", "German", "Spanish", "Track 6",
      "Show English / Swedish / Japanese",
    ]);

    // Clicking the toggle again returns to the filtered default view.
    subList.children[subList.children.length - 1].click();
    assert.deepEqual(labelsOf(subList), ["Off", "English", "Swedish", "Japanese", "Track 6", "Show all tracks"]);
  } finally {
    h.cleanup();
  }
});
