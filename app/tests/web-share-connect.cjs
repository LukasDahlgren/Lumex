// One-scan pairing (headless): the QR encoder and the pairing module's QR invites.
// Runs against compiled output: LUMEX_DIST_MAIN or ../dist/main.
const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const Module = require("node:module");
process.env.NODE_PATH = [path.resolve(__dirname, "../node_modules"), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
Module._initPaths();

const distMain = process.env.LUMEX_DIST_MAIN
  || (process.env.LUMEX_TEST_DIST && path.join(process.env.LUMEX_TEST_DIST, "main"))
  || path.resolve(__dirname, "../dist/main");

const { encodeQr, qrSvgPath, byteCapacity } = require(path.join(distMain, "qr-code.js"));
const { WebSharePairing } = require(path.join(distMain, "web-share-pairing.js"));

const HOST_A = "hostAAAAAAAAAAAAAAAAAAAA";

function makeClock(start = 1_700_000_000_000) {
  const c = { t: start };
  c.now = () => c.t;
  c.advance = (ms) => { c.t += ms; };
  return c;
}

function memoryStore() {
  const store = { data: null };
  return { load: () => store.data, save: (d) => { store.data = JSON.parse(JSON.stringify(d)); } };
}

// ---------- QR encoder ----------

// Reference matrix for "HELLO" (forced byte mode, level M, mask 0), from an independent encoder
// (python-qrcode, QRData(b"HELLO", mode=MODE_8BIT_BYTE)). Rows are dark = 1.
const HELLO_M_MASK0 = [
  "111111100111001111111",
  "100000101011001000001",
  "101110100010001011101",
  "101110100011001011101",
  "101110101010101011101",
  "100000100110101000001",
  "111111101010101111111",
  "000000000101100000000",
  "101010100101000010010",
  "101010000110001000010",
  "000001100110100011111",
  "101011010110001000010",
  "011001110110101010100",
  "000000001011010100110",
  "111111100001011100111",
  "100000100011110110000",
  "101110101011011100111",
  "101110100100001100110",
  "101110101010100010101",
  "100000100110001010010",
  "111111101010101100111",
];

test("QR: matches a reference encoder bit for bit", () => {
  const q = encodeQr("HELLO", { forceMask: 0 });
  assert.equal(q.version, 1);
  assert.equal(q.size, 21);
  assert.deepEqual(q.modules.map((r) => r.map((b) => (b ? "1" : "0")).join("")), HELLO_M_MASK0);
});

test("QR: picks the smallest version that fits and rejects text that is too long", () => {
  assert.equal(byteCapacity(1), 14);
  assert.equal(byteCapacity(10), 213);
  assert.equal(encodeQr("x".repeat(14)).version, 1);
  assert.equal(encodeQr("x".repeat(15)).version, 2);
  // A screen invite link (43-char token) on a long custom domain still fits.
  const link = `https://lumex.example-household.net/#connect=${"A".repeat(43)}`;
  const q = encodeQr(link);
  assert.ok(q.version <= 6, `version ${q.version}`);
  assert.equal(q.size, q.version * 4 + 17);
  assert.throws(() => encodeQr("x".repeat(214)), /too long/);
});

test("QR: every version gets the structural patterns and a dark module", () => {
  for (let v = 1; v <= 10; v += 1) {
    const q = encodeQr("a".repeat(byteCapacity(v)));
    assert.equal(q.version, v);
    const m = q.modules;
    const n = q.size;
    // Finder corners are dark, separators light, timing alternates, the fixed dark module is set.
    for (const [x, y] of [[0, 0], [n - 1, 0], [0, n - 1]]) assert.equal(m[y][x], true);
    assert.equal(m[7][7], false);
    for (let i = 8; i < n - 8; i += 1) {
      assert.equal(m[6][i], i % 2 === 0);
      assert.equal(m[i][6], i % 2 === 0);
    }
    assert.equal(m[n - 8][8], true);
  }
});

test("QR: SVG path draws runs of dark modules inside a 4-module quiet zone", () => {
  const q = encodeQr("HELLO", { forceMask: 0 });
  const svg = qrSvgPath(q);
  assert.equal(svg.size, 29);
  assert.ok(svg.path.startsWith("M4 4h7v1h-7z"), svg.path.slice(0, 20));
  assert.match(svg.path, /^(M\d+ \d+h\d+v1h-\d+z)+$/);
  let dark = 0;
  for (const m of svg.path.matchAll(/h(\d+)v1/g)) dark += Number(m[1]);
  assert.equal(dark, q.modules.flat().filter(Boolean).length);
});

// ---------- QR invites: pairing manager ----------

test("QR invites: one use, expire, and pair the device as a player", () => {
  const clock = makeClock();
  const pairing = new WebSharePairing({ now: clock.now, hostId: HOST_A, store: memoryStore(), ipMaxAttempts: 1000 });
  const invite = pairing.issueInvite();
  assert.match(invite.token, /^[A-Za-z0-9_-]{43}$/);
  const r = pairing.redeemInvite({ invite: invite.token, deviceName: "iPhone" }, "192.168.1.50");
  assert.equal(r.ok, true);
  assert.equal(r.device.role, "player");
  assert.ok(pairing.authenticate(r.credential), "the new credential works");
  assert.deepEqual(
    pairing.redeemInvite({ invite: invite.token, deviceName: "iPhone" }, "192.168.1.51"),
    { ok: false, error: "invalid_code" },
  );

  const late = pairing.issueInvite();
  clock.advance(5 * 60_000);
  assert.deepEqual(pairing.redeemInvite({ invite: late.token, deviceName: "Pixel" }, "192.168.1.52"), { ok: false, error: "expired" });

  const first = pairing.issueInvite();
  const second = pairing.issueInvite();
  assert.equal(pairing.redeemInvite({ invite: first.token, deviceName: "Pixel" }, "192.168.1.52").ok, false);
  pairing.clearInvite();
  assert.equal(pairing.redeemInvite({ invite: second.token, deviceName: "Pixel" }, "192.168.1.52").ok, false);
});

test("QR invites: malformed tokens and per-IP rate limits", () => {
  const pairing = new WebSharePairing({ now: makeClock().now, hostId: HOST_A, ipMaxAttempts: 3 });
  for (const invite of [undefined, "", "short", "!".repeat(43), 42]) {
    assert.equal(pairing.redeemInvite({ invite, deviceName: "x" }, "192.168.1.70").ok, false);
  }
  assert.deepEqual(pairing.redeemInvite({ invite: "A".repeat(43), deviceName: "x" }, "192.168.1.70"), { ok: false, error: "rate_limited" });
});

test("one phone can stay paired at two addresses when same-name replacement is off", () => {
  const pairing = new WebSharePairing({ hostId: HOST_A, replaceSameName: false });
  const pair = () => pairing.redeemInvite({ invite: pairing.issueInvite().token, deviceName: "iPhone (Safari)" }, "192.168.1.50");
  const [byIp, byName] = [pair(), pair()];
  assert.ok(pairing.authenticate(byIp.credential));
  assert.ok(pairing.authenticate(byName.credential));
});

test("five wrong guesses lock the code until a new one is issued", () => {
  const pairing = new WebSharePairing({ hostId: HOST_A });
  const { code } = pairing.issueCode();
  const wrong = code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i += 1) pairing.pair({ code: wrong, role: "player", deviceName: "x" }, "192.168.1.70");
  assert.equal(pairing.isCodeLocked(), true);
  assert.equal(pairing.pair({ code, role: "player", deviceName: "x" }, "192.168.1.71").ok, false);
  pairing.issueCode();
  assert.equal(pairing.isCodeLocked(), false);
});
