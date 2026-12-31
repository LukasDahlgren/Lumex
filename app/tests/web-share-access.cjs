// Who can reach Browser access, and the web address that follows it. Cloudflare is faked; nothing touches the network.
"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { syncBrowserAccessAddress, tailscaleIpv4 } = require("../dist/main/web-share-access");
const { browserAccessArg } = require("../dist/main/browser-share-lifecycle");
const { registerSharingIpcHandlers } = require("../dist/main/ipc/sharing");

const interfaces = {
  Ethernet: [{ address: "192.168.1.167" }],
  wwan: [{ address: "100.70.0.9" }, { address: "2001:db8::1" }],
  Tailscale: [{ address: "fd7a:115c:a1e0::1" }, { address: "100.108.87.46" }],
};

function fakeNet({ records = [{ id: "rec1", content: "8.8.8.8", proxied: false }], publicIp = "8.8.4.4", patchStatus = 200 } = {}) {
  const calls = [];
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  return {
    calls,
    fetchImpl: async (raw, init = {}) => {
      const url = new URL(raw);
      calls.push({ url, method: init.method ?? "GET", body: init.body, auth: init.headers?.Authorization });
      if (url.hostname === "api.ipify.org") return { ok: true, status: 200, text: async () => publicIp };
      if (init.method === "PATCH") return json(patchStatus, { success: patchStatus < 400, errors: [{ message: "denied" }], result: {} });
      if (url.pathname.endsWith("/zones")) return json(200, { success: true, result: url.searchParams.get("name") === "example.com" ? [{ id: "z1" }] : [] });
      return json(200, { success: true, result: records });
    },
  };
}
const base = { domain: "lumex.example.com", tokenFile: "token", readToken: () => " secret-token\n", interfaces };
const patches = (net) => net.calls.filter((c) => c.method === "PATCH").map((c) => JSON.parse(c.body));

test("finds the Tailscale address, not an ISP's shared range", () => {
  assert.equal(tailscaleIpv4(interfaces), "100.108.87.46");
  assert.equal(tailscaleIpv4({ wwan: interfaces.wwan }), null);
});

test("the address follows the mode, and the token only goes to Cloudflare", async () => {
  const net = fakeNet();
  assert.deepEqual(await syncBrowserAccessAddress({ ...base, mode: "tailscale", fetchImpl: net.fetchImpl }), { status: "updated", address: "100.108.87.46" });
  assert.deepEqual(patches(net), [{ content: "100.108.87.46", proxied: false }]);

  const open = fakeNet({ records: [{ id: "rec1", content: "100.108.87.46" }] });
  assert.deepEqual(await syncBrowserAccessAddress({ ...base, mode: "public", fetchImpl: open.fetchImpl }), { status: "updated", address: "8.8.4.4" });
  for (const c of [...net.calls, ...open.calls]) {
    assert.equal(c.auth, c.url.hostname === "api.cloudflare.com" ? "Bearer secret-token" : undefined);
  }
});

test("a right address is left alone, and nothing is guessed", async () => {
  const same = fakeNet({ records: [{ id: "rec1", content: "100.108.87.46" }] });
  assert.equal((await syncBrowserAccessAddress({ ...base, mode: "tailscale", fetchImpl: same.fetchImpl })).status, "unchanged");
  const cases = [
    [{ mode: "tailscale", interfaces: {} }, {}, "failed"],
    [{ mode: "public" }, { publicIp: "192.168.1.1" }, "failed"],
    [{ mode: "public" }, { publicIp: "<html>" }, "failed"],
    [{ mode: "tailscale" }, { records: [] }, "failed"],
    [{ mode: "tailscale" }, { records: [{ id: "a", content: "1.1.1.1" }, { id: "b", content: "1.0.0.1" }] }, "failed"],
    [{ mode: "tailscale", tokenFile: undefined }, {}, "skipped"],
    [{ mode: "tailscale", domain: undefined }, {}, "skipped"],
  ];
  for (const [opts, net, status] of cases) {
    const fake = fakeNet(net);
    assert.equal((await syncBrowserAccessAddress({ ...base, ...opts, fetchImpl: fake.fetchImpl })).status, status);
    assert.deepEqual(patches(fake), []);
  }
  const denied = await syncBrowserAccessAddress({ ...base, mode: "tailscale", fetchImpl: fakeNet({ patchStatus: 403 }).fetchImpl });
  assert.equal(denied.status, "failed");
  assert.match(denied.reason, /403: denied/);
  assert.ok(!denied.reason.includes("secret-token"));
});

test("--browser-access takes only the two modes", () => {
  assert.equal(browserAccessArg(["Lumex.exe", "--browser-access=public"]), "public");
  assert.equal(browserAccessArg(["Lumex.exe", "--browser-access=tailscale"]), "tailscale");
  assert.equal(browserAccessArg(["Lumex.exe", "--browser-access=open"]), null);
  assert.equal(browserAccessArg(["Lumex.exe", "--browser-share"]), undefined);
});

function controllerWith({ syncAddress, setAccessMode }) {
  const handlers = new Map();
  let accessMode = "tailscale";
  const order = [];
  const controller = registerSharingIpcHandlers({
    handleTrusted: (name, fn) => handlers.set(name, fn),
    getMainWindow: () => null, syncSharingPowerSaveBlocker() {}, choosePlaybackStart: async () => null,
  }, {
    isLabEnabled: () => true,
    isViewerEnabled: () => true,
    setViewerEnabled: async () => {},
    management: {
      setAccessMode: setAccessMode ?? (async (mode) => { order.push(`gateway ${mode}`); accessMode = mode; return { ok: true }; }),
      getManagementState: async () => ({
        viewerEnabled: true, sessions: [], devices: [],
        gateway: { reachable: true, passwordConfigured: true, sessionCount: 0, deviceCount: 0, accessMode, host: "lumex.example.com" },
      }),
    },
    syncAddress: async (mode, host) => { order.push(`address ${mode} ${host}`); return syncAddress ? syncAddress(mode) : { status: "updated", address: "x" }; },
  });
  return { controller, handlers, order };
}

test("the gateway changes before the address, and quick changes run one at a time", async () => {
  const { controller, order } = controllerWith({});
  await Promise.all([controller.setBrowserAccessMode("public"), controller.setBrowserAccessMode("tailscale")]);
  assert.deepEqual(order, [
    "gateway public", "address public lumex.example.com", "gateway tailscale", "address tailscale lumex.example.com",
  ]);
});

test("an address that doesn't follow is a warning; a refused change never touches it", async () => {
  const warned = controllerWith({ syncAddress: () => ({ status: "failed", reason: "Tailscale isn't connected on this computer" }) });
  const res = await warned.handlers.get("lumex:setWebShareAccessMode")({}, "public");
  assert.equal(res.ok, true);
  assert.match(res.message, /Tailscale isn't connected/);

  const refused = controllerWith({ setAccessMode: async () => ({ ok: false, error: "bad_request", message: "no" }) });
  assert.equal((await refused.controller.setBrowserAccessMode("public")).ok, false);
  assert.deepEqual(refused.order, []);
  assert.equal((await refused.handlers.get("lumex:setWebShareAccessMode")({}, "open")).error, "bad_request");
});

test("turning browser access on brings the address up to date", async () => {
  const { controller, order } = controllerWith({});
  assert.equal((await controller.setBrowserShareEnabled(true)).ok, true);
  for (let i = 0; i < 50 && !order.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, ["address tailscale lumex.example.com"]);
});
