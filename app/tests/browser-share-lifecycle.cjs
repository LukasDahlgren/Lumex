const test = require("node:test");
const assert = require("node:assert/strict");

const {
  BROWSER_SHARE_ARG,
  SHOW_WINDOW_ARG,
  buildQuitConfirmContent,
  enableBrowserShareWithRetry,
  hasBrowserShareArg,
  hasQuitArg,
  hasShowWindowArg,
  stopBrowserShareForQuit,
} = require("../dist/main/browser-share-lifecycle");
const { registerSharingIpcHandlers } = require("../dist/main/ipc/sharing");

test("hasQuitArg detects --quit only when present", () => {
  assert.equal(hasQuitArg(["Lumex.exe", "--quit"]), true);
  assert.equal(hasQuitArg(["Lumex.exe", "--browser-share"]), false);
  assert.equal(hasQuitArg(null), false);
});

test("hasBrowserShareArg detects --browser-share only when present", () => {
  assert.equal(hasBrowserShareArg(["Lumex.exe", BROWSER_SHARE_ARG]), true);
  assert.equal(hasBrowserShareArg(["Lumex.exe", "--dev-playback"]), false);
  assert.equal(hasBrowserShareArg(["Lumex.exe", "--browser-share=1"]), false);
  assert.equal(hasBrowserShareArg([]), false);
  assert.equal(hasBrowserShareArg(null), false);
});

test("hasShowWindowArg detects --show-window only when present", () => {
  assert.equal(hasShowWindowArg(["Lumex.exe", BROWSER_SHARE_ARG, SHOW_WINDOW_ARG]), true);
  assert.equal(hasShowWindowArg(["Lumex.exe", BROWSER_SHARE_ARG]), false);
  assert.equal(hasShowWindowArg(["Lumex.exe", "--show-window=1"]), false);
  assert.equal(hasShowWindowArg([]), false);
  assert.equal(hasShowWindowArg(null), false);
});

test("buildQuitConfirmContent tailors copy for browser share, transfers, and both", () => {
  const browserWindow = buildQuitConfirmContent({ canBackground: true, hasTransfers: false, hasBrowserShare: true });
  assert.equal(browserWindow.title, "Browser streaming is on");
  assert.equal(browserWindow.quitLabel, "Quit and stop streaming");
  assert.equal(browserWindow.keepLabel, "Keep open");
  assert.match(browserWindow.message, /stops anyone watching/i);
  assert.match(browserWindow.backgroundHint, /keep browser streaming running/i);

  const browserTray = buildQuitConfirmContent({ canBackground: false, hasTransfers: false, hasBrowserShare: true });
  assert.equal(browserTray.keepLabel, "Keep running");

  const transfersOnly = buildQuitConfirmContent({ canBackground: true, hasTransfers: true, hasBrowserShare: false });
  assert.equal(transfersOnly.title, "Lumex transfers in progress");
  assert.equal(transfersOnly.quitLabel, "Quit and cancel transfers");

  const both = buildQuitConfirmContent({ canBackground: true, hasTransfers: true, hasBrowserShare: true });
  assert.equal(both.title, "Lumex is active");
  assert.equal(both.quitLabel, "Quit and stop all");
  assert.match(both.message, /active transfers, and browser streaming/i);
});

test("enableBrowserShareWithRetry returns immediately if viewer is already enabled", async () => {
  let calls = 0;
  const result = await enableBrowserShareWithRetry({
    isViewerEnabled: () => true,
    enableViewer: async () => {
      calls += 1;
      return { ok: true };
    },
  });
  assert.deepEqual(result, { ok: true, alreadyEnabled: true, attempts: 0 });
  assert.equal(calls, 0);
});

test("enableBrowserShareWithRetry retries while gateway is starting and succeeds once ready", async () => {
  let clock = 1000;
  let attempts = 0;
  const sleeps = [];
  const result = await enableBrowserShareWithRetry(
    {
      isViewerEnabled: () => false,
      enableViewer: async () => {
        attempts += 1;
        if (attempts < 3) {
          return {
            ok: false,
            error: "unavailable",
            message: "Gateway unreachable",
            state: {
              viewerEnabled: false,
              gateway: { reachable: false, passwordConfigured: false, sessionCount: 0, deviceCount: 0 },
              sessions: [],
              devices: [],
            },
          };
        }
        return { ok: true };
      },
    },
    {
      maxWaitMs: 10_000,
      intervalMs: 500,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    },
  );
  assert.deepEqual(result, { ok: true, attempts: 3 });
  assert.deepEqual(sleeps, [500, 500]);
});

test("enableBrowserShareWithRetry fails fast when gateway is reachable without a configured password", async () => {
  let attempts = 0;
  const result = await enableBrowserShareWithRetry(
    {
      isViewerEnabled: () => false,
      enableViewer: async () => {
        attempts += 1;
        return {
          ok: false,
          error: "unavailable",
          message: "Connect the gateway and set a password before turning on browser streaming.",
          state: {
            viewerEnabled: false,
            gateway: { reachable: true, passwordConfigured: false, sessionCount: 0, deviceCount: 0 },
            sessions: [],
            devices: [],
          },
        };
      },
    },
    { maxWaitMs: 30_000, intervalMs: 1_000, sleep: async () => { throw new Error("should not sleep"); } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 1);
  assert.equal(attempts, 1);
  assert.match(result.message, /set a password/i);
});

test("enableBrowserShareWithRetry stops when cancelled mid-wait", async () => {
  let stopped = false;
  const result = await enableBrowserShareWithRetry(
    {
      isViewerEnabled: () => false,
      isStopped: () => stopped,
      enableViewer: async () => ({ ok: false, error: "unavailable", message: "Gateway starting" }),
    },
    {
      maxWaitMs: 10_000,
      intervalMs: 100,
      sleep: async () => {
        stopped = true;
      },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.attempts, 1);
});

test("stopBrowserShareForQuit closes viewer immediately and bounds gateway revocation wait", async () => {
  let closed = false;
  let revoked = false;
  const ok = await stopBrowserShareForQuit({
    closeViewerNow: () => { closed = true; },
    endAllSessions: async () => {
      revoked = true;
      return true;
    },
    timeoutMs: 500,
  });
  assert.equal(closed, true);
  assert.equal(revoked, true);
  assert.equal(ok, true);

  let closedSlow = false;
  const started = Date.now();
  // The timeout does not keep Node running, and here nothing else does.
  const awake = setInterval(() => {}, 1000);
  const timedOut = await stopBrowserShareForQuit({
    closeViewerNow: () => { closedSlow = true; },
    endAllSessions: () => new Promise(() => {}),
    timeoutMs: 120,
  }).finally(() => clearInterval(awake));
  assert.equal(closedSlow, true);
  assert.equal(timedOut, false);
  assert.ok(Date.now() - started < 1000, "should not wait past timeout");
});

test("registerSharingIpcHandlers returns controller that notifies browser share state changes", async () => {
  const handlers = new Map();
  let viewerEnabled = false;
  let revokeCalls = 0;
  const notifications = [];
  const rendererEvents = [];

  const controller = registerSharingIpcHandlers(
    {
      handleTrusted: (channel, handler) => handlers.set(channel, handler),
      getMainWindow: () => ({
        isDestroyed: () => false,
        webContents: { send: (channel, payload) => rendererEvents.push([channel, payload]) },
      }),
      answerQuitPrompt: () => {},
      syncSharingPowerSaveBlocker: () => {},
      choosePlaybackStart: async () => 0,
    },
    {
      isDomainSetUp: () => true,
      isViewerEnabled: () => viewerEnabled,
      setViewerEnabled: async (next) => { viewerEnabled = next; },
      onBrowserShareChanged: (enabled) => notifications.push(enabled),
      management: {
        getManagementState: async (enabled) => ({
          viewerEnabled: enabled,
          gateway: { reachable: true, passwordConfigured: true, sessionCount: 0, deviceCount: 0 },
          sessions: [],
          devices: [],
        }),
        setPassword: async () => ({ ok: true }),
        revokeSession: async () => ({ ok: true, revoked: true }),
        revokeDevice: async () => ({ ok: true, revoked: true }),
        revokeAll: async () => assert.fail("stopping browser access must keep remembered devices"),
        endAllSessions: async () => {
          revokeCalls += 1;
          return { ok: true };
        },
      },
    },
  );

  const onRes = await controller.setBrowserShareEnabled(true);
  assert.equal(onRes.ok, true);
  assert.equal(viewerEnabled, true);
  assert.deepEqual(notifications, [true]);
  assert.deepEqual(rendererEvents, [["lumex:web-share-viewer-changed", true]]);

  const offRes = await controller.setBrowserShareEnabled(false);
  assert.equal(offRes.ok, true);
  assert.equal(viewerEnabled, false);
  assert.equal(revokeCalls, 1);
  assert.deepEqual(notifications, [true, false]);
  assert.deepEqual(rendererEvents, [
    ["lumex:web-share-viewer-changed", true],
    ["lumex:web-share-viewer-changed", false],
  ]);

  const revoked = await controller.endAllBrowserSessions();
  assert.equal(revoked, true);
  assert.equal(revokeCalls, 2);
});
