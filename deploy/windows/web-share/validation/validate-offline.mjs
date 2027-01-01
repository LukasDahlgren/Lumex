#!/usr/bin/env node
/**
 * Offline validation suite for Phase 2 Windows hosting (deploy/windows/web-share/).
 *
 * Runs completely offline on loopback without modifying real Windows services,
 * credentials, DNS records, Windows Firewall, or home router settings.
 *
 * Usage:
 *   node --test deploy/windows/web-share/validation/validate-offline.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { buildConfig } from "../../../../gateway/src/config.mjs";
import { MANAGEMENT_KEY_HEADER } from "../../../../gateway/src/management.mjs";
import { signContext } from "../../../../gateway/src/proof.mjs";
import { startGateway } from "../../../../gateway/src/server.mjs";
import { createMockHostBackend } from "./mock-host-backend.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEPLOY_ROOT = path.resolve(__dirname, "..");
const CADDY_DIR = path.join(DEPLOY_ROOT, "caddy");
const CONFIG_DIR = path.join(DEPLOY_ROOT, "config");
const SCRIPTS_DIR = path.join(DEPLOY_ROOT, "scripts");

function commandExists(cmd) {
  try {
    execFileSync(cmd, ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const GATEWAY_PASSWORD = "staging-only-passphrase-20plus-chars";

/** The gateway from gateway/src on free loopback ports. `receivedRequests` holds every request Caddy let through. */
async function startValidationGateway({ hostname, edgeKey, serviceKey, backendPort, stateDir }) {
  const managementKey = crypto.randomBytes(32).toString("hex");
  const running = await startGateway(buildConfig({
    hosts: [hostname],
    edgeKey,
    serviceKey,
    managementKey,
    stateDir,
    listenPort: 0,
    managementPort: 0,
    backendPort,
    argon2: { memory: 8192, passes: 1 }, // The password hash is not what this suite tests.
  }));
  const receivedRequests = [];
  running.publicServer.prependListener("request", (req) => receivedRequests.push({ headers: { ...req.headers } }));
  await running.gateway.setPassword(GATEWAY_PASSWORD);
  const { port: managementPort } = running.managementServer.address();
  let stopped = false;
  return {
    port: running.publicServer.address().port,
    receivedRequests,
    manage: (method, reqPath, key = managementKey) =>
      httpRequest({ port: managementPort, method, reqPath, headers: { [MANAGEMENT_KEY_HEADER]: key } }),
    async stop() {
      if (stopped) return;
      stopped = true;
      await running.close();
    },
  };
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitForTcp(host, port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ host, port });
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() >= deadline) {
          reject(new Error(`Timed out waiting for ${host}:${port}`));
        } else {
          setTimeout(attempt, 80);
        }
      });
    };
    attempt();
  });
}

function httpsRequest({
  port,
  servername,
  method = "GET",
  reqPath = "/",
  headers = {},
  body = null,
  ca = null,
}) {
  const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === "host");
  // As on the real port 443, where a browser leaves the port out.
  const effectiveHeaders = hasHost ? headers : { Host: servername, ...headers };
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        servername,
        method,
        path: reqPath,
        headers: effectiveHeaders,
        ca: ca || undefined,
        rejectUnauthorized: Boolean(ca),
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function httpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function findObjectRecursive(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const val of Object.values(node)) {
    const found = findObjectRecursive(val, predicate);
    if (found) return found;
  }
  return null;
}

// ============================================================================
// Suite 1: Static configuration, templates, and PowerShell script hygiene
// ============================================================================

test("service-layout.json enforces loopback ports, restricted SIDs, disabled firewall, and DNS-only IPv4", () => {
  const layout = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, "service-layout.json"), "utf8"));
  assert.equal(layout.loopbackAddress, "127.0.0.1");
  assert.equal(layout.ports.publicHttps, 443);
  assert.equal(layout.ports.gatewayLoopback, 47101);
  assert.equal(layout.ports.hostBackendLoopback, 47102);
  assert.equal(layout.ports.legacyNativeLan, 47100);

  assert.equal(layout.services.caddy.sidType, "restricted");
  assert.equal(layout.services.gateway.sidType, "restricted");
  assert.equal(layout.services.caddy.autoStartLumexDesktop, false);
  assert.equal(layout.services.gateway.autoStartLumexDesktop, false);
  assert.equal(layout.services.caddy.defaultStartType, "demand");
  assert.equal(layout.services.gateway.defaultStartType, "demand");

  assert.ok(layout.sharedAuth.explicitlyExcluded.includes("NT SERVICE\\LumexWebShareCaddy"));
  assert.ok(layout.sharedAuth.allowedReaders.includes("NT SERVICE\\LumexWebShareGateway"));

  assert.equal(layout.dnsUpdater.recordType, "A");
  assert.equal(layout.dnsUpdater.proxied, false);
  assert.equal(layout.dnsUpdater.publishAAAA, false);

  assert.equal(layout.firewall.defaultEnabled, false);
  assert.equal(layout.firewall.localPort, 443);
  assert.equal(layout.firewall.protocol, "TCP");
});

test("example env templates and WinSW descriptor contain placeholders only (no real secrets)", () => {
  for (const file of ["caddy.env.example", "gateway.env.example", "dns-updater.env.example", "winsw-gateway.xml.template"]) {
    const content = fs.readFileSync(path.join(CONFIG_DIR, file), "utf8");
    assert.ok(!/Bearer\s+[A-Za-z0-9_-]{20,}/.test(content), `${file} must not contain a real bearer token`);
    assert.ok(!/LUMEX_EDGE_KEY=[0-9a-f]{32,}/i.test(content), `${file} must not contain a populated edge key`);
  }
  const gwEnv = fs.readFileSync(path.join(CONFIG_DIR, "gateway.env.example"), "utf8");
  assert.match(gwEnv, /LUMEX_GATEWAY_HOSTS=/);
  assert.match(gwEnv, /LUMEX_GATEWAY_PORT=47101/);
  assert.match(gwEnv, /LUMEX_GATEWAY_BACKEND_PORT=47102/);
  assert.match(gwEnv, /LUMEX_GATEWAY_MANAGEMENT_PORT=47103/);

  const winswXml = fs.readFileSync(path.join(CONFIG_DIR, "winsw-gateway.xml.template"), "utf8");
  assert.match(winswXml, /<log\s+mode="roll-by-size">/);
  assert.doesNotMatch(winswXml, /<log\s+mode="roll-by-size-time">|<autoRollAtTime>/);
});

test("PowerShell scripts enforce strict mode, ShouldProcess/WhatIf, restricted SIDs, and safety guardrails", () => {
  const mutatingScripts = [
    "Install-Services.ps1",
    "Setup-PrivateStaging.ps1",
    "Configure-Firewall.ps1",
    "Update-CloudflareDns.ps1",
    "Emergency-Shutdown.ps1",
    "Rollback-Remove.ps1",
  ];
  const allScripts = [...mutatingScripts, "Check-Health.ps1", path.join("lib", "Common.ps1")];

  for (const rel of allScripts) {
    const content = fs.readFileSync(path.join(SCRIPTS_DIR, rel), "utf8");
    assert.match(content, /Set-StrictMode -Version Latest/, `${rel} must set strict mode`);
    assert.match(content, /\$ErrorActionPreference\s*=\s*'Stop'/, `${rel} must fail on errors`);
    // Never auto-launch Lumex Desktop
    assert.ok(!/Start-Process[^\r\n]*Lumex\.exe/i.test(content), `${rel} must never launch Lumex Desktop`);
  }

  for (const rel of mutatingScripts) {
    const content = fs.readFileSync(path.join(SCRIPTS_DIR, rel), "utf8");
    assert.match(content, /SupportsShouldProcess\s*=\s*\$true/, `${rel} must support -WhatIf`);
  }

  const script = name => fs.readFileSync(path.join(SCRIPTS_DIR, name + ".ps1"), "utf8");
  const setup = script("Setup-PrivateStaging");
  assert.match(setup, /^\$deployRoot = Split-Path \$PSScriptRoot -Parent$/m);
  assert.ok(setup.indexOf("Set-LumexRestrictedAcl") > 0 &&
    setup.indexOf("Set-LumexRestrictedAcl") < setup.indexOf("New-SelfSignedCertificate"));
  assert.match(script("Update-CloudflareDns"), /\$candidate\.comment -cne \$recordMarker/);
  assert.match(script("Rollback-Remove"), /\$normalized -ne \$layout\.baseDir/);

  const installPs = fs.readFileSync(path.join(SCRIPTS_DIR, "Install-Services.ps1"), "utf8");
  assert.match(installPs, /sidtype \$ServiceName restricted/);
  assert.match(installPs, /--envfile/);
  // Node's realpath stats every path component, so each service needs Read Attributes on its parent folder.
  assert.match(installPs, /Join-Path \$BaseDir 'gateway'\) -IsDirectory -Grants @\("\$\{gatewayAccount\}:RA"\)/);
  assert.match(installPs, /Join-Path \$BaseDir 'caddy'\) -IsDirectory -Grants @\("\$\{caddyAccount\}:RA"\)/);
  assert.ok(!/"binPath=\s+\$/.test(installPs), "Install-Services.ps1 must not pack binPath= and value into one argv");

  const fwPs = fs.readFileSync(path.join(SCRIPTS_DIR, "Configure-Firewall.ps1"), "utf8");
  assert.match(fwPs, /-Enabled False/, "IPv4 allow rule must be created disabled by default");
  assert.match(fwPs, /-RemoteAddress '::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'/, "IPv6 inbound block rule must cover every IPv6 address");
  assert.match(fwPs, /-RemoteAddress '0\.0\.0\.0-255\.255\.255\.255'/, "IPv4 allow rule must cover every IPv4 address");
  assert.doesNotMatch(fwPs, /-RemoteAddress '[^']*\/0'/, "Windows Firewall rejects /0 prefixes");
  assert.match(fwPs, /-Action Block/, "IPv6 rule must be an explicit Block");
  assert.ok(!/-LocalPort\s+(80|47100|47101|47102)\b/.test(fwPs), "Firewall must never open 80 or 47100-47102");

  const dnsPs = fs.readFileSync(path.join(SCRIPTS_DIR, "Update-CloudflareDns.ps1"), "utf8");
  assert.match(dnsPs, /proxied\s*=\s*\$false/, "Cloudflare DNS updater must enforce DNS-only (proxied=false)");
  assert.match(dnsPs, /type\s*=\s*'A'/, "Cloudflare DNS updater must manage A records only");
  assert.match(dnsPs, /apex domain cannot be modified/i, "Cloudflare DNS updater must guard apex domain");
});

// ============================================================================
// Suite 2: Caddyfile adaptation (production + staging) with real Caddy binary
// ============================================================================

const hasCaddy = commandExists("caddy");

test("production and staging Caddyfile templates adapt cleanly and enforce TLS-ALPN-01, admin off, and log redaction", { skip: !hasCaddy }, () => {
  const baseEnv = {
    ...process.env,
    LUMEX_WEB_SHARE_HOST: "lumex.example.test",
    LUMEX_EDGE_KEY: "a".repeat(64),
    LUMEX_LOG_DIR: path.join(os.tmpdir(), "lumex-adapt-logs"),
    LUMEX_TLS_CERT_FILE: path.join(os.tmpdir(), "cert.pem"),
    LUMEX_TLS_KEY_FILE: path.join(os.tmpdir(), "key.pem"),
    LUMEX_HTTPS_PORT: "18443",
    LUMEX_ENABLE_HSTS: "false",
  };

  const prodJson = JSON.parse(
    execFileSync(
      "caddy",
      ["adapt", "--config", path.join(CADDY_DIR, "Caddyfile.production.template"), "--adapter", "caddyfile"],
      { env: baseEnv, encoding: "utf8" },
    ),
  );

  assert.equal(prodJson.admin?.disabled, true, "Production Caddy admin endpoint must be disabled");
  const prodServers = Object.values(prodJson.apps.http.servers);
  assert.equal(prodServers.length, 1);
  assert.deepEqual(prodServers[0].listen, [":443"], "Production must bind ONLY TCP 443 (never port 80)");
  assert.equal(prodServers[0].automatic_https?.disable_redirects, true, "HTTP->HTTPS port 80 redirects must be disabled");
  assert.equal(prodServers[0].strict_sni_host, true, "strict_sni_host must be enabled");
  assert.ok(prodServers[0].max_header_bytes <= 16384, "max_header_bytes must be bounded");

  const acmePolicy = prodJson.apps.tls.automation.policies[0];
  assert.equal(acmePolicy.issuers[0].module, "acme");
  assert.equal(acmePolicy.issuers[0].challenges?.http?.disabled, true, "HTTP-01 challenge must be disabled so ACME uses TLS-ALPN-01");

  const proxyHandler = findObjectRecursive(prodJson, (o) => o.handler === "reverse_proxy");
  assert.ok(proxyHandler, "reverse_proxy handler must exist");
  assert.equal(proxyHandler.flush_interval, 10_000_000, "positive 10ms flush preserves upstream cancellation");
  assert.equal(proxyHandler.upstreams[0].dial, "127.0.0.1:47101", "default gateway upstream must be 127.0.0.1:47101");

  const logFilter = findObjectRecursive(prodJson, (o) => o.format === "filter");
  assert.ok(logFilter, "redacted JSON log filter must exist");
  for (const secretField of [
    "request>headers>Cookie",
    "request>headers>Authorization",
    "request>headers>X-Lumex-Edge-Key",
    "request>headers>X-Lumex-Csrf",
    "request>headers>X-Lumex-Credential",
    "request>headers>X-Lumex-Management-Key",
    "request>headers>X-Lumex-Gateway-Proof",
    "request>headers>X-Lumex-Device-Name",
    "request>headers>Referer",
    "resp_headers>Set-Cookie",
  ]) {
    assert.equal(logFilter.fields[secretField]?.filter, "delete", `log filter must delete ${secretField}`);
  }

  const stagingJson = JSON.parse(
    execFileSync(
      "caddy",
      ["adapt", "--config", path.join(CADDY_DIR, "Caddyfile.staging.template"), "--adapter", "caddyfile"],
      { env: baseEnv, encoding: "utf8" },
    ),
  );
  assert.equal(stagingJson.admin?.disabled, true, "Staging Caddy admin endpoint must be disabled");
  const stgServers = Object.values(stagingJson.apps.http.servers);
  assert.deepEqual(stgServers[0].listen, ["127.0.0.1:18443"], "Staging must bind strictly to configured loopback address/port");
  assert.equal(stgServers[0].automatic_https?.disable, true, "Staging must disable ACME/auto_https");
  assert.equal(stgServers[0].strict_sni_host, true, "Staging must enable strict_sni_host");
});

// ============================================================================
// Suite 3: Live offline end-to-end TLS proxy test (real Caddy + mock gateway + mock backend)
// ============================================================================

test("live offline loopback stack enforces TLS SNI, header stripping, X-Lumex-Edge-Key, single-peer XFF, routes, ranges, fail-closed and log redaction", { skip: !hasCaddy }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-web-share-val-"));
  const logDir = path.join(tmpDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });

  const stagingHost = "lumex-staging.internal.test";
  const certPath = path.join(tmpDir, "cert.pem");
  const keyPath = path.join(tmpDir, "key.pem");
  const envFilePath = path.join(tmpDir, "caddy.env");
  const caddyDataDir = path.join(tmpDir, "caddy-data");
  const caddyConfigDir = path.join(tmpDir, "caddy-config");
  fs.mkdirSync(caddyDataDir, { recursive: true });
  fs.mkdirSync(caddyConfigDir, { recursive: true });

  // Generate ephemeral private self-signed TLS cert with SAN for stagingHost.
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "2",
    "-subj", `/CN=${stagingHost}`,
    "-addext", `subjectAltName=DNS:${stagingHost}`,
    "-keyout", keyPath,
    "-out", certPath,
  ], { stdio: "ignore" });
  const caCert = fs.readFileSync(certPath);

  const edgeKey = crypto.randomBytes(32).toString("hex");
  const backendServiceKey = crypto.randomBytes(32).toString("hex");

  const backendPort = await getFreeLoopbackPort();
  const httpsPort = await getFreeLoopbackPort();

  const backend = createMockHostBackend({
    host: "127.0.0.1",
    port: backendPort,
    serviceKey: backendServiceKey,
  });
  await backend.start();

  const gateway = await startValidationGateway({
    hostname: stagingHost,
    edgeKey,
    serviceKey: backendServiceKey,
    backendPort,
    stateDir: path.join(tmpDir, "gateway-state"),
  });

  fs.writeFileSync(
    envFilePath,
    [
      `LUMEX_WEB_SHARE_HOST=${stagingHost}`,
      `LUMEX_EDGE_KEY=${edgeKey}`,
      `LUMEX_GATEWAY_UPSTREAM=127.0.0.1:${gateway.port}`,
      `LUMEX_LOG_DIR=${logDir}`,
      `LUMEX_ENABLE_HSTS=false`,
      `LUMEX_BIND_ADDRESS=127.0.0.1`,
      `LUMEX_HTTPS_PORT=${httpsPort}`,
      `LUMEX_TLS_CERT_FILE=${certPath}`,
      `LUMEX_TLS_KEY_FILE=${keyPath}`,
    ].join("\n") + "\n",
    { mode: 0o600 },
  );

  const caddyProc = spawn(
    "caddy",
    [
      "run",
      "--config", path.join(CADDY_DIR, "Caddyfile.staging.template"),
      "--adapter", "caddyfile",
      "--envfile", envFilePath,
    ],
    {
      env: {
        ...process.env,
        XDG_DATA_HOME: caddyDataDir,
        XDG_CONFIG_HOME: caddyConfigDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let caddyStderr = "";
  caddyProc.stderr.on("data", (d) => {
    caddyStderr += d.toString("utf8");
  });

  t.after(async () => {
    if (!caddyProc.killed) {
      caddyProc.kill("SIGTERM");
      await new Promise((resolve) => caddyProc.once("exit", resolve));
    }
    await gateway.stop().catch(() => {});
    await backend.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await waitForTcp("127.0.0.1", httpsPort);

  // 1. Unknown SNI fails closed at TLS handshake.
  await assert.rejects(
    httpsRequest({ port: httpsPort, servername: "evil.example.test", reqPath: "/login", ca: caCert }),
    "Unknown SNI must fail TLS handshake",
  );

  // 2. Valid SNI + mismatched Host header or raw IP Host rejected with 421 (strict_sni_host on).
  const mismatch = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/login",
    headers: { Host: "evil.example.test" },
    ca: caCert,
  });
  assert.equal(mismatch.status, 421, `Mismatched Host header must return 421, got ${mismatch.status}`);
  const ipHost = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/login",
    headers: { Host: `127.0.0.1:${httpsPort}` },
    ca: caCert,
  });
  assert.equal(ipHost.status, 421, `Raw IP Host header must return 421, got ${ipHost.status}`);

  // 3. Direct gateway access without/wrong X-Lumex-Edge-Key is rejected (403); the management port needs its own key.
  assert.equal((await gateway.manage("GET", "/health")).status, 200);
  assert.equal((await gateway.manage("GET", "/health", edgeKey)).status, 403, "Caddy edge key must NOT open the management port");
  const gwNoKey = await httpRequest({ port: gateway.port, reqPath: "/login" });
  assert.equal(gwNoKey.status, 403);
  const gwWrongKey = await httpRequest({
    port: gateway.port,
    reqPath: "/login",
    headers: { "X-Lumex-Edge-Key": "wrong-key", "X-Forwarded-For": "127.0.0.1" },
  });
  assert.equal(gwWrongKey.status, 403);

  // 4. The management routes are not reachable through Caddy (404).
  const healthViaCaddy = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath: "/health", ca: caCert });
  assert.equal(healthViaCaddy.status, 404);
  const revokeViaCaddy = await httpsRequest({ port: httpsPort, servername: stagingHost, method: "POST", reqPath: "/revoke-all", ca: caCert });
  assert.equal(revokeViaCaddy.status, 404);

  // 5. Direct Lumex backend access without the gateway's proof, or with one signed by the wrong key, is rejected (403).
  const beNoProof = await httpRequest({ port: backendPort, reqPath: "/api/library" });
  assert.equal(beNoProof.status, 403);
  const beEdgeKey = await httpRequest({
    port: backendPort,
    reqPath: "/api/library",
    headers: signContext(edgeKey, {
      method: "GET",
      target: "/api/library",
      session: { sessionId: "0".repeat(32), profileId: "shared", role: "viewer" },
      expiresAtMs: Date.now() + 60_000,
    }, Date.now()),
  });
  assert.equal(beEdgeKey.status, 403, "Caddy edge key must NOT authenticate to Lumex backend");

  // 6. Client identity & forwarding spoofing headers are stripped; edge key & single-peer XFF injected.
  const spoofBefore = gateway.receivedRequests.length;
  const loginPageRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/login",
    headers: {
      Authorization: "Bearer spoofed-tv-token",
      "Proxy-Authorization": "Basic c3Bvb2Y=",
      "X-Lumex-Edge-Key": "attacker-spoofed-edge-key",
      "X-Lumex-Service-Key": "attacker-spoofed-service-key",
      "X-Lumex-Gateway-Key": "attacker-gw-key",
      "X-Lumex-Session-Id": "spoofed-session",
      "X-Lumex-Profile-Id": "admin",
      "X-Lumex-Role": "admin",
      "X-Lumex-Session-Expires": "9999999999999",
      "X-Lumex-Device-Id": "spoofed-device",
      "X-Lumex-Credential": "spoofed-cred",
      "X-Lumex-Management-Key": "spoofed-management-key",
      // The real gateway-to-host context names (gateway/src/proof.mjs).
      "X-Lumex-Gateway-Session": "0123456789abcdef0123456789abcdef",
      "X-Lumex-Gateway-Profile": "admin",
      "X-Lumex-Gateway-Role": "admin",
      "X-Lumex-Gateway-Expires": "9999999999999",
      "X-Lumex-Gateway-Time": "1",
      "X-Lumex-Gateway-Proof": "spoofed-gateway-proof",
      "X-Lumex-Gateway-Nonce": "0123456789abcdef0123456789abcdef",
      Referer: "https://example.invalid/s/refererLeakToken0123/media/x",
      "X-Lumex-User": "owner",
      "X-Lumex-Admin": "true",
      "X-Forwarded-For": "198.51.100.9, 10.0.0.1",
      "X-Forwarded-Host": "evil.example",
      "X-Forwarded-Proto": "http",
      "X-Forwarded-Port": "80",
      "X-Real-IP": "198.51.100.9",
      Forwarded: "for=198.51.100.9;proto=http",
      "CF-Connecting-IP": "198.51.100.9",
      "True-Client-IP": "198.51.100.9",
      "X-Client-IP": "198.51.100.9",
      "X-Remote-User": "admin",
      "X-Auth-User": "admin",
      "X-Original-URL": "/api/transfers",
      "X-Rewrite-URL": "/api/transfers",
    },
    ca: caCert,
  });
  assert.equal(loginPageRes.status, 200);
  assert.equal(loginPageRes.headers["server"], undefined, "Server header must be stripped");
  assert.equal(loginPageRes.headers["x-content-type-options"], "nosniff");
  assert.equal(loginPageRes.headers["referrer-policy"], "no-referrer");
  assert.equal(loginPageRes.headers["x-frame-options"], "DENY");
  assert.equal(loginPageRes.headers["strict-transport-security"], undefined, "HSTS must stay off when LUMEX_ENABLE_HSTS=false");

  const seenAtGw = gateway.receivedRequests[spoofBefore];
  assert.equal(seenAtGw.headers["x-lumex-edge-key"], edgeKey, "Caddy must overwrite X-Lumex-Edge-Key from secret env");
  assert.equal(seenAtGw.headers["x-forwarded-for"], "127.0.0.1", "Caddy must replace X-Forwarded-For with single peer IP");
  assert.equal(seenAtGw.headers["x-forwarded-proto"], "https");
  assert.equal(seenAtGw.headers["x-forwarded-host"], stagingHost);

  for (const stripped of [
    "authorization",
    "proxy-authorization",
    "x-lumex-service-key",
    "x-lumex-gateway-key",
    "x-lumex-session-id",
    "x-lumex-profile-id",
    "x-lumex-role",
    "x-lumex-session-expires",
    "x-lumex-device-id",
    "x-lumex-credential",
    "x-lumex-management-key",
    "x-lumex-gateway-session",
    "x-lumex-gateway-profile",
    "x-lumex-gateway-role",
    "x-lumex-gateway-expires",
    "x-lumex-gateway-time",
    "x-lumex-gateway-proof",
    "x-lumex-gateway-nonce",
    "x-lumex-user",
    "x-lumex-admin",
    "x-forwarded-port",
    "x-real-ip",
    "forwarded",
    "cf-connecting-ip",
    "true-client-ip",
    "x-client-ip",
    "x-remote-user",
    "x-auth-user",
    "x-original-url",
    "x-rewrite-url",
  ]) {
    assert.equal(seenAtGw.headers[stripped], undefined, `Header '${stripped}' must be stripped by Caddy`);
  }

  // 7. Disallowed methods, HEAD on non-media, bodies on GET, ambiguous paths, and legacy/forbidden routes blocked at Caddy edge.
  const gwCountBeforeEdgeBlocks = gateway.receivedRequests.length;
  for (const method of ["OPTIONS", "PUT", "DELETE", "PATCH"]) {
    const r = await httpsRequest({ port: httpsPort, servername: stagingHost, method, reqPath: "/api/library", ca: caCert });
    assert.equal(r.status, 405, `Method ${method} must be blocked with 405 at Caddy edge`);
  }
  const headLibrary = await httpsRequest({ port: httpsPort, servername: stagingHost, method: "HEAD", reqPath: "/api/library", ca: caCert });
  assert.equal(headLibrary.status, 405, "HEAD on /api/library must return 405");
  const headHls = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    method: "HEAD",
    reqPath: "/s/0123456789abcdef0123456789abcdef/hls/fixture-movie-1/master.m3u8",
    ca: caCert,
  });
  assert.equal(headHls.status, 405, "HEAD on HLS paths must return 405");

  const getWithBody = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    method: "GET",
    reqPath: "/login",
    headers: { "Content-Length": "4" },
    body: "test",
    ca: caCert,
  });
  assert.equal(getWithBody.status, 400, "GET with body must be rejected at edge");

  for (const badPath of [
    "/%2e%2e/api/library",
    "/assets/../secret.txt",
    "/assets/.env",
    "/.git/config",
    "/assets//double.js",
    "/assets/win%5cslash.js",
  ]) {
    const r = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath: badPath, ca: caCert });
    assert.equal(r.status, 400, `Ambiguous path '${badPath}' must be rejected with 400`);
  }

  for (const deniedRoute of [
    "/api/transfers",
    "/api/transfers/url",
    "/api/pair",
    "/api/unpair",
    "/api/invite",
    "/api/connect",
    "/api/events",
    "/api/state",
    "/api/command",
    "/api/screens",
    "/api/tracks",
    "/api/prefetch",
    "/api/copy-url",
    "/i/0123456789abcdef0123456789abcdef/poster/fixture-movie-1",
    "/remote",
    "/s/0123456789abcdef0123456789abcdef/live/fixture-movie-1.ts",
  ]) {
    const r = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath: deniedRoute, ca: caCert });
    assert.equal(r.status, 404, `Forbidden/legacy route '${deniedRoute}' must be rejected at Caddy edge`);
  }

  assert.equal(
    gateway.receivedRequests.length,
    gwCountBeforeEdgeBlocks,
    "Blocked methods, paths, and legacy routes must never reach the gateway",
  );

  // 8. Anonymous protected requests are rejected by gateway (401) with ZERO Lumex backend calls.
  const backendCallsBeforeAnon = backend.receivedRequests.length;
  const anonLib = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath: "/api/library", ca: caCert });
  assert.equal(anonLib.status, 401);
  assert.equal(backend.receivedRequests.length, backendCallsBeforeAnon, "Unauthenticated requests must never reach Lumex");

  // The page and cookie a browser needs before it may sign in, then the sign-in itself.
  const origin = `https://${stagingHost}`;
  const secrets = [];
  const openLogin = async () => {
    const page = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath: "/login", ca: caCert });
    assert.equal(page.status, 200);
    const csrf = /name="csrfToken" value="([^"]+)"/.exec(page.text)[1];
    const cookie = page.headers["set-cookie"][0].split(";")[0];
    secrets.push(csrf, cookie.split("=")[1]);
    return { Origin: origin, Cookie: cookie, "X-Lumex-Csrf": csrf };
  };
  const signIn = async () => {
    const body = JSON.stringify({ password: GATEWAY_PASSWORD, rememberDevice: false });
    const res = await httpsRequest({
      port: httpsPort,
      servername: stagingHost,
      method: "POST",
      reqPath: "/login",
      headers: { ...await openLogin(), "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) },
      body,
      ca: caCert,
    });
    assert.equal(res.status, 200);
    return res;
  };

  // 9. Oversized POST body (>64KB) rejected at Caddy edge (413).
  const bigBody = JSON.stringify({ password: "x".repeat(70 * 1024), rememberDevice: false });
  const oversizeRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    method: "POST",
    reqPath: "/login",
    headers: { ...await openLogin(), "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(bigBody)) },
    body: bigBody,
    ca: caCert,
  });
  assert.equal(oversizeRes.status, 413, "POST bodies >64KB must be rejected with 413");

  // 10. Full authenticated flow: login -> library -> embedded /player -> favorite -> media Range/416/HEAD -> HLS/subs.
  const loginRes = await signIn();
  const loginJson = JSON.parse(loginRes.text);
  const setCookie = loginRes.headers["set-cookie"]?.[0] || "";
  assert.match(setCookie, /^__Host-lumex_session=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict$/);
  const sessionCookiePair = setCookie.split(";")[0];
  const sessionCookieVal = sessionCookiePair.split("=")[1];
  const csrfToken = loginJson.session.csrfToken;

  const libRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/api/library",
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(libRes.status, 200);
  assert.equal(JSON.parse(libRes.text).movies[0].id, "fixture-movie-1");

  // Only player files and the library are compressed. Replies with secrets, and video, never are.
  const compressed = (reqPath, headers = {}) => httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath,
    headers: { Cookie: sessionCookiePair, "Accept-Encoding": "gzip", ...headers },
    ca: caCert,
  });
  const script = await compressed("/assets/app.js");
  assert.equal(script.headers["content-encoding"], "gzip");
  assert.equal(zlib.gunzipSync(script.body).toString(), "// player file\n".repeat(200));
  const unchanged = await compressed("/assets/app.js", { "If-None-Match": script.headers.etag });
  assert.deepEqual([unchanged.status, unchanged.body.length], [304, 0], "the compressed copy is recognized as current");
  const library = await compressed("/api/library");
  assert.equal(library.headers["content-encoding"], "gzip");
  assert.deepEqual(JSON.parse(zlib.gunzipSync(library.body)), JSON.parse(libRes.text));
  for (const plain of ["/", "/api/session", "/s/0123456789abcdef0123456789abcdef/media/fixture-movie-1"]) {
    const reply = await compressed(plain);
    assert.equal(reply.status, 200, plain);
    assert.equal(reply.headers["content-encoding"], undefined, plain);
  }

  // Verify gateway did NOT leak Cookie or Edge Key to Lumex backend.
  const lastBackendReq = backend.receivedRequests.at(-1);
  assert.ok(!JSON.stringify(lastBackendReq.headers).includes(backendServiceKey), "the service key only signs; it is never sent");
  for (const name of ["cookie", "x-lumex-edge-key", "x-lumex-csrf"]) assert.equal(lastBackendReq.headers[name], undefined, name);
  assert.equal(lastBackendReq.headers["x-lumex-gateway-role"], "viewer");
  assert.equal(lastBackendReq.headers["x-lumex-gateway-profile"], "shared");

  // Verify /player keeps SAMEORIGIN framing header while /api/library gets DENY.
  const playerRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/player",
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(playerRes.status, 200);
  assert.equal(playerRes.headers["x-frame-options"], "SAMEORIGIN");

  // Verify POST /api/favorite preserves X-Lumex-Csrf to gateway and strips it before backend.
  const favBody = JSON.stringify({ movieId: "fixture-movie-1", on: true });
  const favRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    method: "POST",
    reqPath: "/api/favorite",
    headers: {
      Cookie: sessionCookiePair,
      Origin: origin,
      "X-Lumex-Csrf": csrfToken,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(favBody)),
    },
    body: favBody,
    ca: caCert,
  });
  assert.equal(favRes.status, 200);
  assert.deepEqual(JSON.parse(favRes.text), { ok: true, movieId: "fixture-movie-1", on: true });

  // Verify tokenized media Range (206), unsatisfiable Range (416), HEAD (200, no stream start), HLS & VTT.
  const streamToken = "tokSecret0123456789abcdef0123456";
  const mediaPath = `/s/${streamToken}/media/fixture-movie-1`;

  const streamStarts = backend.getMediaStreamStarts();
  const headRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    method: "HEAD",
    reqPath: mediaPath,
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers["accept-ranges"], "bytes");
  assert.equal(headRes.headers["content-length"], String(backend.sampleMedia.length));
  assert.equal(backend.getMediaStreamStarts(), streamStarts, "HEAD must never start a media stream");

  const rangeRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: mediaPath,
    headers: { Cookie: sessionCookiePair, Range: "bytes=0-15" },
    ca: caCert,
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers["content-range"], `bytes 0-15/${backend.sampleMedia.length}`);
  assert.equal(rangeRes.headers["cache-control"], "no-store");
  assert.deepEqual(rangeRes.body, backend.sampleMedia.subarray(0, 16));
  assert.equal(backend.getMediaStreamStarts(), streamStarts + 1);

  const badRangeRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: mediaPath,
    headers: { Cookie: sessionCookiePair, Range: "bytes=99999-" },
    ca: caCert,
  });
  assert.equal(badRangeRes.status, 416);

  const hlsRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: `/s/${streamToken}/hls/fixture-movie-1/master.m3u8?audio=en`,
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(hlsRes.status, 200);
  assert.match(hlsRes.text, /^#EXTM3U/);

  const vttRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: `/s/${streamToken}/subs/fixture-movie-1/en.vtt`,
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(vttRes.status, 200);
  assert.match(vttRes.text, /^WEBVTT/);

  // 11. Fail closed when Lumex Desktop backend is offline (returns generic 503 unavailable).
  backend.setOffline(true);
  const offlineRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/api/library",
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(offlineRes.status, 503);
  assert.deepEqual(JSON.parse(offlineRes.text), { ok: false, error: "unavailable" });
  const offlinePage = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/",
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(offlinePage.status, 503);
  assert.match(offlinePage.headers["content-type"], /^text\/html/);
  assert.match(offlinePage.text, /Browser streaming is unavailable/);
  backend.setOffline(false);

  // 11b. Logout clears session cookie and invalidates session; the management port's revoke-all ends new sessions.
  const logoutRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    method: "POST",
    reqPath: "/logout",
    headers: { Cookie: sessionCookiePair, Origin: origin, "X-Lumex-Csrf": csrfToken },
    ca: caCert,
  });
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers["set-cookie"]?.[0] || "", /Max-Age=0/);
  const afterLogout = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/api/library",
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(afterLogout.status, 401);

  const reLogin = await signIn();
  const secondCookie = (reLogin.headers["set-cookie"]?.[0] || "").split(";")[0];
  assert.equal((await gateway.manage("POST", "/revoke-all")).status, 200);
  const afterRevoke = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/api/library",
    headers: { Cookie: secondCookie },
    ca: caCert,
  });
  assert.equal(afterRevoke.status, 401, "A revoked session must fail immediately");

  // Query strings stay out of the access log (checked in step 13); the login page takes none.
  const loginQuery = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath: "/login?secretQuery=shouldNotLog", ca: caCert });
  assert.equal(loginQuery.status, 400);

  // 12. Fail closed when gateway is stopped (Caddy returns generic 503 unavailable).
  await gateway.stop();
  const gwDownRes = await httpsRequest({
    port: httpsPort,
    servername: stagingHost,
    reqPath: "/api/library",
    headers: { Cookie: sessionCookiePair },
    ca: caCert,
  });
  assert.equal(gwDownRes.status, 503);
  assert.deepEqual(JSON.parse(gwDownRes.text), { ok: false, error: "unavailable" });

  for (const reqPath of ["/", "/login", "/player"]) {
    const page = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath, ca: caCert });
    assert.equal(page.status, 503);
    assert.match(page.headers["content-type"], /^text\/html/);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.match(page.text, /Browser streaming is unavailable/);
    assert.doesNotMatch(page.text, /<form/);
  }

  // 13. Redacted JSON access log verification: zero secrets, cookies, tokens, or query strings.
  const accessLogPath = path.join(logDir, "caddy-access.log");
  // Give Caddy a brief moment to flush buffered log entries.
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(fs.existsSync(accessLogPath), `Expected redacted access log at ${accessLogPath}\nCaddy stderr:\n${caddyStderr}`);
  const logRaw = fs.readFileSync(accessLogPath, "utf8");
  const lines = logRaw.trim().split("\n").filter(Boolean);
  assert.ok(lines.length >= 5, "Expected multiple structured JSON access log lines");
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line), "Every access log line must be valid JSON");
  }
  for (const secret of [
    edgeKey,
    sessionCookieVal,
    csrfToken,
    ...secrets,
    GATEWAY_PASSWORD,
    streamToken,
    "spoofed-tv-token",
    "spoofed-cred",
    "spoofed-management-key",
    "spoofed-gateway-proof",
    "refererLeakToken0123",
    "shouldNotLog",
  ]) {
    assert.ok(!logRaw.includes(secret), `Access log leaked sensitive value: ${secret.slice(0, 8)}...`);
  }
  assert.match(logRaw, /\/s\/\[REDACTED\]\/media\/fixture-movie-1/, "Tokenized media URI must be redacted in access logs");
});

test("opt-in HSTS emits Strict-Transport-Security only when LUMEX_ENABLE_HSTS=true", { skip: !hasCaddy }, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-hsts-val-"));
  const logDir = path.join(tmpDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const stagingHost = "lumex-hsts.internal.test";
  const certPath = path.join(tmpDir, "cert.pem");
  const keyPath = path.join(tmpDir, "key.pem");
  const envFilePath = path.join(tmpDir, "caddy.env");

  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "2",
    "-subj", `/CN=${stagingHost}`,
    "-addext", `subjectAltName=DNS:${stagingHost}`,
    "-keyout", keyPath,
    "-out", certPath,
  ], { stdio: "ignore" });
  const caCert = fs.readFileSync(certPath);

  const edgeKey = crypto.randomBytes(32).toString("hex");
  const backendServiceKey = crypto.randomBytes(32).toString("hex");
  const httpsPort = await getFreeLoopbackPort();
  // The gateway only shows its login page while the app is listening.
  const backendPort = await getFreeLoopbackPort();
  const backend = createMockHostBackend({ port: backendPort, serviceKey: backendServiceKey });
  await backend.start();
  const gateway = await startValidationGateway({
    hostname: stagingHost,
    edgeKey,
    serviceKey: backendServiceKey,
    backendPort,
    stateDir: path.join(tmpDir, "gateway-state"),
  });

  fs.writeFileSync(
    envFilePath,
    [
      `LUMEX_WEB_SHARE_HOST=${stagingHost}`,
      `LUMEX_EDGE_KEY=${edgeKey}`,
      `LUMEX_GATEWAY_UPSTREAM=127.0.0.1:${gateway.port}`,
      `LUMEX_LOG_DIR=${logDir}`,
      `LUMEX_ENABLE_HSTS=true`,
      `LUMEX_BIND_ADDRESS=127.0.0.1`,
      `LUMEX_HTTPS_PORT=${httpsPort}`,
      `LUMEX_TLS_CERT_FILE=${certPath}`,
      `LUMEX_TLS_KEY_FILE=${keyPath}`,
    ].join("\n") + "\n",
    { mode: 0o600 },
  );

  const caddyProc = spawn(
    "caddy",
    ["run", "--config", path.join(CADDY_DIR, "Caddyfile.staging.template"), "--adapter", "caddyfile", "--envfile", envFilePath],
    {
      env: { ...process.env, XDG_DATA_HOME: path.join(tmpDir, "data"), XDG_CONFIG_HOME: path.join(tmpDir, "cfg") },
      stdio: ["ignore", "ignore", "ignore"],
    },
  );

  t.after(async () => {
    if (!caddyProc.killed) {
      caddyProc.kill("SIGTERM");
      await new Promise((resolve) => caddyProc.once("exit", resolve));
    }
    await gateway.stop().catch(() => {});
    await backend.stop().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await waitForTcp("127.0.0.1", httpsPort);
  const res = await httpsRequest({ port: httpsPort, servername: stagingHost, reqPath: "/login", ca: caCert });
  assert.equal(res.status, 200);
  assert.equal(res.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
});
