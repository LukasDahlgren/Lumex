const assert = require("node:assert/strict");
const { test } = require("node:test");
const { describeRemoteHost, isRemoteHostDown } = require("../src/renderer/app/remote-host-status.js");

const state = (status, extra = {}) => ({
  enabled: true, status, hostLabel: "lumex.example.com", url: "https://lumex.example.com", remembered: true, movieCount: 12,
  lastSyncedAt: "2026-01-01T00:00:00Z", ...extra,
});
const withMovies = (status, extra) => describeRemoteHost(state(status, extra), { hasMovies: true });
const withoutMovies = (status, extra) => describeRemoteHost(state(status, { movieCount: 0, lastSyncedAt: null, ...extra }));

test("nothing is shown without a remote host", () => {
  assert.equal(describeRemoteHost(null), null);
  assert.equal(describeRemoteHost(state("off", { enabled: false })), null);
  assert.equal(isRemoteHostDown(null), false);
});

test("a connected host shows only the chip", () => {
  const view = withMovies("connected");
  assert.equal(view.chip.text, "Remote host · lumex.example.com");
  assert.equal(view.banner, "");
  assert.equal(view.empty, null);
  assert.equal(view.problem, "");
  assert.match(view.settings.meta, /remembered by the host until it is revoked there/);
  assert.match(withMovies("connected", { remembered: false }).settings.meta, /needs the password again after Lumex restarts/);
  assert.equal(isRemoteHostDown(state("connected")), false);
});

test("each lost state has its own banner and action", () => {
  assert.equal(withMovies("reconnecting").banner, "Lost connection to lumex.example.com. Reconnecting…");
  assert.equal(withMovies("unreachable").banner, "Can't reach lumex.example.com. Lumex keeps trying.");
  assert.equal(withMovies("host-off").banner, "Lumex isn't running on lumex.example.com, or browser streaming is off.");
  assert.equal(withMovies("signed-out").banner, "lumex.example.com no longer accepts this device. Sign in again.");
  assert.match(withMovies("signed-out", { signInLocked: true }).banner, /can't read the saved sign-in/);
  assert.deepEqual(["reconnecting", "unreachable", "host-off", "signed-out"].map((s) => withMovies(s).action), ["retry", "retry", "retry", "sign-in"]);
  for (const status of ["reconnecting", "unreachable", "host-off", "signed-out"]) {
    assert.equal(isRemoteHostDown(state(status)), true);
    assert.equal(withMovies(status).empty, null);
  }
});

test("without movies the reason replaces the empty library instead of the banner", () => {
  for (const status of ["reconnecting", "unreachable", "host-off", "signed-out"]) {
    const view = withoutMovies(status);
    assert.equal(view.banner, "");
    assert.match(view.empty.title, /lumex\.example\.com/);
    assert.equal(view.empty.text, view.problem);
  }
  assert.doesNotMatch(withoutMovies("reconnecting").problem, /Lost connection/, "it was never connected in this run");
  const connecting = withoutMovies("connecting");
  assert.equal(connecting.banner, "Connecting to lumex.example.com…");
  assert.equal(connecting.empty, null);
});

test("while Lumex looks for another computer, the chip says this one is used", () => {
  const off = (hosts, auto = {}) => describeRemoteHost({
    enabled: false, status: "off", hostLabel: "", url: "", movieCount: 0, lastSyncedAt: null,
    savedHosts: hosts.map(([name, remembered]) => ({ url: `https://${name}`, hostLabel: name, remembered, lastConnectedAt: null })),
    auto: { enabled: true, wake: true, canWake: false, order: ["https://pc.example", "https://mac.example"], ...auto },
  }, { hasMovies: true });
  const view = off([["mac.example", true], ["pc.example", true]]);
  assert.equal(view.chip.text, "This computer");
  assert.equal(view.local, true);
  assert.equal(view.settings.meta, "Lumex switches to pc.example or mac.example as soon as it answers.");
  assert.deepEqual([view.banner, view.problem, view.action, view.empty], ["", "", "", null]);
  assert.equal(off([["pc.example", false]]).chip.tone, "warn");
  assert.match(off([["pc.example", false]]).settings.meta, /Sign in to pc\.example/);
  assert.equal(off([]), null);
  assert.equal(off([["pc.example", true]], { enabled: false }), null);
});
