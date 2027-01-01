"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const {
  MANAGEMENT_KEY_HEADER,
  WEB_SHARE_MANAGEMENT_HOST,
  WEB_SHARE_MANAGEMENT_PORT,
  createWebShareManagementClient,
  readManagementKey,
  resolveManagementKeyPath,
} = require("../dist/main/web-share-management");
const { registerSharingIpcHandlers } = require("../dist/main/ipc/sharing");

const VALID_KEY = "A".repeat(40) + "9876543210";

function withTempKeyFile(contents, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-mgmt-test-"));
  const filePath = path.join(dir, "management-key.txt");
  if (contents !== null) fs.writeFileSync(filePath, contents, "utf8");
  return Promise.resolve()
    .then(() => fn(filePath))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function startMockGateway(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body = null;
        if (chunks.length) {
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            body = null;
          }
        }
        handler(req, res, body);
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function sendJson(res, status, payload) {
  const buf = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": buf.length });
  res.end(buf);
}

test("constants pin loopback host 127.0.0.1 and port 47103", () => {
  assert.equal(WEB_SHARE_MANAGEMENT_HOST, "127.0.0.1");
  assert.equal(WEB_SHARE_MANAGEMENT_PORT, 47103);
  assert.equal(MANAGEMENT_KEY_HEADER, "x-lumex-management-key");
});

test("resolveManagementKeyPath uses env override or the domain setup's folder on Windows and macOS", () => {
  const fromEnv = resolveManagementKeyPath(
    { LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: "/etc/lumex/management-key.txt" },
    "darwin",
  );
  assert.deepEqual(fromEnv, { ok: true, filePath: "/etc/lumex/management-key.txt" });

  const relEnv = resolveManagementKeyPath({ LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: "relative/key.txt" }, "darwin");
  assert.equal(relEnv.ok, false);
  assert.equal(relEnv.error, "key_invalid");

  const winDefault = resolveManagementKeyPath({ ProgramData: "D:\\ProgramData" }, "win32");
  assert.deepEqual(winDefault, {
    ok: true,
    filePath: "D:\\ProgramData\\Lumex\\web-share\\shared-auth\\management-key.txt",
  });

  const winFallback = resolveManagementKeyPath({}, "win32");
  assert.deepEqual(winFallback, {
    ok: true,
    filePath: "C:\\ProgramData\\Lumex\\web-share\\shared-auth\\management-key.txt",
  });

  assert.deepEqual(resolveManagementKeyPath({}, "darwin"), {
    ok: true,
    filePath: "/Library/Application Support/Lumex/web-share/shared-auth/management-key.txt",
  });

  const linuxUnset = resolveManagementKeyPath({}, "linux");
  assert.equal(linuxUnset.ok, false);
  assert.equal(linuxUnset.error, "key_missing");
});

test("readManagementKey validates length, charset, BOM, and error states without leaking key", async () => {
  await withTempKeyFile(`\uFEFF${VALID_KEY}\r\n`, (filePath) => {
    const res = readManagementKey({ LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: filePath }, process.platform);
    assert.deepEqual(res, { ok: true, key: VALID_KEY });
  });

  await withTempKeyFile("too-short-secret", (filePath) => {
    const res = readManagementKey({ LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: filePath }, process.platform);
    assert.equal(res.ok, false);
    assert.equal(res.error, "key_invalid");
    assert.doesNotMatch(res.message, /too-short-secret/);
  });

  await withTempKeyFile("contains spaces ".repeat(3), (filePath) => {
    const res = readManagementKey({ LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: filePath }, process.platform);
    assert.equal(res.ok, false);
    assert.equal(res.error, "key_invalid");
  });

  await withTempKeyFile(null, (filePath) => {
    const res = readManagementKey({ LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: filePath }, process.platform);
    assert.equal(res.ok, false);
    assert.equal(res.error, "key_missing");
  });

  const unreadable = readManagementKey(
    { LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: "/restricted/management-key.txt" },
    "darwin",
    {
      statSync: () => {
        const err = new Error("EACCES");
        err.code = "EACCES";
        throw err;
      },
      readFileSync: () => {
        throw new Error("should not reach");
      },
    },
  );
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.error, "key_unreadable");
});

test("management client sends strict loopback headers, projects state, and handles actions and errors", async () => {
  await withTempKeyFile(VALID_KEY, async (keyFile) => {
    const seenRequests = [];
    let passwordConfigured = false;
    let legacy = false;
    let sessions = [
      {
        sessionId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
        deviceId: "00112233445566778899aabbccddeeff",
        createdAtMs: 1_700_000_000_000,
        lastActiveAtMs: 1_700_000_100_000,
        expiresAtMs: 1_700_001_900_000,
        absoluteExpiresAtMs: 1_700_043_200_000,
        secretLeak: "must-be-stripped",
      },
    ];
    let devices = [
      {
        deviceId: "00112233445566778899aabbccddeeff",
        createdAtMs: 1_700_000_000_000,
        lastUsedAtMs: 1_700_000_100_000,
        expiresAtMs: 1_702_592_000_000,
        secretHash: "must-be-stripped",
      },
    ];

    const gw = await startMockGateway((req, res, body) => {
      seenRequests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
      if (req.headers[MANAGEMENT_KEY_HEADER] !== VALID_KEY) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
      if (req.headers.origin !== undefined || req.headers.cookie !== undefined) {
        return sendJson(res, 403, { ok: false, error: "forbidden" });
      }
      if (req.method === "GET" && req.url === "/health") {
        return sendJson(res, 200, { ok: true, passwordConfigured, sessions: sessions.length, devices: devices.length });
      }
      if (req.method === "GET" && req.url === "/sessions") {
        return sendJson(res, 200, { ok: true, sessions, devices });
      }
      if (req.method === "POST" && req.url === "/password") {
        if (body?.password === "password123456") {
          return sendJson(res, 400, { ok: false, error: "weak_password", reason: "common" });
        }
        if (body?.password === "trigger-busy-123456") {
          return sendJson(res, 409, { ok: false, error: "busy" });
        }
        passwordConfigured = true;
        sessions = [];
        devices = [];
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && req.url === "/sessions/revoke") {
        const before = sessions.length;
        sessions = sessions.filter((s) => s.sessionId !== body?.sessionId);
        return sendJson(res, 200, { ok: true, revoked: sessions.length !== before });
      }
      if (req.method === "POST" && req.url === "/devices/revoke") {
        const before = devices.length;
        devices = devices.filter((d) => d.deviceId !== body?.deviceId);
        return sendJson(res, 200, { ok: true, revoked: devices.length !== before });
      }
      if (req.method === "POST" && req.url === "/sessions/end-all" && !legacy) {
        sessions = [];
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === "POST" && req.url === "/revoke-all") {
        sessions = [];
        devices = [];
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { ok: false, error: "not_found" });
    });

    try {
      const client = createWebShareManagementClient({
        port: gw.port,
        env: { LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: keyFile },
      });

      const state = await client.getManagementState(true);
      assert.equal(state.viewerEnabled, true);
      assert.equal(state.gateway.reachable, true);
      assert.equal(state.gateway.passwordConfigured, false);
      assert.equal(state.sessions.length, 1);
      assert.equal("secretLeak" in state.sessions[0], false);
      assert.equal(state.devices.length, 1);
      assert.equal("secretHash" in state.devices[0], false);
      assert.equal(seenRequests[0].headers.host, `127.0.0.1:${gw.port}`);
      assert.equal(seenRequests[0].headers.origin, undefined);
      assert.equal(seenRequests[0].headers.cookie, undefined);

      // Weak password error does not echo the password
      const weak = await client.setPassword("password123456");
      assert.equal(weak.ok, false);
      assert.equal(weak.error, "weak_password");
      assert.equal(weak.reason, "common");
      assert.doesNotMatch(JSON.stringify(weak), /password123456/);

      // Busy error
      const busy = await client.setPassword("trigger-busy-123456");
      assert.equal(busy.ok, false);
      assert.equal(busy.error, "busy");

      // Invalid session/device IDs rejected locally
      const badSession = await client.revokeSession("../evil");
      assert.equal(badSession.ok, false);
      assert.equal(badSession.error, "bad_request");

      const badDevice = await client.revokeDevice("not-hex!");
      assert.equal(badDevice.ok, false);
      assert.equal(badDevice.error, "bad_request");

      // Revoke individual session & device
      const revSession = await client.revokeSession("a1b2c3d4e5f60718293a4b5c6d7e8f90");
      assert.deepEqual(revSession, { ok: true, revoked: true });
      const revDevice = await client.revokeDevice("00112233445566778899aabbccddeeff");
      assert.deepEqual(revDevice, { ok: true, revoked: true });

      // Set valid password
      const pwOk = await client.setPassword("correct-horse-battery-staple-2026");
      assert.deepEqual(pwOk, { ok: true });
      assert.doesNotMatch(JSON.stringify(pwOk), /correct-horse-battery-staple-2026/);

      // Ending sessions leaves devices alone; a gateway without the route signs out everything instead.
      const posts = () => seenRequests.filter((r) => r.method === "POST").map((r) => r.url);
      assert.deepEqual(await client.endAllSessions(), { ok: true });
      assert.equal(posts().at(-1), "/sessions/end-all");
      legacy = true;
      assert.deepEqual(await client.endAllSessions(), { ok: true });
      assert.deepEqual(posts().slice(-2), ["/sessions/end-all", "/revoke-all"]);

      // Revoke all
      const revAll = await client.revokeAll();
      assert.deepEqual(revAll, { ok: true });

      // Unauthorized key never leaks key in result
      const wrongKey = "B".repeat(40);
      await withTempKeyFile(wrongKey, async (wrongKeyFile) => {
        const badClient = createWebShareManagementClient({
          port: gw.port,
          env: { LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: wrongKeyFile },
        });
        const unauth = await badClient.getManagementState(false);
        assert.equal(unauth.gateway.reachable, false);
        assert.equal(unauth.gateway.error, "unauthorized");
        assert.doesNotMatch(JSON.stringify(unauth), new RegExp(wrongKey));
      });
    } finally {
      await gw.close();
    }

    // Unreachable gateway after server closes
    const offlineClient = createWebShareManagementClient({
      port: gw.port,
      env: { LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: keyFile },
    });
    const offline = await offlineClient.getManagementState(false);
    assert.equal(offline.gateway.reachable, false);
    assert.equal(offline.gateway.error, "gateway_unreachable");
    assert.doesNotMatch(JSON.stringify(offline), new RegExp(VALID_KEY));
  });
});

test("management client accepts app devices, sanitizes names and tolerates an older gateway", async () => {
  await withTempKeyFile(VALID_KEY, async (keyFile) => {
    const base = { createdAtMs: 1000, lastUsedAtMs: 2000 };
    const id = (c) => c.repeat(32);
    const devices = [
      { ...base, deviceId: id("1"), expiresAtMs: null, kind: "app", name: "Office\u0000 \u202ePC\n", secretHash: "x" },
      { ...base, deviceId: id("2"), expiresAtMs: null, kind: "app", name: "n".repeat(500) },
      { ...base, deviceId: id("3"), expiresAtMs: null, kind: "app", name: { evil: true } },
      { ...base, deviceId: id("4"), expiresAtMs: 9000 }, // older gateway
      { ...base, deviceId: id("5"), expiresAtMs: 9000, kind: "weird", name: "ignored" },
      { ...base, deviceId: id("6"), expiresAtMs: null }, // a browser needs an expiry
      { ...base, deviceId: id("7"), expiresAtMs: "soon", kind: "app" },
      { ...base, deviceId: id("8"), kind: "app" },
    ];
    const gw = await startMockGateway((req, res) => sendJson(res, 200, req.url === "/health"
      ? { ok: true, passwordConfigured: true, sessions: 0, devices: devices.length }
      : { ok: true, sessions: [], devices }));
    try {
      const client = createWebShareManagementClient({ port: gw.port, env: { LUMEX_GATEWAY_MANAGEMENT_KEY_FILE: keyFile } });
      const state = await client.getManagementState(true);
      assert.deepEqual(state.devices, [
        { ...base, deviceId: id("1"), expiresAtMs: null, kind: "app", name: "Office PC" },
        { ...base, deviceId: id("2"), expiresAtMs: null, kind: "app", name: "n".repeat(64) },
        { ...base, deviceId: id("3"), expiresAtMs: null, kind: "app" },
        { ...base, deviceId: id("4"), expiresAtMs: 9000, kind: "browser" },
        { ...base, deviceId: id("5"), expiresAtMs: 9000, kind: "browser" },
      ]);
    } finally {
      await gw.close();
    }
  });
});

test("registerSharingIpcHandlers wires trusted management IPC and viewer toggle", async () => {
  const handlers = new Map();
  let viewerEnabled = false;
  let passwordSetCalls = 0;
  let revokeSessionCalls = [];
  let revokeDeviceCalls = [];
  let revokeAllCalls = 0;
  let endAllCalls = 0;
  let gatewayUp = true;

  const mockManagement = {
    async getManagementState(enabled) {
      return {
        viewerEnabled: enabled,
        gateway: { reachable: gatewayUp, passwordConfigured: passwordSetCalls > 0, sessionCount: 1, deviceCount: 1 },
        sessions: [
          {
            sessionId: "abcdef0123456789abcdef0123456789",
            deviceId: null,
            createdAtMs: 1000,
            lastActiveAtMs: 2000,
            expiresAtMs: 5000,
            absoluteExpiresAtMs: 9000,
          },
        ],
        devices: [
          {
            deviceId: "1234567890abcdef1234567890abcdef",
            createdAtMs: 1000,
            lastUsedAtMs: 2000,
            expiresAtMs: 9000,
          },
        ],
      };
    },
    async setPassword(pw) {
      passwordSetCalls += 1;
      if (pw.length < 12) return { ok: false, error: "weak_password", reason: "too_short", message: "Too short" };
      return { ok: true };
    },
    async revokeSession(id) {
      revokeSessionCalls.push(id);
      return { ok: true, revoked: true };
    },
    async revokeDevice(id) {
      revokeDeviceCalls.push(id);
      return { ok: true, revoked: true };
    },
    async endAllSessions() {
      endAllCalls += 1;
      return gatewayUp ? { ok: true } : { ok: false, error: "unavailable", message: "offline" };
    },
    async revokeAll() {
      revokeAllCalls += 1;
      return { ok: true };
    },
  };

  registerSharingIpcHandlers(
    {
      handleTrusted: (channel, handler) => handlers.set(channel, handler),
      getMainWindow: () => null,
      answerQuitPrompt: () => {},
      syncSharingPowerSaveBlocker: () => {},
      choosePlaybackStart: async () => 0,
    },
    {
      management: mockManagement,
      isViewerEnabled: () => viewerEnabled,
      setViewerEnabled: async (enabled) => {
        viewerEnabled = enabled;
      },
    },
  );

  for (const ch of [
    "lumex:getWebShareManagementState",
    "lumex:setWebShareViewerEnabled",
    "lumex:setWebSharePassword",
    "lumex:revokeWebShareSession",
    "lumex:revokeWebShareRememberedDevice",
    "lumex:revokeAllWebShareSessions",
  ]) {
    assert.equal(typeof handlers.get(ch), "function", `missing trusted IPC handler ${ch}`);
  }

  const initial = await handlers.get("lumex:getWebShareManagementState")({});
  assert.equal(initial.viewerEnabled, false);
  assert.equal(initial.gateway.reachable, true);

  const badToggle = await handlers.get("lumex:setWebShareViewerEnabled")({}, "yes");
  assert.equal(badToggle.ok, false);
  assert.equal(badToggle.error, "bad_request");

  assert.equal((await handlers.get("lumex:setWebShareViewerEnabled")({}, true)).ok, false);

  const badPwType = await handlers.get("lumex:setWebSharePassword")({}, 12345);
  assert.equal(badPwType.ok, false);
  assert.equal(badPwType.error, "bad_request");

  const pwRes = await handlers.get("lumex:setWebSharePassword")({}, "long-unique-viewer-passphrase-2026");
  assert.equal(pwRes.ok, true);
  assert.equal(pwRes.state.gateway.passwordConfigured, true);

  const enabledRes = await handlers.get("lumex:setWebShareViewerEnabled")({}, true);
  assert.equal(enabledRes.ok, true);
  assert.equal(enabledRes.state.viewerEnabled, true);

  const revS = await handlers.get("lumex:revokeWebShareSession")({}, "abcdef0123456789abcdef0123456789");
  assert.equal(revS.ok, true);
  assert.deepEqual(revokeSessionCalls, ["abcdef0123456789abcdef0123456789"]);

  const revD = await handlers.get("lumex:revokeWebShareRememberedDevice")({}, "1234567890abcdef1234567890abcdef");
  assert.equal(revD.ok, true);
  assert.deepEqual(revokeDeviceCalls, ["1234567890abcdef1234567890abcdef"]);

  const revAll = await handlers.get("lumex:revokeAllWebShareSessions")({});
  assert.equal(revAll.ok, true);
  assert.equal(revokeAllCalls, 1);
  assert.equal((await handlers.get("lumex:setWebShareViewerEnabled")({}, false)).ok, true);
  assert.equal(viewerEnabled, false);
  assert.equal(endAllCalls, 1);

  // Disabling while the gateway is offline still owes ending the sessions, delivered on the next reachable poll.
  assert.equal((await handlers.get("lumex:setWebShareViewerEnabled")({}, true)).ok, true);
  gatewayUp = false;
  const offline = await handlers.get("lumex:setWebShareViewerEnabled")({}, false);
  assert.equal(offline.ok, false);
  assert.equal(viewerEnabled, false, "the listener still closes");
  assert.equal(endAllCalls, 2, "one attempt on disable");
  await handlers.get("lumex:getWebShareManagementState")({});
  assert.equal(endAllCalls, 2, "no attempt while unreachable");
  gatewayUp = true;
  await handlers.get("lumex:getWebShareManagementState")({});
  assert.equal(endAllCalls, 3, "delivered once the gateway responds");
  await handlers.get("lumex:getWebShareManagementState")({});
  assert.equal(endAllCalls, 3, "and only once");
  assert.equal(revokeAllCalls, 1, "stopping browser access never forgets remembered devices");
});

test("preload exposes management IPC methods and never touches key files or headers", () => {
  const preloadSrc = fs.readFileSync(path.join(__dirname, "../src/preload/index.ts"), "utf8");
  for (const method of [
    "getWebShareManagementState",
    "setWebShareViewerEnabled",
    "setWebSharePassword",
    "revokeWebShareSession",
    "revokeWebShareRememberedDevice",
    "revokeAllWebShareSessions",
  ]) {
    assert.match(preloadSrc, new RegExp(`\\b${method}\\b`), `preload missing ${method}`);
  }
  assert.doesNotMatch(preloadSrc, /LUMEX_GATEWAY_MANAGEMENT_KEY_FILE|management-key\.txt|x-lumex-management-key/);
});

test("renderer sharing-page management controls handle toggle, password, revocation, and secret clearing", async () => {
  function makeNode(tag, id = "") {
    const listeners = new Map();
    const classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(),
      id,
      className: "",
      textContent: "",
      value: "",
      type: "",
      title: "",
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      children: [],
      attributes: {},
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      append(...items) { this.children.push(...items); },
      appendChild(item) { this.children.push(item); return item; },
      replaceChildren(...items) { this.children = [...items]; },
      querySelector() { return null; },
      remove() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, event = { preventDefault() {} }) {
        for (const fn of listeners.get(type) || []) await fn(event);
      },
    };
    return node;
  }

  const ids = [
    "sharingPage", "sharingClients", "sharingPairedGroup", "webShareDevices",
    "sharingDevicesTitle", "sharingDevicesSection", "sharingSummary", "sharingDlnaStatus", "sharingDlnaStatusSub",
    "sharingDlnaLanRow", "sharingDlnaNote", "sharingDlnaError",
    "webShareMgmtCard", "awayShareDesc", "webShareGatewayStatusPill",
    "webShareMgmtRefreshBtn", "awayShareToggleBtn",
    "webShareMgmtError", "webSharePasswordExpandBtn", "webSharePasswordFormWrap",
    "webSharePasswordForm", "webSharePasswordInput",
    "webSharePasswordConfirmInput", "webSharePasswordToggleBtn", "webSharePasswordSubmitBtn",
    "webSharePasswordError", "webShareSessionsHeading", "webShareRevokeAllBtn",
    "webShareSessionsList", "webShareRememberedHeading", "webShareRememberedDevicesList",
    "sharingNavLive", "sharingNavBtn",
  ];
  const nodes = new Map(ids.map((id) => [id, makeNode("div", id)]));
  nodes.get("webSharePasswordInput").type = "password";
  nodes.get("webSharePasswordConfirmInput").type = "password";

  const now = Date.now();
  let state = {
    viewerEnabled: false,
    gateway: { reachable: true, passwordConfigured: false, sessionCount: 1, deviceCount: 1 },
    sessions: [
      {
        sessionId: "aaaa1111bbbb2222cccc3333dddd4444",
        deviceId: "eeee5555ffff66660000777788889999",
        createdAtMs: now - 60_000,
        lastActiveAtMs: now - 30_000,
        expiresAtMs: now + 1_200_000,
        absoluteExpiresAtMs: now + 3_600_000,
      },
    ],
    devices: [
      {
        deviceId: "eeee5555ffff66660000777788889999",
        createdAtMs: now - 86_400_000,
        lastUsedAtMs: now - 30_000,
        expiresAtMs: now + 86_400_000 * 10,
      },
    ],
  };

  const calls = [];
  const toasts = [];
  const lumex = {
    getSharingActivity: async () => ({ generatedAt: now, dlnaRunning: false, totals: {}, clients: [] }),
    getDlnaState: async () => ({ status: "stopped" }),
    onDlnaState: () => () => {},
    getWebShareManagementState: async () => { calls.push(["getState"]); return state; },
    setWebShareViewerEnabled: async (enabled) => {
      calls.push(["setEnabled", enabled]);
      state = { ...state, viewerEnabled: enabled };
      return { ok: true, state };
    },
    setWebSharePassword: async (pw) => {
      calls.push(["setPassword", pw.length]);
      state = {
        ...state,
        gateway: { ...state.gateway, passwordConfigured: true, sessionCount: 0, deviceCount: 0 },
        sessions: [],
        devices: [],
      };
      return { ok: true, state };
    },
    revokeWebShareSession: async (id) => {
      calls.push(["revokeSession", id]);
      state = { ...state, sessions: state.sessions.filter((s) => s.sessionId !== id) };
      return { ok: true, revoked: true, state };
    },
    revokeWebShareRememberedDevice: async (id) => {
      calls.push(["revokeDevice", id]);
      state = { ...state, devices: state.devices.filter((d) => d.deviceId !== id) };
      return { ok: true, revoked: true, state };
    },
    revokeAllWebShareSessions: async () => {
      calls.push(["revokeAll"]);
      state = { ...state, sessions: [], devices: [] };
      return { ok: true, state };
    },
  };

  const sandbox = {
    window: {},
    document: {
      hidden: false,
      createElement: (tag) => makeNode(tag),
      addEventListener: () => {},
    },
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
  };
  const src = fs.readFileSync(path.join(__dirname, "../src/renderer/sharing-page.js"), "utf8");
  vm.runInNewContext(src, sandbox, { filename: "sharing-page.js" });

  const ctl = sandbox.window.LumexSharingPage.init({
    $: (id) => nodes.get(id) || null,
    lumex,
    showToast: (msg, kind) => toasts.push([msg, kind]),
    getAllMovies: () => [],
    posterUrl: () => "",
    openSettingsToTab: () => {},
  });

  ctl.show();
  await new Promise((r) => setImmediate(r));

  assert.equal(nodes.get("awayShareDesc").textContent, "Tailscale");
  assert.equal(nodes.get("webShareGatewayStatusPill").textContent, "Password not set");
  assert.equal(nodes.get("webSharePasswordFormWrap").hidden, false);
  assert.equal(nodes.get("webSharePasswordExpandBtn").hidden, true);
  assert.equal(nodes.get("sharingNavLive").hidden, true);
  assert.equal(nodes.get("webShareSessionsList").children.length, 1);
  assert.equal(nodes.get("webShareRememberedDevicesList").children.length, 1);
  assert.equal(nodes.get("webShareRevokeAllBtn").disabled, false);

  // Desktop apps show by name with no expiry; browsers keep their expiry text.
  const rowText = (node) => [node.textContent, ...node.children.map(rowText)].filter(Boolean).join(" | ");
  const listText = (id) => nodes.get(id).children.map(rowText);
  const original = state;
  const app = { deviceId: "abcd".repeat(8), kind: "app", name: "<b>Office PC</b>", createdAtMs: now, lastUsedAtMs: now - 7_200_000, expiresAtMs: null };
  state = { ...original, devices: [...original.devices, app] };
  const refresh = () => nodes.get("webShareMgmtRefreshBtn").trigger("click").then(() => new Promise((r) => setImmediate(r)));
  await refresh();
  let rows = listText("webShareRememberedDevicesList");
  assert.match(rows[0], /Device eeee5555 \| Last used .* · Expires in 10 days/);
  assert.match(rows[1], /<b>Office PC<\/b> \| Lumex desktop app · Remembered until you revoke it · Last used 2 h ago/);
  assert.doesNotMatch(rows[1], /Connected|Expires/);
  // Same device, now connected and renamed: the rows refresh, and its session carries the name.
  state = {
    ...original,
    devices: [...original.devices, { ...app, name: "" }],
    sessions: [{ ...original.sessions[0], sessionId: "f".repeat(32), deviceId: app.deviceId }],
  };
  await refresh();
  rows = listText("webShareRememberedDevicesList");
  assert.match(rows[1], /^Lumex app \| Connected \| /);
  assert.match(listText("webShareSessionsList")[0], /^Lumex app \| Desktop app \| Session ffffffff · Active/);
  state = original;
  await refresh();

  // Revoke session from row button
  const sessionRevokeBtn = nodes.get("webShareSessionsList").children[0].children[1];
  await sessionRevokeBtn.trigger("click");
  assert.deepEqual(calls.find((c) => c[0] === "revokeSession"), ["revokeSession", "aaaa1111bbbb2222cccc3333dddd4444"]);

  // Password mismatch validation
  nodes.get("webSharePasswordInput").value = "correct-horse-battery-staple";
  nodes.get("webSharePasswordConfirmInput").value = "different-password-value";
  await nodes.get("webSharePasswordForm").trigger("submit");
  assert.match(nodes.get("webSharePasswordError").textContent, /do not match/i);

  // Show/hide toggle & valid submit clears inputs, resets type, and collapses password form
  await nodes.get("webSharePasswordToggleBtn").trigger("click");
  assert.equal(nodes.get("webSharePasswordInput").type, "text");
  nodes.get("webSharePasswordConfirmInput").value = "correct-horse-battery-staple";
  await nodes.get("webSharePasswordForm").trigger("submit");
  assert.equal(nodes.get("webSharePasswordInput").value, "");
  assert.equal(nodes.get("webSharePasswordConfirmInput").value, "");
  assert.equal(nodes.get("webSharePasswordInput").type, "password");
  assert.equal(nodes.get("webShareGatewayStatusPill").textContent, "Gateway ready");
  assert.equal(nodes.get("webSharePasswordSubmitBtn").textContent, "Reset password");
  assert.equal(nodes.get("webSharePasswordFormWrap").hidden, true);
  assert.equal(nodes.get("webSharePasswordExpandBtn").hidden, false);
  assert.equal(nodes.get("webSharePasswordExpandBtn").textContent, "Change password");

  // With a password set, turning the domain on -> sidebar live dot lights up
  await nodes.get("awayShareToggleBtn").trigger("click");
  assert.equal(nodes.get("awayShareToggleBtn").attributes["aria-checked"], "true");
  assert.equal(nodes.get("sharingNavLive").hidden, false);

  // Expanding password form shows it; hiding the page collapses it and clears typed secret
  await nodes.get("webSharePasswordExpandBtn").trigger("click");
  assert.equal(nodes.get("webSharePasswordFormWrap").hidden, false);
  assert.equal(nodes.get("webSharePasswordExpandBtn").textContent, "Cancel");
  nodes.get("webSharePasswordInput").value = "unsaved-secret-value";
  ctl.hide();
  assert.equal(nodes.get("webSharePasswordInput").value, "");
  ctl.show();
  await new Promise((r) => setImmediate(r));
  assert.equal(nodes.get("webSharePasswordFormWrap").hidden, true);
});

test("playback admission snapshot tracks live throughput, delivery metadata, and stopPlayback", () => {
  const { WebSharePlaybackAdmission } = require("../dist/main/web-share-playback-admission");
  let now = 1_000_000;
  const admission = new WebSharePlaybackAdmission({ now: () => now });
  const session = { sessionId: "aaaa1111bbbb2222cccc3333dddd4444", profileId: "viewer", role: "viewer", expiresAtMs: now + 60_000 };
  const acquired = admission.tryAcquire(session, "movie-1", false);
  assert.equal(acquired.ok, true);
  assert.equal(admission.snapshot().playbacks[0].playerStarted, false, "a new playback is a preload until a player takes it");
  admission.markPlayerStarted(acquired.playbackId);
  assert.equal(admission.snapshot().playbacks[0].playerStarted, true);
  admission.recordDelivery(acquired.playbackId, {
    delivery: "remux",
    quality: "original",
    videoCodec: "HEVC",
    audioFormat: "AAC",
    positionSec: 120,
    durationSec: 7200,
    status: "playing",
  });
  const opened = admission.openRange(session, acquired.playbackId, "movie-1");
  assert.equal(opened.ok, true);
  opened.range.addDeliveredBytes(1_000_000);
  opened.range.addSourceBytes(1_500_000);

  const snap = admission.snapshot();
  assert.equal(snap.playbacks.length, 1);
  assert.equal(snap.playbacks[0].delivery, "remux");
  assert.equal(snap.playbacks[0].videoCodec, "HEVC");
  assert.equal(snap.playbacks[0].audioFormat, "AAC");
  assert.equal(snap.playbacks[0].positionSec, 120);
  assert.equal(snap.playbacks[0].durationSec, 7200);
  assert.equal(snap.playbacks[0].status, "playing");
  assert.equal(snap.playbacks[0].deliveredBytes, 1_000_000);
  assert.ok(snap.playbacks[0].bitsPerSecond > 0);
  assert.ok(snap.totals.bitsPerSecond > 0);
  assert.ok(snap.totals.sourceBitsPerSecond > 0);

  assert.equal(admission.stopPlayback(acquired.playbackId), true);
  assert.equal(admission.stopPlayback(acquired.playbackId), false);
  assert.equal(admission.snapshot().playbacks.length, 0);
  admission.close();
});

test("renderer sharing-page renders browser dashboard stats, live streams, and stop action", async () => {
  function makeNode(tag, id = "") {
    const listeners = new Map();
    const classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(),
      id,
      className: "",
      textContent: "",
      innerHTML: "",
      value: "",
      type: "",
      title: "",
      hidden: false,
      disabled: false,
      dataset: {},
      style: {},
      children: [],
      attributes: {},
      get firstChild() { return this.children[0] || null; },
      get nextSibling() { return null; },
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      append(...items) { this.children.push(...items); },
      appendChild(item) { this.children.push(item); return item; },
      insertBefore(item, ref) {
        const idx = this.children.indexOf(item);
        if (idx >= 0) this.children.splice(idx, 1);
        const refIdx = ref ? this.children.indexOf(ref) : -1;
        if (refIdx >= 0) this.children.splice(refIdx, 0, item);
        else this.children.push(item);
        return item;
      },
      replaceChildren(...items) { this.children = [...items]; },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        return this.children.find((c) => c.className && c.className.split(/\s+/).includes(cls)) || null;
      },
      remove() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, event = { preventDefault() {} }) {
        for (const fn of listeners.get(type) || []) await fn(event);
      },
    };
    return node;
  }

  const ids = [
    "sharingPage", "sharingClients", "sharingPairedGroup", "webShareDevices",
    "sharingDevicesTitle", "sharingDevicesSection", "sharingSummary", "sharingDlnaStatus", "sharingDlnaStatusSub",
    "sharingDlnaLanRow", "sharingDlnaNote", "sharingDlnaError",
    "webShareMgmtCard", "awayShareDesc", "webShareGatewayStatusPill",
    "webShareMgmtRefreshBtn", "awayShareToggleBtn",
    "webShareMgmtError", "webSharePublicUrlRow", "webSharePublicUrl", "webSharePublicCopyBtn",
    "webShareStatStreams", "webShareStatStreamsSub", "webShareStatThroughput", "webShareStatThroughputSub",
    "webShareStatDrive", "webShareStatDriveSub", "webShareStatSessions", "webShareStatSessionsSub",
    "webShareStreamsMeta", "webShareStreamsList",
    "webShareSessionsHeading", "webShareRevokeAllBtn", "webShareSessionsList",
    "webShareRememberedHeading", "webShareRememberedDevicesList",
    "webSharePasswordExpandBtn", "webSharePasswordFormWrap", "webSharePasswordForm",
    "webSharePasswordInput", "webSharePasswordConfirmInput", "webSharePasswordToggleBtn",
    "webSharePasswordSubmitBtn", "webSharePasswordError",
    "sharingNavLive", "sharingNavBtn",
  ];
  const nodes = new Map(ids.map((id) => [id, makeNode("div", id)]));
  const now = Date.now();
  const stoppedIds = [];
  let copiedUrl = "";

  const activity = {
    generatedAt: now,
    dlnaRunning: false,
    totals: { activeStreams: 1, bitsPerSecond: 14_500_000, bytesSent: 52_428_800, clientsOnline: 0 },
    clients: [],
    browser: {
      enabled: true,
      publicUrl: "https://watch.example.com/",
      limits: { maxStreams: 2, maxTranscodes: 1 },
      totals: {
        activeStreams: 1,
        activeTranscodes: 1,
        openRanges: 2,
        bitsPerSecond: 14_500_000,
        sourceBitsPerSecond: 22_000_000,
        bytesSent: 52_428_800,
        sourceBytes: 83_886_080,
        requests: 19,
        rejectedBusy: 0,
      },
      streams: [
        {
          playbackId: "pb_1234567890abcdef",
          sessionId: "aaaa1111bbbb2222cccc3333dddd4444",
          movieId: "m1",
          relPath: "Movies/Arrival.mkv",
          title: "Arrival",
          delivery: "transcode",
          quality: "1080p",
          videoCodec: "H.264",
          audioFormat: "AAC",
          resolution: "1080p",
          startedAt: now - 120_000,
          lastActivityAt: now,
          openRanges: 2,
          requests: 19,
          bytesSent: 52_428_800,
          sourceBytes: 83_886_080,
          bitsPerSecond: 14_500_000,
          positionSec: 600,
          durationSec: 6960,
          status: "playing",
          bufferedBytes: 12 * 1024 * 1024,
        },
      ],
    },
  };

  const mgmt = {
    viewerEnabled: true,
    gateway: { reachable: true, passwordConfigured: true, sessionCount: 1, deviceCount: 2 },
    sessions: [
      {
        sessionId: "aaaa1111bbbb2222cccc3333dddd4444",
        deviceId: null,
        createdAtMs: now - 300_000,
        lastActiveAtMs: now - 5_000,
        expiresAtMs: now + 3_600_000,
        absoluteExpiresAtMs: now + 7_200_000,
      },
    ],
    devices: [],
  };

  const sandbox = {
    window: {},
    navigator: { clipboard: { writeText: async (txt) => { copiedUrl = txt; } } },
    document: {
      hidden: false,
      createElement: (tag) => makeNode(tag),
      addEventListener: () => {},
    },
    setInterval: () => 1,
    clearInterval: () => {},
    Date, Math, JSON, Number, String, Boolean, Array, Map, Set,
  };
  const src = fs.readFileSync(path.join(__dirname, "../src/renderer/sharing-page.js"), "utf8");
  vm.runInNewContext(src, sandbox, { filename: "sharing-page.js" });

  const ctl = sandbox.window.LumexSharingPage.init({
    $: (id) => nodes.get(id) || null,
    lumex: {
      getSharingActivity: async () => activity,
      getDlnaState: async () => ({ status: "stopped" }),
      onDlnaState: () => () => {},
      getWebShareManagementState: async () => mgmt,
      stopWebShareBrowserStream: async (id) => { stoppedIds.push(id); return { ok: true, stopped: true }; },
    },
    showToast: () => {},
    getAllMovies: () => [],
    posterUrl: () => "",
    openSettingsToTab: () => {},
  });

  ctl.show();
  await new Promise((r) => setImmediate(r));

  assert.equal(nodes.get("webSharePublicUrlRow").hidden, false);
  assert.equal(nodes.get("webSharePublicUrl").textContent, "watch.example.com");
  assert.equal(nodes.get("webShareStatStreams").textContent, "1 / 2");
  assert.equal(nodes.get("webShareStatStreamsSub").textContent, "1 / 1 transcoding");
  assert.equal(nodes.get("webShareStatThroughput").textContent, "14.5 Mbps");
  assert.equal(nodes.get("webShareStatDrive").textContent, "22.0 Mbps");
  assert.equal(nodes.get("webShareStatSessions").textContent, "1 active");
  assert.equal(nodes.get("sharingDevicesTitle").textContent, "Devices · 1 watching");
  assert.equal(nodes.get("webShareStreamsList").children.length, 1);

  const streamRow = nodes.get("webShareStreamsList").children[0];
  assert.equal(streamRow._parts.primary.textContent, "Arrival");
  assert.equal(streamRow._parts.mode.textContent, "Transcode");
  assert.equal(streamRow._parts.spec.textContent, "1080p · H.264 · AAC");
  assert.match(streamRow._parts.secondary.textContent, /Session aaaa1111/);
  assert.match(streamRow._parts.secondary.textContent, /10:00 \/ 1:56:00/);
  assert.equal(streamRow._parts.progress.hidden, false);

  // A preload is listed after real streams, marked, and left out of the streaming count.
  const playingStream = activity.browser.streams[0];
  const preload = {
    ...playingStream, playbackId: "pb_preload", sessionId: "bbbb1111bbbb2222cccc3333dddd4444", title: "Dune",
    preloading: true, startedAt: now - 8_000, status: undefined,
  };
  const poll = async () => {
    ctl.hide();
    ctl.show();
    await new Promise((r) => setImmediate(r));
  };
  activity.browser.streams = [preload, playingStream];
  await poll();
  assert.equal(nodes.get("sharingDevicesTitle").textContent, "Devices · 1 watching");
  assert.match(nodes.get("webShareStreamsMeta").textContent, /^1 preloading/);
  assert.equal(streamRow._parts.preload.hidden, true);
  const preloadRow = nodes.get("webShareStreamsList").children.find((r) => r._stream?.playbackId === "pb_preload");
  assert.equal(preloadRow._parts.preload.hidden, false);
  assert.equal(preloadRow._parts.progress.hidden, true);
  assert.equal(preloadRow.classList.contains("is-streaming"), false);
  assert.match(preloadRow._parts.secondary.textContent, /Not playing yet/);

  // Play takes over the preload's token: the same row becomes a stream.
  activity.browser.streams = [{ ...preload, preloading: undefined, status: "playing" }, playingStream];
  await poll();
  assert.equal(nodes.get("sharingDevicesTitle").textContent, "Devices · 2 watching");
  assert.equal(preloadRow._parts.preload.hidden, true);
  assert.equal(preloadRow.classList.contains("is-streaming"), true);

  // Stop stream button triggers IPC
  await streamRow._parts.action.trigger("click");
  assert.deepEqual(stoppedIds, ["pb_1234567890abcdef"]);

  // Copy public link button copies URL
  await nodes.get("webSharePublicCopyBtn").trigger("click");
  assert.equal(copiedUrl, "https://watch.example.com/");
});

/** The Sharing page's elements, as far as index.html has them. */
function sharingPage(lumex, labOn = true) {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const html = fs.readFileSync(path.join(__dirname, "../src/renderer/index.html"), "utf8");
  const makeNode = () => {
    const listeners = {};
    const attributes = {};
    const node = {
      children: [], dataset: {}, style: {}, attributes, hidden: false, disabled: false, textContent: "", value: "",
      classList: { on: new Set(), toggle(name, on) { on ? this.on.add(name) : this.on.delete(name); }, contains(name) { return this.on.has(name); } },
      setAttribute(name, value) { attributes[name] = value; }, getAttribute: (name) => attributes[name],
      append(...items) { this.children.push(...items); }, appendChild(item) { this.children.push(item); return item; },
      insertBefore(item) { this.children.push(item); }, replaceChildren(...items) { this.children = items; }, remove() {},
      querySelector(selector) { return selector === "path" ? (this.path ??= Object.assign(makeNode(), { parentNode: makeNode() })) : null; },
      addEventListener(type, fn) { listeners[type] = fn; },
      click: () => listeners.click?.({ preventDefault() {} }),
      submit: () => listeners.submit?.({ preventDefault() {} }),
    };
    return node;
  };
  const nodes = new Map();
  const $ = (id) => {
    if (!html.includes(`id="${id}"`) && id !== "sharingNavLive") return null;
    if (!nodes.has(id)) nodes.set(id, makeNode());
    return nodes.get(id);
  };
  const env = { $, toasts: [], copied: "", settle: () => new Promise((resolve) => setImmediate(resolve)) };
  const sandbox = {
    window: { LumexLabs: { isEnabled: () => labOn } }, navigator: { clipboard: { writeText: async (text) => { env.copied = text; } } },
    document: { hidden: false, createElement: makeNode, addEventListener() {} }, setInterval: () => 1, clearInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/renderer/sharing-page.js"), "utf8"), sandbox);
  env.page = sandbox.window.LumexSharingPage.init({
    $, showToast: (text) => env.toasts.push(text), getAllMovies: () => [], posterUrl: () => "", openSettingsToTab() {},
    lumex: {
      getSharingActivity: async () => ({ dlnaRunning: false, totals: {}, clients: [] }),
      getDlnaState: async () => ({ status: "stopped" }), onDlnaState() {}, ...lumex,
    },
  });
  return env;
}

test("the Sharing page turns on home streaming without a gateway and shows how to connect", async () => {
  const phone = { deviceId: "d1", name: "iPhone (Safari)", watching: true, lastSeenAt: Date.now() };
  const on = {
    status: "on", url: "http://lumex.local:47100", ipUrl: "http://192.168.1.20:47100",
    code: "482913", codeExpiresInMs: 272_000, qr: { size: 41, path: "M4 4h7v1h-7z" }, devices: [phone],
  };
  const tailscaleOff = { on: false, available: true };
  let home = { status: "off", devices: [], tailscale: tailscaleOff };
  const asked = [];
  const { $, page, settle } = sharingPage({
    getWebShareManagementState: async () => ({
      viewerEnabled: false, sessions: [], devices: [],
      gateway: { reachable: false, passwordConfigured: false, error: "key_missing", message: "Management key file was not found." },
    }),
    getHomeShare: async (connecting) => { asked.push(connecting); return home; },
    setHomeShareEnabled: async (enabled) => { home = enabled ? on : { status: "off", devices: [phone] }; return home; },
    setHomeShareTailscale: async (enabled) => {
      home = { ...on, tailscale: enabled ? { on: true, available: true, url: "http://100.64.0.7:47100", qr: { size: 41, path: "M0 0h1v1h-1z" } } : tailscaleOff };
      return home;
    },
    newHomeShareCode: async () => { home = on; return home; },
    removeHomeShareDevice: async () => { home = { ...on, devices: [] }; return home; },
  });
  await settle();
  assert.deepEqual(asked, [false], "no code is made while the page is closed");
  page.show();
  await settle();
  assert.equal(asked.at(-1), true);
  assert.equal($("homeShareToggleBtn").disabled, false);
  assert.equal($("homeShareConnect").hidden, true);
  assert.equal($("webShareMgmtError").textContent, "", "no gateway is normal");
  assert.equal($("awayShareToggleBtn").disabled, false, "no domain needed");
  assert.equal($("domainSetupOffer").hidden, false, "offers a domain");
  assert.match($("domainSetupOfferText").textContent, /without Tailscale/);
  assert.equal($("tailscaleBackupBlock").hidden, true);
  assert.equal($("sharingDevicesSection").hidden, true);

  const checked = (id) => $(id).attributes["aria-checked"];
  await $("homeShareToggleBtn").click();
  assert.equal(checked("homeShareToggleBtn"), "true");
  assert.deepEqual([$("homeSharePanel").hidden, $("homeShareConnect").hidden], [false, false], "turning it on opens it");
  assert.equal($("homeShareUrl").textContent, "lumex.local:47100");
  assert.equal($("homeShareIp").textContent, "192.168.1.20:47100");
  assert.equal($("homeShareCode").textContent, "482 913");
  assert.equal($("homeShareCodeHint").textContent, "4:32 left");
  assert.equal($("homeShareQr").querySelector("path").attributes.d, on.qr.path);
  assert.equal($("homeShareDevicesList").children.length, 1);
  assert.equal($("sharingNavLive").hidden, false);

  // Each way to watch has its own switch and its own link.
  assert.equal($("awayShareBlock").hidden, true);
  $("shareViaAway").click();
  assert.deepEqual([$("awayShareBlock").hidden, $("homeSharePanel").hidden, $("homeShareConnect").hidden], [false, true, true]);
  home = { ...on, tailscale: tailscaleOff };
  await $("awayShareToggleBtn").click();
  assert.equal(checked("awayShareToggleBtn"), "true");
  assert.equal($("homeShareUrl").textContent, "100.64.0.7:47100");
  assert.equal($("homeShareQr").querySelector("path").attributes.d, "M0 0h1v1h-1z");
  assert.equal($("homeShareIpRow").hidden, true);
  $("homeShareViaHome").click();
  assert.equal($("homeShareUrl").textContent, "lumex.local:47100");
  assert.equal($("homeShareQr").querySelector("path").attributes.d, on.qr.path);
  await $("awayShareToggleBtn").click();
  assert.equal(checked("awayShareToggleBtn"), "false");
  assert.equal($("webShareConnect").hidden, true, "nothing about a domain");
  home = { ...on, code: undefined, qr: undefined, codeLocked: true };
  page.hide(); page.show();
  await settle();
  assert.equal($("homeShareQr").hidden, true);
  assert.equal($("homeShareNewCodeBtn").hidden, false);
  await $("homeShareNewCodeBtn").click();
  assert.equal($("homeShareCode").textContent, "482 913");

  await $("homeShareToggleBtn").click();
  assert.equal(checked("homeShareToggleBtn"), "false");
  assert.deepEqual([$("homeSharePanel").hidden, $("homeShareConnect").hidden], [true, true]);
  assert.equal($("sharingDevicesSection").hidden, false, "devices can be removed while it is off");
});

test("the domain shows the gateway's own address and who can open it changes with one click", async () => {
  const gateway = { reachable: true, passwordConfigured: true, sessionCount: 0, deviceCount: 0, accessMode: "tailscale", host: "watch.example.com" };
  const state = () => ({ viewerEnabled: true, sessions: [], devices: [], gateway: { ...gateway } });
  const modes = [];
  const env = sharingPage({
    getWebShareManagementState: async () => state(),
    getHomeShare: async () => ({ status: "off", devices: [], tailscale: { on: false, available: false } }),
    setWebShareAccessMode: async (mode) => { modes.push(mode); gateway.accessMode = mode; return { ok: true, state: state() }; },
  });
  const { $ } = env;
  await env.settle();
  env.page.show();
  await env.settle();
  assert.equal($("awayShareBlock").hidden, false, "the one that is on opens first");
  assert.equal($("awayShareDesc").textContent, "Your domain · Tailscale only");
  assert.equal($("awayShareAccessNote").hidden, true);
  assert.match($("webShareAccessHint").textContent, /need Tailscale connected/);
  assert.equal($("webSharePublicUrl").textContent, "watch.example.com");
  assert.equal($("webShareConnectFallback").hidden, true);
  await $("webSharePublicCopyBtn").click();
  assert.equal(env.copied, "https://watch.example.com/");

  const changing = $("webShareAccessPublic").click();
  assert.equal($("webShareAccessPublic").attributes["aria-pressed"], "true", "the choice shows at once");
  assert.match($("awayShareDesc").textContent, /Changing…$/);
  await changing;
  assert.deepEqual(modes, ["public"]);
  assert.equal($("webShareAccessPublic").attributes["aria-pressed"], "true");
  assert.equal($("awayShareDesc").textContent, "Your domain · Public");
  assert.match($("webShareAccessHint").textContent, /forward port 443/, "the router step shows where Public is chosen");
  assert.match(env.toasts.at(-1), /couple of minutes/);
  await $("webShareAccessTailscale").click();
  assert.deepEqual(modes, ["public", "tailscale"]);

  // Public needs a password.
  gateway.passwordConfigured = false;
  await $("webShareMgmtRefreshBtn").click();
  await env.settle();
  assert.equal($("webShareAccessPublic").disabled, true);
  assert.match($("webShareAccessHint").textContent, /Choose a viewer password/);
});

test("Advanced says whether a missing gateway is normal, and how to fix one that stopped", async () => {
  let gateway = { reachable: false, passwordConfigured: false, sessionCount: 0, deviceCount: 0, error: "key_missing", message: "Management key file was not found." };
  const env = sharingPage({
    getWebShareManagementState: async () => ({ viewerEnabled: false, sessions: [], devices: [], gateway }),
    getHomeShare: async () => ({ status: "off", devices: [], tailscale: { on: false, available: true } }),
  });
  const { $ } = env;
  await env.settle();
  env.page.show();
  await env.settle();
  assert.deepEqual([$("webShareGatewayStatusPill").textContent, $("webShareGatewayStatusPill").dataset.state], ["No domain on this computer", "off"]);
  assert.match($("webShareGatewayHelp").textContent, /^Nothing is wrong/);
  assert.deepEqual([$("awayShareAccessNote").hidden, $("domainSetupOffer").hidden], [true, false]);
  assert.deepEqual([$("webShareSessionsGrid").hidden, $("webSharePasswordBlock").hidden], [true, true], "nothing that can't be used");

  const show = async (next) => {
    gateway = { ...gateway, ...next };
    await $("webShareMgmtRefreshBtn").click();
    await env.settle();
  };
  await show({ error: "gateway_unreachable", message: "Not reachable." });
  assert.equal($("webShareGatewayStatusPill").dataset.state, "err");
  assert.match($("webShareGatewayHelp").textContent, /start LumexWebShareGateway/);
  assert.match($("awayShareAccessNote").textContent, /isn't running/);

  await show({ error: "unauthorized", message: "Gateway rejected the management key." });
  assert.match($("webShareGatewayHelp").textContent, /rejected the management key\. To fix it.*restart LumexWebShareGateway/);

  await show({ reachable: true, error: undefined, message: undefined });
  assert.match($("webShareGatewayHelp").textContent, /viewer password/);
  assert.equal($("webSharePasswordBlock").hidden, false);
  await show({ passwordConfigured: true });
  assert.deepEqual([$("webShareGatewayHelpBlock").hidden, $("webShareSessionsGrid").hidden], [true, false]);
});

test("a Mac sets up, repairs and removes its domain from the Sharing page", async () => {
  const none = { reachable: false, passwordConfigured: false, sessionCount: 0, deviceCount: 0, error: "key_missing", message: "Management key file was not found." };
  const ready = { reachable: true, passwordConfigured: true, sessionCount: 0, deviceCount: 0, accessMode: "tailscale", host: "watch.example.com" };
  let gateway = none;
  let setup = { supported: true, installed: false, outdated: false, startsAtLogin: false };
  let answer = null;
  const asked = [];
  const lumex = {
    getWebShareManagementState: async () => ({ viewerEnabled: false, sessions: [], devices: [], gateway }),
    getHomeShare: async () => ({ status: "off", devices: [], tailscale: { on: false, available: true } }),
    getDomainSetup: async () => setup,
    setUpDomain: async (input) => {
      asked.push({ ...input });
      if (answer) return { ...answer, state: setup };
      gateway = ready;
      setup = { ...setup, installed: true };
      return { ok: true, state: setup };
    },
    removeDomain: async () => { gateway = none; setup = { ...setup, installed: false }; return { ok: true, state: setup }; },
    setDomainStartsAtLogin: async (on) => { setup = { ...setup, startsAtLogin: on }; return { ok: true, state: setup }; },
  };
  const env = sharingPage(lumex);
  const { $ } = env;
  const refresh = async () => { env.page.hide(); env.page.show(); await env.settle(); await env.settle(); };
  await refresh();
  assert.deepEqual([$("domainSetupOffer").hidden, $("awayShareAccessNote").hidden, $("domainManageBlock").hidden], [false, true, true]);
  const pages = () => [$("sharingMain").hidden, $("domainPage").hidden];
  await $("domainSetupOpenBtn").click();
  assert.deepEqual(pages(), [true, false]);
  assert.deepEqual(["domainNeeds", "domainSetupForm", "domainSetupAccess", "domainGuideBlock"].map((id) => $(id).hidden), [false, false, false, true]);
  assert.equal(env.page.back(), true, "Back leaves this page first");
  assert.deepEqual([...pages(), env.page.back()], [false, true, false]);
  await $("domainSetupOpenBtn").click();

  const fill = (password) => {
    $("domainSetupAddress").value = " watch.example.com ";
    $("domainSetupToken").value = "token";
    $("domainSetupPassword").value = password;
  };
  fill("short");
  await $("domainSetupForm").submit();
  assert.match($("domainSetupError").textContent, /at least 12 characters/);
  assert.equal(asked.length, 0);
  answer = { ok: false, message: "Cancelled. Nothing was changed." };
  fill("fake Test passw0rd");
  await $("domainSetupForm").submit();
  assert.deepEqual([$("domainSetupError").textContent, $("domainSetupForm").hidden], [answer.message, false], "what was typed stays");
  answer = null;
  $("domainSetupPublic").checked = true;
  const working = $("domainSetupForm").submit();
  assert.deepEqual([$("domainSetupForm").hidden, $("domainSetupStep").hidden], [true, false]);
  assert.deepEqual([$("domainSetupOfferText").textContent, $("domainSetupOpenBtn").textContent], ["Checking your domain…", "Show"], "the Sharing page follows along");
  await working;
  assert.deepEqual(asked.at(-1), { domain: "watch.example.com", token: "token", password: "fake Test passw0rd", accessMode: "public" });
  assert.deepEqual(pages(), [false, true], "back to where it is turned on");
  assert.equal($("domainSetupOpenBtn").textContent, "Manage your domain");
  assert.deepEqual([$("domainSetupToken").value, $("domainSetupPassword").value], ["", ""]);
  assert.deepEqual([$("domainSetupForm").hidden, $("domainSetupStep").hidden, $("domainManageBlock").hidden], [true, true, false]);
  assert.equal($("awayShareDesc").textContent, "Your domain · Tailscale only");

  gateway = { ...ready, reachable: false, error: "gateway_unreachable", message: "Not reachable." };
  setup = { ...setup, outdated: true };
  await refresh();
  assert.equal($("webShareGatewayHelp").textContent, "Your web address isn't working. Open Manage your domain under Away from home and press Update.");
  await $("domainSetupOpenBtn").click();
  assert.deepEqual([$("domainRepairBtn").textContent, $("domainManageStatus").textContent], ["Update", "Your web address isn't working. Press Update."]);
  assert.deepEqual([$("domainNeeds").hidden, $("domainSetupForm").hidden], [true, true]);
  setup = { ...setup, outdated: false };
  await $("domainRepairBtn").click();
  assert.deepEqual(asked.at(-1), {}, "asks for nothing again");
  assert.equal($("domainRepairBtn").textContent, "Repair");
  answer = { ok: false, needsDetails: true, message: "Enter your web address and Cloudflare token." };
  await $("domainRepairBtn").click();
  assert.deepEqual([$("domainSetupForm").hidden, $("domainSetupAccess").hidden, $("domainSetupSubmitBtn").textContent], [false, true, "Repair"]);
  answer = null;
  await $("domainLoginToggleBtn").click();
  assert.equal($("domainLoginToggleBtn").attributes["aria-checked"], "true");

  await $("domainRemoveBtn").click();
  assert.deepEqual([$("domainRemoveBtn").textContent, setup.installed], ["Remove for good?", true], "asks first");
  await $("domainRemoveBtn").click();
  assert.deepEqual([$("domainManageBlock").hidden, $("awayShareDesc").textContent, $("domainSetupOffer").hidden], [true, "Tailscale", false]);
  assert.deepEqual(pages(), [false, true]);

  // Without the lab nothing about it shows. Computers that can't do it from here get the guide.
  const unsupported = { ...lumex, getDomainSetup: async () => ({ supported: false, installed: false, outdated: false, startsAtLogin: false }) };
  for (const [other, offered] of [[sharingPage(lumex, false), false], [sharingPage(unsupported), true]]) {
    await other.settle();
    other.page.show();
    await other.settle();
    await other.settle();
    assert.deepEqual([other.$("domainSetupOffer").hidden, other.$("domainManageBlock").hidden], [!offered, true]);
    if (!offered) continue;
    await other.$("domainSetupOpenBtn").click();
    assert.deepEqual(["domainPage", "domainGuideBlock", "domainSetupForm"].map((id) => other.$(id).hidden), [false, false, true]);
  }
});

test("with a domain, Away from home is the domain and a Tailscale address that was on stays on in Advanced", async () => {
  const gateway = { reachable: true, passwordConfigured: true, sessionCount: 0, deviceCount: 0, accessMode: "tailscale", host: "watch.example.com" };
  let viewerEnabled = false;
  let tailscale = { on: true, available: true, url: "http://100.64.0.7:47100", qr: { size: 41, path: "M0 0h1v1h-1z" } };
  const calls = [];
  const state = () => ({ viewerEnabled, sessions: [], devices: [], gateway: { ...gateway } });
  const env = sharingPage({
    getWebShareManagementState: async () => state(),
    getHomeShare: async () => ({ status: "off", devices: [], code: "482913", codeExpiresInMs: 60_000, tailscale }),
    setWebShareViewerEnabled: async (on) => { calls.push(["domain", on]); viewerEnabled = on; return { ok: true, state: state() }; },
    setHomeShareTailscale: async (on) => { calls.push(["tailscale", on]); tailscale = { on, available: true }; return { status: "off", devices: [], tailscale }; },
    setWebShareAccessMode: async (mode) => { calls.push(["access", mode]); return { ok: true, state: state() }; },
  });
  const { $ } = env;
  const checked = (id) => $(id).attributes["aria-checked"];
  await env.settle();
  env.page.show();
  await env.settle();
  assert.deepEqual([checked("awayShareToggleBtn"), checked("tailscaleShareToggleBtn")], ["false", "true"]);
  assert.match($("awayShareDesc").textContent, /^Your domain · Tailscale only · Plain Tailscale address is on/);
  assert.deepEqual([$("tailscaleBackupBlock").hidden, $("tailscaleBackupUrl").textContent], [false, "100.64.0.7:47100"]);

  await $("awayShareToggleBtn").click();
  assert.deepEqual(calls, [["domain", true]], "only the domain changes");
  assert.deepEqual([$("webShareConnect").hidden, $("homeShareConnect").hidden, $("awayShareBackup").hidden], [false, true, false]);
  assert.equal($("awayShareDesc").textContent, "Your domain · Tailscale only");

  await $("tailscaleShareToggleBtn").click();
  assert.deepEqual(calls.slice(1), [["tailscale", false]]);
  assert.deepEqual([checked("awayShareToggleBtn"), $("awayShareBlock").hidden, $("awayShareBackup").hidden], ["true", false, true]);

  // A gateway that stops answering must not turn the switch into the Tailscale one.
  viewerEnabled = false;
  gateway.reachable = false;
  await $("webShareMgmtRefreshBtn").click();
  await env.settle();
  assert.equal($("awayShareToggleBtn").disabled, true);
  assert.match($("awayShareDesc").textContent, /login service isn't running/);
});
