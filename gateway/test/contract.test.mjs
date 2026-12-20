// Guards against drift from the Phase 1 browser contract in app/src/shared/web-share-browser.ts (read-only).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BROWSER_DEFAULTS } from "../src/config.mjs";
import { CSRF_HEADER } from "../src/gateway.mjs";
import { PROFILE_ID, VIEWER_PERMISSIONS } from "../src/sessions.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const browserTs = path.join(root, "app", "src", "shared", "web-share-browser.ts");
const protocolTs = path.join(root, "app", "src", "shared", "web-share-protocol.ts");

test("gateway constants match the shared browser contract", { skip: !fs.existsSync(browserTs) && "app sources absent" }, () => {
  const src = fs.readFileSync(browserTs, "utf8");
  const defaults = /WEB_SHARE_BROWSER_DEFAULTS = Object\.freeze\(\{([\s\S]*?)\}\s*satisfies/.exec(src)[1];
  const minute = 60_000;
  for (const [key, value] of Object.entries(BROWSER_DEFAULTS)) {
    const m = new RegExp(`\\b${key}:\\s*([^,\\n]+),`).exec(defaults);
    assert.ok(m, `${key} missing from WEB_SHARE_BROWSER_DEFAULTS`);
    const expr = m[1].trim();
    assert.match(expr, /^[\d_\s*minute]+$/, `${key} is a simple expression`);
    // eslint-disable-next-line no-new-func
    const parsed = Function("minute", `return (${expr.replace(/_/g, "")});`)(minute);
    assert.equal(value, parsed, key);
  }
  assert.match(src, new RegExp(`WEB_SHARE_PROFILE_ID = "${PROFILE_ID}"`));
  assert.match(src, new RegExp(`viewer: Object\\.freeze\\(\\[${VIEWER_PERMISSIONS.map((p) => `"${p}"`).join(", ")}\\]`));
  for (const error of ["invalid_credentials", "forbidden", "bad_request", "unavailable", "rate_limited", "unauthenticated"]) {
    assert.ok(src.includes(`"${error}"`), error);
  }
  assert.match(fs.readFileSync(protocolTs, "utf8"), new RegExp(`WEB_SHARE_CSRF_HEADER = "${CSRF_HEADER}"`));
});

test("Windows staging and production templates match gateway configuration", async () => {
  const { loadConfig } = await import("../src/config.mjs");
  const dir = path.join(root, "deploy/windows/web-share");
  const template = fs.readFileSync(path.join(dir, "config/gateway.env.example"), "utf8");
  const setup = fs.readFileSync(path.join(dir, "scripts/Setup-PrivateStaging.ps1"), "utf8");
  const staging = setup.split('$gatewayEnvContent = @"')[1].split('"@')[0];
  const layout = JSON.parse(fs.readFileSync(path.join(dir, "config/service-layout.json"), "utf8"));
  for (const source of [template, staging]) {
    const env = Object.fromEntries([...source.matchAll(/^(LUMEX_\w+)=(.+)$/gm)].map(([, k, v]) => [k, v]));
    assert.ok(env.LUMEX_GATEWAY_HOSTS && env.LUMEX_GATEWAY_EDGE_KEY && env.LUMEX_GATEWAY_STATE_DIR);
    Object.assign(env, {
      LUMEX_GATEWAY_HOSTS: "test.lumex.local",
      LUMEX_GATEWAY_EDGE_KEY: "a".repeat(64),
      LUMEX_GATEWAY_STATE_DIR: root,
      LUMEX_GATEWAY_LOGIN_DIR: root,
    });
    const config = loadConfig(env, { readFile: file => {
      if (file === env.LUMEX_GATEWAY_SERVICE_KEY_FILE) return "b".repeat(64);
      if (file === env.LUMEX_GATEWAY_MANAGEMENT_KEY_FILE) return "c".repeat(64);
      throw new Error("Unrecognized credential path");
    } });
    assert.equal(config.listenPort, layout.ports.gatewayLoopback);
    assert.equal(config.backend.port, layout.ports.hostBackendLoopback);
    assert.equal(config.managementPort, layout.ports.managementLoopback);
  }
});
