const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_DIST_MAIN
  ? path.dirname(process.env.LUMEX_DIST_MAIN)
  : process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const {
  WEB_SHARE_BROWSER_DEFAULTS: defaults,
  WEB_SHARE_PERMISSIONS: permissions,
  WEB_SHARE_PROFILE_ID,
} = require(path.join(dist, "shared/web-share-browser.js"));

test("Web Share reserves transfer permissions for a disabled future admin", () => {
  assert.deepEqual(permissions.viewer, ["browse", "play", "editFavorites", "editWatchlist"]);
  assert.deepEqual(permissions.admin, [...permissions.viewer, "viewTransfers", "upload", "cancelTransfer"]);
  assert.equal(defaults.adminEnabled, false);
  assert.ok(Object.isFrozen(permissions) && Object.values(permissions).every(Object.isFrozen));
});

test("one shared profile, shared history without public exposure, and aggregate playback limits", () => {
  assert.equal(WEB_SHARE_PROFILE_ID, "shared");
  assert.ok(Object.isFrozen(defaults));
  assert.equal(defaults.publicAccessEnabled, false);
  assert.equal(defaults.historyEnabled, true);
  assert.equal(defaults.maxStreams, 4);
  assert.equal(defaults.maxTranscodes, 1);
  assert.equal(defaults.aggregateMbps, 500);
  assert.equal(defaults.sourceMbps, 500);
});

test("browser timeouts use milliseconds and login budgets use one-minute windows", () => {
  assert.equal(defaults.idleTimeoutMs, 1_800_000);
  assert.equal(defaults.absoluteTimeoutMs, 43_200_000);
  assert.equal(defaults.rememberDeviceMs, 2_592_000_000);
  assert.equal(defaults.playbackLeaseMs, 30_000);
  assert.equal(defaults.loginAttemptsPerSourcePerMinute, 5);
  assert.equal(defaults.loginAttemptsGlobalPerMinute, 30);
  assert.equal(defaults.maxConcurrentPasswordChecks, 2);
});
