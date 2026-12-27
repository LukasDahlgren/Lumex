import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AccessPolicy, isTailnetAddress } from "../src/access.mjs";
import { PASSWORD, startHarness, tempDir, tick } from "./helpers.mjs";

const OUTSIDE = { "x-forwarded-for": "203.0.113.5" };
const HOME = { "x-forwarded-for": "192.168.1.20" };

test("only Tailscale's ranges and this computer count as the tailnet", () => {
  for (const ip of ["100.64.0.0", "100.108.87.46", "100.127.255.255", "::ffff:100.67.29.74", "fd7a:115c:a1e0::1", "127.0.0.1", "::1"]) {
    assert.equal(isTailnetAddress(ip), true, ip);
  }
  for (const ip of ["100.63.255.255", "100.128.0.0", "192.168.1.20", "10.0.0.1", "203.0.113.5", "::ffff:203.0.113.5", "fd7a:115c:a1e1::1", "2001:db8::1", "", "nope"]) {
    assert.equal(isTailnetAddress(ip), false, ip);
  }
});

test("a missing, damaged or unknown setting means Tailscale only, and a saved one survives a restart", () => {
  const stateDir = tempDir();
  try {
    assert.equal(new AccessPolicy({ stateDir }).mode, "tailscale");
    for (const text of ["{", "null", '{"mode":"open"}', '{"mode":["public"]}']) {
      fs.writeFileSync(path.join(stateDir, "access.json"), text);
      assert.equal(new AccessPolicy({ stateDir }).mode, "tailscale", text);
    }
    new AccessPolicy({ stateDir }).set("public");
    assert.equal(new AccessPolicy({ stateDir }).mode, "public");
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Tailscale only: every route is closed to other networks, even with a valid session", async () => {
  const h = await startHarness();
  try {
    const { jar, res } = await h.login();
    assert.equal(res.status, 200);
    const before = h.fakeHost.requests.length;
    for (const headers of [OUTSIDE, HOME]) {
      for (const p of ["/", "/login", "/assets/login.js", "/api/session", "/api/library"]) {
        const r = await h.request({ path: p, jar: new Map(jar), headers });
        assert.deepEqual([r.status, r.json], [503, { ok: false, error: "unavailable" }], p);
        assert.deepEqual(r.setCookie, [], "no cookie is set or cleared");
      }
      const post = await h.request({ method: "POST", path: "/login", headers, json: { password: PASSWORD, rememberDevice: false } });
      assert.equal(post.status, 503);
    }
    assert.equal(h.fakeHost.requests.length, before);
    assert.equal((await h.request({ path: "/api/library", jar })).status, 200, "the tailnet still works");
  } finally {
    await h.close();
  }
});

test("public opens the sign-in page only; closing again ends open streams but keeps remembered devices", async () => {
  const h = await startHarness();
  try {
    h.gateway.setAccessMode("public");
    assert.equal((await h.request({ path: "/login", headers: OUTSIDE })).status, 200);
    assert.equal((await h.request({ path: "/api/library", headers: OUTSIDE })).status, 401, "still needs the password");

    const { jar } = await h.login({ rememberDevice: true });
    const stream = await h.request({ path: `/s/${"t".repeat(32)}/media/slow`, jar, headers: OUTSIDE, abortAfterHeaders: true });
    assert.equal(stream.status, 200);
    let cut = false;
    stream.res.on("error", () => { cut = true; }).on("close", () => { cut = true; }).resume();

    h.gateway.setAccessMode("public");
    assert.equal(h.gateway.status().sessions, 1, "setting the same mode signs nobody out");
    h.gateway.setAccessMode("tailscale");
    for (let i = 0; i < 100 && !cut; i++) await tick(10);
    assert.equal(cut, true);
    assert.deepEqual([h.gateway.status().sessions, h.gateway.status().devices], [0, 1]);
    assert.equal((await h.request({ path: "/api/library", jar, headers: OUTSIDE })).status, 503);
    assert.equal((await h.request({ path: "/api/library", jar })).status, 200, "the remembered device comes back over Tailscale");
  } finally {
    await h.close();
  }
});

test("public needs a password", async () => {
  const h = await startHarness({ setPassword: false });
  try {
    assert.throws(() => h.gateway.setAccessMode("public"), { code: "password_required" });
    assert.equal(h.gateway.status().accessMode, "tailscale");
  } finally {
    await h.close();
  }
});
