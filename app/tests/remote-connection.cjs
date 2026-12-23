const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { findCompiler } = require("./helpers/c-compiler.cjs");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { pushRemoteConnection, sanitizeRemoteConnection } = require(path.join(dist, "main/remote-connection.js"));
const live = { hostLabel: "lumex.example.com", status: "connected", bitsPerSecond: 84e6, latencyMs: 23 };
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const second = async (t) => { t.mock.timers.tick(1000); await settle(); };

// Compiles and runs tests/remote-connection.c: the text both native players show.
test("native players clean the host name and format the connection", (t) => {
  const compiler = findCompiler();
  if (!compiler) return t.skip("no C compiler");
  const [command, prefix, env] = compiler;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-remote-connection-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, process.platform === "win32" ? "remote-connection.exe" : "remote-connection");
  execFileSync(command, [...prefix, "-Wall", "-Wextra", "-Werror", path.join(__dirname, "remote-connection.c"), "-o", binary], { env, stdio: "pipe" });
  execFileSync(binary, { env, stdio: "pipe" });
});

test("connection values are bounded and the host name is plain text", () => {
  assert.deepEqual(sanitizeRemoteConnection(live), live);
  assert.deepEqual(sanitizeRemoteConnection({ hostLabel: "a\n\u202Eb\u0000", status: "odd", bitsPerSecond: NaN, latencyMs: -1 }),
    { hostLabel: "ab", status: "connected", bitsPerSecond: null, latencyMs: null });
  const wide = sanitizeRemoteConnection({ hostLabel: "🦊".repeat(200), status: "reconnecting", bitsPerSecond: 1e15, latencyMs: 1e9 });
  assert.deepEqual(wide, { hostLabel: "🦊".repeat(80), status: "reconnecting", bitsPerSecond: 1e12, latencyMs: 60_000 });
  assert.equal(sanitizeRemoteConnection({ ...live, hostLabel: "\r\n" }).hostLabel, "Remote host");
});

test("pushes at once, then only changes that matter, until stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const sent = [];
  let now = live;
  const stop = pushRemoteConnection(async (state) => { sent.push(state); }, () => now);
  await settle();
  assert.deepEqual(sent, [live]);
  now = { ...live, bitsPerSecond: 85e6, latencyMs: 24 };
  await second(t);
  assert.equal(sent.length, 1, "small jitter is not sent");
  for (const change of [{ bitsPerSecond: 60e6 }, { bitsPerSecond: null }, { status: "reconnecting" }, { latencyMs: null }, { hostLabel: "other" }]) {
    now = { ...now, ...change };
    await second(t);
    assert.deepEqual(sent.at(-1), now);
    await second(t);
  }
  assert.equal(sent.length, 6);
  stop();
  now = live;
  await second(t);
  assert.equal(sent.length, 6);
});

test("a slow helper gets one message at a time, and a failed one is sent again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const waiting = [];
  const stop = pushRemoteConnection(() => new Promise((resolve, reject) => waiting.push({ resolve, reject })), () => live);
  await second(t);
  await second(t);
  assert.equal(waiting.length, 1);
  waiting[0].reject(new Error("timed out"));
  await settle();
  await second(t);
  assert.equal(waiting.length, 2);
  waiting[1].resolve();
  await settle();
  await second(t);
  assert.equal(waiting.length, 2);
  stop();
});

test("clearing is sent once, and a helper without the method is left alone", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const cleared = [];
  pushRemoteConnection(async (state) => { cleared.push(state); });
  let attempts = 0;
  pushRemoteConnection(async () => { attempts++; throw new Error("Method not found"); }, () => live);
  for (let i = 0; i < 20; i++) await second(t);
  assert.deepEqual(cleared, [null]);
  assert.equal(attempts, 5);
});
