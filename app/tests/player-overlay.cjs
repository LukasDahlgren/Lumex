const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appRoot = path.resolve(__dirname, "..");
const dist = process.env.LUMEX_TEST_DIST || path.join(appRoot, "dist");

test("validateHelperMessage parses extended status, tracks, window-state, and toggle-stats", () => {
  const { validateHelperMessage } = require(path.join(dist, "main/native-mac-player.js"));

  const statusLine = JSON.stringify({
    jsonrpc: "2.0",
    method: "status",
    params: {
      pid: 1234,
      positionSec: 42.5,
      durationSec: 1200,
      paused: false,
      volume: 65,
      mute: true,
      seekable: true,
      fullscreen: true,
      mediaTitle: "Blade Runner 2049",
      subScale: 1.25,
      subBrightness: 140,
      brightness: 4,
      contrast: -3,
      gamma: 12.5,
      saturation: 101,
      buffering: true,
      bufferPercent: 80,
      audioTrack: "1",
      subtitleTrack: "2",
      tracks: [
        { id: 1, type: "audio", title: "English Atmos", lang: "eng", codec: "truehd", channels: "7.1", selected: true },
        { id: 2, type: "sub", title: "Swedish", lang: "swe", selected: true, forced: false },
        { id: 3, type: "video", title: "Ignored" },
      ],
    },
  });

  const parsedStatus = validateHelperMessage(statusLine);
  assert.equal(parsedStatus.kind, "status");
  assert.equal(parsedStatus.status.mute, true);
  assert.equal(parsedStatus.status.mediaTitle, "Blade Runner 2049");
  assert.equal(parsedStatus.status.subScale, 1.25);
  assert.equal(parsedStatus.status.subBrightness, 140);
  assert.equal(parsedStatus.status.brightness, 4);
  assert.equal(parsedStatus.status.contrast, -3);
  assert.equal(parsedStatus.status.gamma, undefined, 'fractional picture values are rejected');
  assert.equal(parsedStatus.status.saturation, undefined, 'out-of-range picture values are rejected');
  assert.equal(parsedStatus.status.buffering, true);
  assert.equal(parsedStatus.status.bufferPercent, 80);
  assert.equal(parsedStatus.status.tracks.length, 2);
  assert.equal(parsedStatus.status.tracks[0].codec, "truehd");
  assert.equal(parsedStatus.status.tracks[1].lang, "swe");

  const winLine = JSON.stringify({
    jsonrpc: "2.0",
    method: "window-state",
    params: {
      visible: true,
      miniaturized: false,
      focused: true,
      fullscreen: true,
      borderlessFullscreen: true,
      transitioning: false,
      boundsX: 0,
      boundsY: 0,
      boundsWidth: 3840,
      boundsHeight: 2160,
    },
  });
  const parsedWin = validateHelperMessage(winLine);
  assert.equal(parsedWin.kind, "window-state");
  assert.equal(parsedWin.state.borderlessFullscreen, true);
  assert.equal(parsedWin.state.boundsWidth, 3840);

  const toggleStats = validateHelperMessage(JSON.stringify({
    jsonrpc: "2.0",
    method: "event",
    params: { type: "toggle-stats" },
  }));
  assert.deepEqual(toggleStats, { kind: "event", type: "toggle-stats" });

  // Prototype pollution and malformed window-state must be rejected
  assert.equal(validateHelperMessage('{"jsonrpc":"2.0","method":"window-state","params":{"__proto__":{},"boundsX":0,"boundsY":0,"boundsWidth":100,"boundsHeight":100}}'), null);
  assert.equal(validateHelperMessage(JSON.stringify({ jsonrpc: "2.0", method: "window-state", params: { visible: true } })), null);
});

test("overlay renderer uses strict CSP, XSS-safe DOM APIs, and Lua honors lumex_overlay=1", () => {
  const html = fs.readFileSync(path.join(appRoot, "src/renderer/player-overlay.html"), "utf8");
  const css = fs.readFileSync(path.join(appRoot, "src/renderer/player-overlay.css"), "utf8");
  const js = fs.readFileSync(path.join(appRoot, "src/renderer/player-overlay.js"), "utf8");
  const lua = fs.readFileSync(path.join(appRoot, "src/mpv/lumex-controls.lua"), "utf8");

  assert.match(html, /Content-Security-Policy.*default-src 'self'/);
  assert.ok(!js.includes("innerHTML"), "player-overlay.js must not use innerHTML");
  assert.ok(!js.includes("outerHTML"), "player-overlay.js must not use outerHTML");
  assert.ok(!js.includes("insertAdjacentHTML"), "player-overlay.js must not use insertAdjacentHTML");
  assert.ok(js.includes("document.createElement"), "player-overlay.js must use safe DOM creation");
  assert.ok(css.includes("prefers-reduced-motion: reduce"), "player-overlay.css must honor reduced motion");
  assert.ok(lua.includes('if mp.get_opt("lumex_overlay") == "1" then'), "lumex-controls.lua must short-circuit ASS OSD when GPU overlay is active");
  assert.ok(lua.includes('mp.register_script_message("lumex-sub-brightness"'), "lumex-controls.lua must handle HDR subtitle brightness messages");
  assert.ok(lua.includes('mp.register_script_message("lumex-sub-scale"'), "lumex-controls.lua must handle subtitle scale messages");
});

 test("macOS cannot enable the retired Electron overlay", () => {
  const { spawnSync } = require("node:child_process");
  for (const [platform, expected] of [["darwin", false], ["win32", true], ["linux", true]]) {
    const result = spawnSync(process.execPath, ["-e", `
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
      process.versions.electron = "45";
      const { usesGpuPlayerOverlay } = require(${JSON.stringify(path.join(dist, "main/player-overlay.js"))});
      require("node:assert/strict").equal(usesGpuPlayerOverlay(), ${expected});
    `], { env: { ...process.env, LUMEX_ELECTRON_OVERLAY: "1", LUMEX_LEGACY_OSD: "0" }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
});
