// Web Sharing custom-domain DNS sync (headless; Cloudflare API is stubbed, no network I/O).
const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");
const { syncCloudflareARecord, lanAddressFromUrls } = require(path.join(distMain, "web-share-dns.js"));

function fakeCloudflare({ zone = "example.com", records = [{ id: "rec1", content: "192.168.1.10" }], failPatch = false } = {}) {
  const calls = [];
  const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body, auth: init.headers?.Authorization });
    const u = new URL(url);
    if (u.pathname.endsWith("/zones")) {
      const name = u.searchParams.get("name");
      return json(200, { success: true, result: name === zone ? [{ id: "zone1" }] : [] });
    }
    if (u.pathname.endsWith("/zones/zone1/dns_records")) return json(200, { success: true, result: records });
    if (init.method === "PATCH") {
      if (failPatch) return json(403, { success: false, errors: [{ message: "Authentication error" }], result: null });
      return json(200, { success: true, result: {} });
    }
    return json(404, { success: false, errors: [{ message: "not found" }], result: null });
  };
  return { calls, fetchImpl };
}

const base = { domain: "lumex.example.com", tokenFile: "token", readToken: () => " secret-token\n" };

test("points the A record at a new LAN address", async () => {
  const cf = fakeCloudflare();
  const result = await syncCloudflareARecord({ ...base, address: "192.168.1.20", fetchImpl: cf.fetchImpl });
  assert.deepEqual(result, { status: "updated", previous: "192.168.1.10", address: "192.168.1.20" });
  const patch = cf.calls.find((c) => c.method === "PATCH");
  assert.ok(patch.url.endsWith("/zones/zone1/dns_records/rec1"));
  assert.deepEqual(JSON.parse(patch.body), { content: "192.168.1.20" });
  assert.ok(cf.calls.every((c) => c.auth === "Bearer secret-token"));
});

test("leaves a record that already matches untouched", async () => {
  const cf = fakeCloudflare();
  const result = await syncCloudflareARecord({ ...base, address: "192.168.1.10", fetchImpl: cf.fetchImpl });
  assert.equal(result.status, "unchanged");
  assert.ok(!cf.calls.some((c) => c.method === "PATCH"));
});

test("never creates records or picks between several", async () => {
  for (const records of [[], [{ id: "a", content: "192.168.1.1" }, { id: "b", content: "192.168.1.2" }]]) {
    const cf = fakeCloudflare({ records });
    const result = await syncCloudflareARecord({ ...base, address: "192.168.1.20", fetchImpl: cf.fetchImpl });
    assert.equal(result.status, "skipped");
    assert.ok(!cf.calls.some((c) => c.method && c.method !== "GET"));
  }
});

test("refuses non-private addresses without calling Cloudflare", async () => {
  const cf = fakeCloudflare();
  for (const address of ["100.108.87.46", "8.8.8.8", "127.0.0.1"]) {
    const result = await syncCloudflareARecord({ ...base, address, fetchImpl: cf.fetchImpl });
    assert.equal(result.status, "skipped");
  }
  assert.equal(cf.calls.length, 0);
});

test("reports failures without throwing or leaking the token", async () => {
  const cf = fakeCloudflare({ failPatch: true });
  const result = await syncCloudflareARecord({ ...base, address: "192.168.1.20", fetchImpl: cf.fetchImpl });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /403/);
  assert.ok(!result.reason.includes("secret-token"));

  const missing = await syncCloudflareARecord({
    ...base,
    address: "192.168.1.20",
    readToken: () => { const e = new Error("ENOENT: /secret/path"); e.code = "ENOENT"; throw e; },
    fetchImpl: cf.fetchImpl,
  });
  assert.deepEqual(missing, { status: "failed", reason: "cannot read token file: ENOENT" });
});

test("finds the LAN address in custom-domain share URLs", () => {
  assert.equal(lanAddressFromUrls(["https://lumex.example.com/", "http://192.168.1.167:47100/"]), "192.168.1.167");
  assert.equal(lanAddressFromUrls(["https://lumex.example.com/"]), null);
  assert.equal(lanAddressFromUrls(["http://127.0.0.1:47100/", "not a url"]), null);
});
