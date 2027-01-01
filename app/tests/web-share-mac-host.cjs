// Hosting the owner's own domain from a Mac: the files, the install script, the setup flow and the Sharing page.
// Nothing touches the system: the script runs in a temporary prefix, and downloads and the admin step are faked.
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const plist = require("plist");
const { domainKeyFile } = require("../dist/main/domain-host-paths");
const { adminAppleScript, adminCommand, adminErrorMessage, createMacDomainSetup, loginAgentPlist } = require("../dist/main/mac-domain-setup");
const { checkDomainRecord } = require("../dist/main/web-share-access");
const { registerSharingIpcHandlers } = require("../dist/main/ipc/sharing");

const bundle = path.join(__dirname, "..", "dist", "mac-web-share");
const bundled = (name) => fs.readFileSync(path.join(bundle, name), "utf8");
const TOKEN = "0123456789012345678901234567890123456789";
const PASSWORD = "fake Test passw0rd";
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lumex-mac-host-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("each platform has its own folder for the shared keys", () => {
  assert.equal(domainKeyFile("k.txt", { ProgramData: "D:\\Data" }, "win32"), "D:\\Data\\Lumex\\web-share\\shared-auth\\k.txt");
  assert.equal(domainKeyFile("k.txt", {}, "win32"), "C:\\ProgramData\\Lumex\\web-share\\shared-auth\\k.txt");
  assert.equal(domainKeyFile("k.txt", {}, "darwin"), "/Library/Application Support/Lumex/web-share/shared-auth/k.txt");
  assert.equal(domainKeyFile("k.txt", {}, "linux"), null);
});

test("the services run as separate accounts, sandboxed, restart themselves and hold no secrets", () => {
  const services = ["caddy", "gateway"].map((name) => {
    const text = bundled(`com.lumex.web-share.${name}.plist`);
    assert.doesNotMatch(text, /KEY=|TOKEN=|\r/);
    return plist.parse(text);
  });
  assert.deepEqual(services.map((s) => s.Label), ["com.lumex.web-share.caddy", "com.lumex.web-share.gateway"], "the names update:gateway restarts");
  assert.deepEqual(services.map((s) => s.UserName), ["_lumexcaddy", "_lumexgateway"]);
  for (const s of services) {
    assert.equal(s.RunAtLoad && s.KeepAlive, true);
    assert.equal(s.ProgramArguments[0], "/usr/bin/sandbox-exec");
    assert.equal(s.Umask, 0o077);
    const logs = s.ProgramArguments.find((arg) => arg.startsWith("LOGS=")).slice(5);
    assert.equal(s.StandardErrorPath.startsWith(`${logs}/`), false, "root changes this file, so the service must not be able to replace it");
    for (const arg of s.ProgramArguments.filter((a) => a.includes("/")).slice(1)) assert.match(arg, /^(STATE=|LOGS=|--env-file=)?@LIBRARY@\//);
  }
  const caddyfile = bundled("Caddyfile");
  assert.match(caddyfile, /admin off/);
  assert.match(caddyfile, /strict_sni_host on/);
  assert.match(caddyfile, /bind tcp4\/0\.0\.0\.0/);
  assert.match(caddyfile, /import lumex_public_boundary/);
  assert.match(bundled("service.sb"), /deny file-read\* \(subpath "\/Users"\)/);
  const pins = JSON.parse(bundled("pins.json"));
  for (const value of [pins.go.sha256, pins.node.sha256, pins.node.binarySha256, pins.caddy.binarySha256]) assert.match(value, /^[a-f0-9]{64}$/);
  assert.match(bundled("caddy-build/go.mod"), new RegExp(`caddyserver/caddy/v2 v${pins.caddy.version.replace(/\./g, "\\.")}\\b`));
  assert.equal(bundled("install.sh").includes("\r"), false, "a shell script with CRLF fails on a Mac");
});

test("visitors meet the same rules on a Mac as on Windows", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", "..", rel), "utf8").replace(/\r\n/g, "\n");
  assert.equal(read("gateway/mac-host/lumex-boundary.caddy"), read("deploy/windows/web-share/caddy/lumex-boundary.caddy"));
});

test("the admin step checks the archive before it uses it, and quotes what it is given", () => {
  const command = adminCommand("/tmp/it's here/payload.tar", "a".repeat(64), ["install", "sam"]);
  const lines = command.split("\n");
  const at = (text) => lines.findIndex((line) => line.includes(text));
  assert.ok(at("cp '") < at("shasum -a 256 -c") && at("shasum -a 256 -c") < at("tar -xf") && at("tar -xf") < at("install.sh"));
  assert.match(command, /cp '\/tmp\/it'\\''s here\/payload\.tar'/);
  assert.match(command, /install\.sh" 'install' 'sam'$/);
  assert.match(adminAppleScript('echo "a\\b"', 'say "hi"'), /^do shell script "echo \\"a\\\\b\\"" with prompt "say \\"hi\\"" with administrator privileges$/);
  assert.match(adminErrorMessage("execution error: User canceled. (-128)"), /Cancelled/);
  assert.match(adminErrorMessage("lumex-error:port_443 (1)"), /port 443/);
  assert.match(adminErrorMessage("lumex-error:start_failed"), /didn't start/);
  const agent = plist.parse(loginAgentPlist("/Applications/A & B.app"));
  assert.deepEqual(agent.ProgramArguments.slice(1), ["-ngj", "-a", "/Applications/A & B.app", "--args", "--browser-share"]);
});

// Git for Windows has the same tools; the Windows `bash` on the PATH may be WSL.
const shell = process.platform === "win32" ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "sh.exe") : "/bin/sh";

test("the install script keeps keys and state when run again, and removes everything it made", { skip: !fs.existsSync(shell) && "no POSIX shell" }, (t) => {
  const dir = tempDir(t);
  const payload = path.join(dir, "payload");
  fs.cpSync(bundle, payload, { recursive: true });
  fs.mkdirSync(path.join(payload, "bin"));
  for (const name of ["caddy", "node"]) fs.writeFileSync(path.join(payload, "bin", name), name);
  fs.writeFileSync(path.join(payload, "host"), "watch.example.com");
  fs.writeFileSync(path.join(payload, "cloudflare-token"), TOKEN);
  fs.writeFileSync(path.join(payload, "setup.json"), "{}");
  const prefix = path.join(dir, "prefix").replace(/\\/g, "/");
  const run = (args, env = { LUMEX_TEST_PREFIX: prefix }) => spawnSync(shell, [path.join(payload, "install.sh").replace(/\\/g, "/"), ...args], {
    encoding: "utf8", env: { ...process.env, LUMEX_TEST_PREFIX: "", ...env },
  });
  const root = path.join(prefix, "Library/Application Support/Lumex/web-share");
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

  if (process.getuid?.() !== 0) assert.match(run(["install", "sam"], {}).stderr, /lumex-error:not_root/);
  // The test has no account called sam, so the access entry for the owner uses the real one on a Mac.
  const owner = process.platform === "darwin" ? os.userInfo().username : "sam";
  const first = run(["install", owner]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /create account _lumexgateway[\s\S]*create account _lumexcaddy[\s\S]*bootstrap system/);
  assert.equal(`${first.stdout}${first.stderr}`.includes(TOKEN), false);
  const env = (rel) => Object.fromEntries(read(rel).trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  const gateway = env("gateway/config/gateway.env");
  const caddy = env("caddy/config/caddy.env");
  const keys = ["backend-service-key", "management-key"].map((name) => read(`shared-auth/${name}.txt`));
  for (const key of [...keys, gateway.LUMEX_GATEWAY_EDGE_KEY]) assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(new Set([...keys, gateway.LUMEX_GATEWAY_EDGE_KEY]).size, 3);
  assert.equal(caddy.LUMEX_EDGE_KEY, gateway.LUMEX_GATEWAY_EDGE_KEY);
  assert.equal(gateway.LUMEX_GATEWAY_HOSTS, "watch.example.com");
  assert.equal(caddy.LUMEX_CF_API_TOKEN, TOKEN);
  assert.equal(Object.keys(caddy).some((name) => /SERVICE|MANAGEMENT/.test(name)), false, "Caddy never gets the app's keys");
  assert.doesNotMatch(caddy.LUMEX_LOG_DIR.slice(prefix.length), / /, "Caddy splits this one at spaces");
  const service = plist.parse(fs.readFileSync(path.join(prefix, "Library/LaunchDaemons/com.lumex.web-share.caddy.plist"), "utf8"));
  assert.ok(service.ProgramArguments.includes(`${root.replace(/\\/g, "/")}/bin/caddy`));
  if (process.platform !== "win32") {
    const mode = (rel) => (fs.statSync(path.join(root, rel)).mode & 0o777).toString(8);
    assert.deepEqual(["caddy/config/caddy.env", "gateway/config/gateway.env", "shared-auth/management-key.txt", "caddy/data", "gateway/state", "shared-auth"].map(mode), ["640", "640", "640", "700", "700", "711"]);
  }

  // Again, as an update that brings no programs and after an older file was left behind.
  fs.writeFileSync(path.join(root, "gateway/state/password.json"), "state");
  fs.writeFileSync(path.join(root, "caddy/data/certificate"), "cert");
  fs.writeFileSync(path.join(root, "gateway/config/src/removed.mjs"), "");
  fs.rmSync(path.join(payload, "bin"), { recursive: true });
  const again = run(["install", owner]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(["backend-service-key", "management-key"].map((name) => read(`shared-auth/${name}.txt`)), keys);
  assert.deepEqual([read("gateway/state/password.json"), read("caddy/data/certificate"), read("bin/caddy")], ["state", "cert", "caddy"]);
  assert.equal(fs.existsSync(path.join(root, "gateway/config/src/removed.mjs")), false);

  fs.writeFileSync(path.join(payload, "host"), "watch.example.com; rm");
  assert.match(run(["install", owner]).stderr, /lumex-error:bad_input/);
  assert.equal(read("bin/caddy"), "caddy", "a refused run leaves the working setup alone");

  const other = path.join(prefix, "Library/Application Support/Other.txt");
  fs.writeFileSync(other, "");
  assert.equal(run(["uninstall"]).status, 0);
  assert.equal(run(["uninstall"]).status, 0, "removing twice is fine");
  assert.deepEqual([fs.existsSync(root), fs.existsSync(path.join(prefix, "Library/Logs/Lumex")), fs.existsSync(other)], [false, false, true]);
  assert.deepEqual(fs.readdirSync(path.join(prefix, "Library/LaunchDaemons")), []);

  // A first setup that stops halfway must not look like one that worked.
  fs.writeFileSync(path.join(payload, "host"), "watch.example.com");
  fs.mkdirSync(path.join(payload, "bin"));
  for (const name of ["caddy", "node"]) fs.writeFileSync(path.join(payload, "bin", name), name);
  fs.rmSync(path.join(payload, "service.sb"));
  assert.notEqual(run(["install", owner]).status, 0);
  assert.equal(fs.existsSync(root), false);
});

/** A setup whose downloads, build and admin step are faked; the admin step only leaves the service files behind. */
function fakeSetup(t, overrides = {}) {
  const dir = tempDir(t);
  const fakeBundle = path.join(dir, "bundle");
  fs.cpSync(bundle, fakeBundle, { recursive: true });
  const content = { go: "go archive", node: "node archive", nodeBinary: "node binary", caddy: "caddy binary" };
  fs.writeFileSync(path.join(fakeBundle, "pins.json"), JSON.stringify({
    go: { url: "https://go.example/go.tar.gz", sha256: sha256(content.go) },
    node: { version: "1.2.3", url: "https://node.example/node.tar.gz", sha256: sha256(content.node), binarySha256: sha256(content.nodeBinary) },
    caddy: { version: "2.0.0", binarySha256: sha256(content.caddy) },
  }));
  const log = [];
  const env = { dir, log, content, admin: [], record: null, payload: null };
  const deps = {
    platform: "darwin", arch: "arm64", bundleDir: fakeBundle,
    root: path.join(dir, "root"), daemonsDir: path.join(dir, "daemons"), loginAgentsDir: path.join(dir, "agents"),
    appPath: "/Applications/Lumex.app", settingsFile: path.join(dir, "settings.json"), tmpDir: path.join(dir, "tmp"),
    freeBytes: () => 10 * 1024 ** 3,
    download: async (url, file) => { log.push(`download ${new URL(url).hostname}`); fs.writeFileSync(file, url.includes("go.example") ? content.go : content.node); },
    run: async (command, args, options = {}) => {
      const name = path.basename(command);
      if (name === "osascript") {
        env.admin.push(options.input);
        if (env.adminError) throw new Error(env.adminError);
        if (options.input.includes("'uninstall'")) { fs.rmSync(deps.root, { recursive: true, force: true }); fs.rmSync(deps.daemonsDir, { recursive: true, force: true }); return; }
        const put = (from, to) => { if (fs.existsSync(path.join(env.payload, from))) fs.cpSync(path.join(env.payload, from), path.join(deps.root, to), { recursive: true }); };
        for (const [from, to] of [["bin", "bin"], ["gateway", "gateway/config"], ["service.sb", "service.sb"], ["setup.json", "setup.json"],
          ["Caddyfile", "caddy/config/Caddyfile"], ["lumex-boundary.caddy", "caddy/config/lumex-boundary.caddy"], ["cloudflare-token", "shared-auth/cloudflare-token.txt"]]) put(from, to);
        fs.mkdirSync(deps.daemonsDir, { recursive: true });
        for (const name of ["gateway", "caddy"].map((service) => `com.lumex.web-share.${service}.plist`)) {
          fs.writeFileSync(path.join(deps.daemonsDir, name), fs.readFileSync(path.join(env.payload, name), "utf8").replaceAll("@LIBRARY@", dir));
        }
      } else if (name === "go") {
        log.push("build");
        env.goEnv = options.env;
        fs.writeFileSync(args[args.indexOf("-o") + 1], content.caddy);
      } else if (args[0] === "-cf") {
        env.payload = args[args.indexOf("-C") + 1];
        fs.writeFileSync(args[1], "archive");
      } else if (args.some((arg) => arg.endsWith("/bin/node"))) fs.writeFileSync(path.join(args[args.indexOf("-C") + 1], "node"), content.nodeBinary);
    },
    checkRecord: async (opts) => { log.push(`check ${opts.domain}`); return { create: env.record }; },
    management: () => ({ setPassword: async (password) => { log.push(`password ${password === PASSWORD}`); return { ok: true }; } }),
    waitForCertificate: async () => true,
    ...overrides,
  };
  fs.mkdirSync(deps.tmpDir);
  fs.writeFileSync(deps.settingsFile, JSON.stringify({ hostCacheGb: 10 }));
  return { ...env, env, deps, setup: createMacDomainSetup(deps), settings: () => JSON.parse(fs.readFileSync(deps.settingsFile, "utf8")) };
}
const details = { domain: "https://Watch.example.com/", token: TOKEN, password: PASSWORD };

test("one setup does everything, and repair keeps what is there without asking again", async (t) => {
  const f = fakeSetup(t);
  f.env.record = async () => { f.log.push("record"); };
  assert.deepEqual(f.setup.getState(), { supported: true, installed: false, outdated: false, startsAtLogin: false });
  const result = await f.setup.setUp(details);
  assert.deepEqual(result, { ok: true, state: { supported: true, installed: true, outdated: false, startsAtLogin: false } });
  assert.deepEqual(f.log, ["check watch.example.com", "download go.example", "download node.example", "build", "password true", "record"]);
  assert.deepEqual([f.env.goEnv.GOENV, f.env.goEnv.GOTOOLCHAIN, f.env.goEnv.CGO_ENABLED], ["off", "local", "0"]);
  assert.equal(f.env.admin.length, 1, "one password question");
  for (const secret of [TOKEN, PASSWORD]) assert.equal(f.env.admin[0].includes(secret), false);
  assert.deepEqual(f.settings(), { hostCacheGb: 10, customDomain: "watch.example.com", cloudflareTokenFile: path.join(f.deps.root, "shared-auth", "cloudflare-token.txt") });
  assert.deepEqual(fs.readdirSync(f.deps.tmpDir), [], "the token and the build files are gone");

  f.log.length = 0;
  f.env.record = null;
  assert.equal((await f.setup.setUp({})).ok, true);
  assert.deepEqual(f.log, ["check watch.example.com"], "nothing is downloaded, built or reset again");

  // Files copied by update:gateway from a Windows checkout have other line endings.
  const boundary = path.join(f.deps.root, "caddy", "config", "lumex-boundary.caddy");
  const text = fs.readFileSync(boundary, "utf8");
  const outdated = () => createMacDomainSetup(f.deps).getState().outdated;
  fs.writeFileSync(boundary, text.replace(/\n/g, "\r\n"));
  assert.equal(outdated(), false);
  fs.writeFileSync(boundary, `${text}# older\n`);
  assert.equal(outdated(), true);
  fs.writeFileSync(boundary, text);
  const service = path.join(f.deps.daemonsDir, "com.lumex.web-share.caddy.plist");
  const definition = fs.readFileSync(service, "utf8");
  fs.writeFileSync(service, definition.replace("<integer>10</integer>", "<integer>5</integer>"));
  assert.equal(outdated(), true);
  fs.writeFileSync(service, definition);
  assert.equal(outdated(), false);

  assert.equal(f.setup.setStartsAtLogin(true).state.startsAtLogin, true);
  let stopped = 0;
  f.env.adminError = "execution error: User canceled. (-128)";
  assert.match((await f.setup.remove(async () => { stopped += 1; })).message, /Nothing was changed/);
  assert.deepEqual([stopped, f.setup.getState().installed, f.setup.getState().startsAtLogin], [0, true, true], "sharing goes on");
  f.env.adminError = "";
  const removed = await f.setup.remove(async () => { stopped += 1; });
  assert.deepEqual([removed.ok, stopped, removed.state.installed, removed.state.startsAtLogin], [true, 1, false, false]);
  assert.deepEqual(f.settings(), { hostCacheGb: 10 });
});

test("setup stops before the admin step when something is wrong, and says what", async (t) => {
  const f = fakeSetup(t);
  for (const [input, message, needsDetails] of [
    [{}, /Enter your web address/, true],
    [{ ...details, domain: "example.com" }, /such as watch\.example\.com/, true],
    [{ ...details, domain: "not a domain" }, /such as watch\.example\.com/, true],
    [{ ...details, token: "{short}" }, /doesn't look like/, true],
    [{ ...details, password: "short" }, /at least 12/, undefined],
  ]) {
    const result = await f.setup.setUp(input);
    assert.match(result.message, message);
    assert.deepEqual([result.ok, result.needsDetails], [false, needsDetails]);
  }
  f.content.node = "changed on the way";
  assert.match((await f.setup.setUp(details)).message, /not the expected file/);
  f.content.node = "node archive";
  f.content.caddy = "another build";
  assert.match((await f.setup.setUp(details)).message, /not built as expected/);
  f.content.caddy = "caddy binary";
  assert.equal(f.env.admin.length, 0);

  f.env.adminError = "execution error: User canceled. (-128)";
  assert.match((await f.setup.setUp(details)).message, /Cancelled/);
  assert.deepEqual([f.settings(), fs.readdirSync(f.deps.tmpDir)], [{ hostCacheGb: 10 }, []]);

  assert.match((await fakeSetup(t, { freeBytes: () => 1 }).setup.setUp(details)).message, /Free up 3 GB/);
  for (const other of [{ platform: "win32" }, { arch: "x64" }]) {
    const { setup } = fakeSetup(t, other);
    assert.deepEqual([setup.getState().supported, (await setup.setUp(details)).ok], [false, false]);
  }
});

test("a repair works while Cloudflare can't be reached, and problems after installing are told", async (t) => {
  let offline = false;
  const f = fakeSetup(t, {
    checkRecord: async () => { if (offline) throw new Error("fetch failed"); return { create: async () => { throw new Error("denied"); } }; },
    waitForCertificate: async () => false,
  });
  const first = await f.setup.setUp(details);
  assert.equal(first.ok, true);
  assert.match(first.message, /could not be added at Cloudflare: denied.*no certificate for your address yet/);
  offline = true;
  assert.equal((await f.setup.setUp({})).ok, true);
  assert.equal((await f.setup.setUp({ domain: "other.example.com" })).ok, false);
});

test("the address is created only when nobody uses it", async () => {
  const check = async (records, zone = [{ id: "z1" }]) => {
    const sent = [];
    const fetchImpl = async (raw, init = {}) => {
      const url = new URL(raw);
      if (init.method) sent.push([init.method, url.pathname, JSON.parse(init.body)]);
      const result = url.pathname.endsWith("/zones") ? (url.searchParams.get("name") === "example.com" ? zone : []) : records;
      return { ok: true, status: 200, json: async () => ({ success: true, result }) };
    };
    const { create } = await checkDomainRecord({
      domain: "watch.example.com", token: TOKEN, fetchImpl,
      interfaces: { utun4: [{ address: "fd7a:115c:a1e0::1" }, { address: "100.100.20.30" }] },
    });
    return { create, sent };
  };
  assert.equal((await check([{ type: "A" }, { type: "TXT" }])).create, null, "the computer that has it keeps it");
  await assert.rejects(check([{ type: "CNAME" }]), /already used/);
  await assert.rejects(check([{ type: "A" }, { type: "AAAA" }]), /already used/);
  await assert.rejects(check([], []), /no access/);
  const free = await check([]);
  assert.deepEqual(free.sent, []);
  await free.create();
  const [[method, pathname, body]] = free.sent;
  assert.deepEqual([method, pathname, body.type, body.content, body.proxied], ["POST", "/client/v4/zones/z1/dns_records", "A", "100.100.20.30", false]);
});

test("update:gateway on a Mac compares and copies the same files the setup installs", () => {
  // Sources from a Windows checkout have CRLF, so the script must use the built copies on a Mac.
  const script = fs.readFileSync(path.join(__dirname, "..", "scripts", "update-gateway.mjs"), "utf8");
  const mac = script.slice(script.indexOf('const GATEWAY_LABEL'));
  assert.match(mac, /"dist", "mac-web-share"/);
  assert.doesNotMatch(mac, /gatewaySources\(\)|"deploy"/);
});

test("the setup needs the lab, and removing it turns sharing off too", async () => {
  const handlers = new Map();
  const calls = [];
  let lab = false;
  let viewerOn = true;
  const state = { supported: true, installed: true, outdated: false, startsAtLogin: false };
  const gateway = { reachable: true, passwordConfigured: true, sessionCount: 0, deviceCount: 0 };
  registerSharingIpcHandlers({
    handleTrusted: (name, fn) => handlers.set(name, fn), getMainWindow: () => null, syncSharingPowerSaveBlocker() {}, choosePlaybackStart: async () => 0,
  }, {
    isLabEnabled: () => lab, isViewerEnabled: () => viewerOn, setViewerEnabled: async (on) => { viewerOn = on; calls.push(`sharing ${on}`); }, isDomainSetUp: () => true,
    homeShare: { isEnabled: () => false, getState: () => ({}) },
    management: { getManagementState: async () => ({ viewerEnabled: viewerOn, gateway, sessions: [], devices: [] }), endAllSessions: async () => ({ ok: true }) },
    domainSetup: {
      getState: () => state,
      setUp: async (input) => { calls.push(input); return { ok: true, state }; },
      remove: async (stop) => { await stop(); calls.push("removed"); return { ok: true, state }; },
      setStartsAtLogin: (on) => ({ ok: on, state }),
    },
  });
  assert.equal((await handlers.get("lumex:setUpDomain")({}, details)).ok, false);
  lab = true;
  assert.equal((await handlers.get("lumex:setUpDomain")({}, { ...details, token: 5, extra: 1 })).ok, true);
  assert.equal((await handlers.get("lumex:removeDomain")({})).ok, true);
  assert.deepEqual(calls, [{ domain: details.domain, token: undefined, password: PASSWORD }, "sharing false", "removed"]);
});

test("choosing Public during setup tells only the gateway, and a refusal is said", async () => {
  const handlers = new Map();
  const modes = [];
  let access = { ok: true };
  let addressMoves = 0;
  const state = { supported: true, installed: true, outdated: false, startsAtLogin: false };
  registerSharingIpcHandlers({
    handleTrusted: (name, fn) => handlers.set(name, fn), getMainWindow: () => null, syncSharingPowerSaveBlocker() {}, choosePlaybackStart: async () => 0,
  }, {
    isLabEnabled: () => true, isViewerEnabled: () => false, setViewerEnabled: async () => {}, isDomainSetUp: () => true,
    homeShare: { isEnabled: () => false, getState: () => ({}) },
    syncAddress: async () => { addressMoves++; return { status: "unchanged", address: "" }; },
    management: { setAccessMode: async (mode) => { modes.push(mode); return access; } },
    domainSetup: { getState: () => state, setUp: async () => ({ ok: true, state }) },
  });
  const setUp = (input) => handlers.get("lumex:setUpDomain")({}, { ...details, ...input });
  assert.equal((await setUp({})).message, undefined);
  assert.equal((await setUp({ accessMode: "nonsense" })).message, undefined);
  assert.deepEqual(modes, [], "Tailscale only is where it starts");
  assert.equal((await setUp({ accessMode: "public" })).message, undefined);
  access = { ok: false, message: "No password." };
  assert.match((await setUp({ accessMode: "public" })).message, /Tailscale only.*No password/);
  assert.deepEqual([modes, addressMoves], [["public", "public"], 0], "another computer may be using the address");
});

test("the domain page says what each step needs without hiding any of it", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "index.html"), "utf8");
  const form = html.slice(html.indexOf('id="domainSetupForm"'), html.indexOf('id="domainSetupStep"'));
  assert.match(form, /Edit zone DNS<\/strong>, for this domain only/);
  assert.match(form, /href="https:\/\/dash\.cloudflare\.com\/profile\/api-tokens" target="_blank"/);
  assert.match(form, /forward port 443/);
  const page = html.slice(html.indexOf('id="domainPage"'), html.indexOf('id="sharingMain"'));
  assert.match(page, /A domain that uses Cloudflare/);
  assert.doesNotMatch(page, /sharing-info/);
});
