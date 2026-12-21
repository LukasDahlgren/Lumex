const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const appRoot = path.resolve(__dirname, "..");
const webShareDir = path.join(appRoot, "src", "web-share");
const assetsDir = path.join(webShareDir, "assets");
// app.html (the home page) maps build-copied assets and has its own checks in web-share-app-ui.cjs.
const htmlFiles = ["player.html", "remote.html"];

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function listFilesByExt(dir, ext) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesByExt(full, ext));
    } else if (entry.name.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

describe("Web Sharing browser pages", () => {
  it("contains app.html, player.html, and remote.html", () => {
    for (const file of ["app.html", ...htmlFiles]) {
      const fullPath = path.join(webShareDir, file);
      assert.ok(fs.existsSync(fullPath), `Expected ${file} to exist at ${fullPath}`);
    }
  });

  it("enforces strict CSP hygiene: no inline scripts, styles, or event handlers", () => {
    for (const file of htmlFiles) {
      const html = readText(path.join(webShareDir, file));

      // Every <script> tag must have a src attribute and empty inner content.
      const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
      assert.ok(scriptMatches.length > 0, `${file} should include at least one external script`);
      for (const match of scriptMatches) {
        const attrs = match[1];
        const body = match[2].trim();
        assert.match(attrs, /\bsrc=["']\/assets\/[^"']+["']/i, `${file}: script must load from /assets/*`);
        assert.equal(body, "", `${file}: inline <script> body is forbidden`);
      }

      // No inline <style> blocks or style="..." attributes.
      assert.doesNotMatch(html, /<style\b/i, `${file}: inline <style> tags are forbidden`);
      assert.doesNotMatch(html, /\sstyle\s*=/i, `${file}: inline style attributes are forbidden`);

      // No inline event handlers (onclick, onload, etc.).
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${file}: inline event handler attributes are forbidden`);
    }
  });

  it("references only local assets that exist on disk", () => {
    for (const file of htmlFiles) {
      const html = readText(path.join(webShareDir, file));

      // Check stylesheet links and script sources.
      const assetRefs = [
        ...[...html.matchAll(/<link\b[^>]*\bhref=["']([^"']+)["']/gi)].map((m) => m[1]),
        ...[...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]),
        ...[...html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]),
      ];

      assert.ok(assetRefs.length > 0, `${file} should reference local assets`);
      for (const ref of assetRefs) {
        assert.ok(ref.startsWith("/assets/"), `${file}: asset reference "${ref}" must be under /assets/`);
        assert.doesNotMatch(ref, /^https?:|^\/\//i, `${file}: external asset "${ref}" is forbidden`);
        const rel = ref.slice("/assets/".length);
        const onDisk = path.join(assetsDir, rel);
        assert.ok(fs.existsSync(onDisk), `${file}: referenced asset missing on disk: ${onDisk}`);
      }

      // Ensure no external URLs in anchor/form/resource attributes.
      assert.doesNotMatch(html, /\b(?:src|href)=["'](?:https?:|\/\/)/i, `${file}: external URLs are forbidden`);
    }

    // Check CSS url(...) references resolve locally under /assets/.
    const cssFiles = listFilesByExt(assetsDir, ".css");
    assert.ok(cssFiles.length >= 3, "Expected shared tokens.css and per-page CSS files");
    for (const cssPath of cssFiles) {
      const css = readText(cssPath);
      const urlRefs = [...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)].map((m) => m[1]);
      for (const ref of urlRefs) {
        assert.ok(ref.startsWith("/assets/"), `${path.basename(cssPath)}: CSS url "${ref}" must be under /assets/`);
        const onDisk = path.join(assetsDir, ref.slice("/assets/".length));
        assert.ok(fs.existsSync(onDisk), `${path.basename(cssPath)}: missing CSS asset on disk: ${onDisk}`);
      }
      assert.doesNotMatch(css, /https?:\/\//i, `${path.basename(cssPath)}: external URLs in CSS are forbidden`);
    }
  });

  it("parses all JS modules cleanly and avoids unsafe DOM/eval APIs", () => {
    const jsFiles = listFilesByExt(assetsDir, ".js");
    assert.ok(jsFiles.length >= 4, "Expected api.js, hls-loader.js, player.js, remote.js");

    for (const jsPath of jsFiles) {
      // Syntax-check each module via `node --check`.
      execFileSync(process.execPath, ["--check", jsPath], { stdio: "pipe" });

      const code = readText(jsPath);
      assert.doesNotMatch(code, /\beval\s*\(/, `${path.basename(jsPath)}: eval() is forbidden`);
      assert.doesNotMatch(code, /\bnew\s+Function\s*\(/, `${path.basename(jsPath)}: new Function() is forbidden`);
      assert.doesNotMatch(code, /\.innerHTML\b/, `${path.basename(jsPath)}: innerHTML is forbidden (use textContent/DOM APIs)`);
      assert.doesNotMatch(code, /\.outerHTML\b/, `${path.basename(jsPath)}: outerHTML is forbidden`);
      assert.doesNotMatch(code, /\binsertAdjacentHTML\s*\(/, `${path.basename(jsPath)}: insertAdjacentHTML is forbidden`);
    }
  });

  it("matches web-share-protocol routes, CSRF header, and SSE events", () => {
    const apiCode = readText(path.join(assetsDir, "api.js"));
    const playerCode = readText(path.join(assetsDir, "player.js"));
    const remoteCode = readText(path.join(assetsDir, "remote.js"));

    assert.match(apiCode, /"x-lumex-csrf"/);
    for (const route of [
      "/api/session",
      "/api/pair",
      "/api/unpair",
      "/api/library",
      "/api/screens",
      "/api/command",
      "/api/state",
      "/api/events",
    ]) {
      assert.ok(apiCode.includes(`"${route}"`), `api.js should reference ${route}`);
    }
    for (const sseEvent of ["state", "command", "screens", "revoked"]) {
      assert.ok(apiCode.includes(`"${sseEvent}"`), `api.js should handle SSE event "${sseEvent}"`);
    }

    assert.ok(playerCode.includes('streamUrl("media"'), "player.js should load streams from /s/:token/media/:movieId");
    assert.ok(playerCode.includes("getStreamToken"), "player.js should fetch a per-stream token before attaching a source");
    assert.ok(apiCode.includes("/api/stream/"), "api.js should request stream tokens");
    assert.ok(playerCode.includes("sessionSeq"), "player.js should track monotonic sessionSeq");
    assert.ok(playerCode.includes("needsGesture"), "player.js should set needsGesture when autoplay is blocked");

    assert.ok(remoteCode.includes("onState"), "remote.js should render confirmed state from SSE state events");
    assert.ok(remoteCode.includes("jumpForm"), "remote.js should support Jump to exact time dialog");
  });

  it("vendors hls.js locally: pinned dependency, copied by copy-renderer, no CDN references", () => {
    const pkg = JSON.parse(readText(path.join(appRoot, "package.json")));
    assert.match(pkg.dependencies["hls.js"] || "", /^1\.\d+\.\d+$/, "hls.js must be an exact-pinned 1.x dependency");

    const copyScript = readText(path.join(appRoot, "scripts", "copy-renderer.mjs"));
    assert.match(copyScript, /hls\.min\.js/);
    assert.match(copyScript, /LICENSE/);
    assert.match(copyScript, /"vendor"/);

    const loader = readText(path.join(assetsDir, "hls-loader.js"));
    assert.ok(loader.includes("/assets/vendor/hls.min.js"), "hls-loader.js should load the vendored build");

    const cdnHost = /(?:cdn\.|cdnjs|jsdelivr|unpkg|googleapis|gstatic|cloudflare|bootstrapcdn)/i;
    for (const file of listFilesByExt(webShareDir, ".js").concat(listFilesByExt(webShareDir, ".html"), listFilesByExt(webShareDir, ".css"))) {
      assert.doesNotMatch(readText(file), cdnHost, `${path.basename(file)}: CDN references are forbidden`);
    }
    // Vendored bundle must stay out of src/ so the DOM-safety scan above only covers our own modules.
    assert.ok(!fs.existsSync(path.join(assetsDir, "vendor")), "hls.js is copied from node_modules at build time, not committed under src/");
  });

  it("player.js plays HLS and original delivery, with audio, subtitle and info support", () => {
    const player = readText(path.join(assetsDir, "player.js"));
    for (const needle of [
      'streamUrl("hls"',
      "master.m3u8",
      "?audio=",
      'streamUrl("subs"',
      "/s/${",
      "enableWorker: false",
      "getMovieInfo",
      "audioTrackId",
      "subtitleTrackId",
      'case "audio"',
      'case "subtitle"',
      'case "subtitleStyle"',
      "getCueAsHTML",
      "Not available in browser",
      "localStorage",
      "can't decode",
    ]) {
      const haystack = needle === "can't decode"
        ? player + readText(path.join(assetsDir, "hls-loader.js"))
        : needle === "Not available in browser" || needle === "localStorage" ? player : player;
      assert.ok(haystack.includes(needle), `player.js should contain ${needle}`);
    }
    assert.ok(player.includes('streamUrl("media"'), "original delivery must stay on /s/:token/media/:id");
    // Overlay (not native) rendering and the stage (not <video>) going fullscreen, or the home page's
    // frame when Play was pressed on this device (it is not the top document then).
    assert.match(player, /const fullscreenTarget = hostFrame \|\| stage;/);
    assert.match(player, /fullscreenTarget\.requestFullscreen\(\)/);
    // Embedded, leaving the player closes the frame instead of loading "/" inside it.
    assert.match(player, /if \(hostFrame\) notifyHost\("lumex-player-closed"\);/);
    // System cue rendering only where our overlay can't show: Apple's native fullscreen player.
    assert.match(player, /if \(state\.nativeFullscreen\)/);
    assert.match(player, /el\.track\.mode = state\.nativeFullscreen \? "showing" : "disabled";/);
    // Subtitle style bounds from the protocol.
    assert.match(player, /SUB_SIZE_MIN = 0\.5/);
    assert.match(player, /SUB_SIZE_MAX = 2/);
    assert.match(player, /SUB_BRIGHTNESS_MIN = 0\.2/);
    // localStorage access is wrapped in try/catch.
    assert.match(player, /try \{\s*stored = JSON\.parse\(localStorage/);
    assert.match(player, /try \{\s*localStorage\.setItem/);
    // Info panel keyboard toggle and HTML hooks.
    assert.match(player, /case "i":/);
    const html = readText(path.join(webShareDir, "player.html"));
    for (const id of [
      "infoPanel", "infoBtn", "subtitleOverlay", "audioMenu", "subtitleMenu",
      "subtitleTracksView", "subtitleSettingsView", "subSettingsBtn", "subSettingsBack",
      "subSize", "subSizeOut", "subHeight", "subHeightOut", "subBrightness", "subBrightnessOut",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `player.html should define #${id}`);
    }
    assert.match(html, /id="subHeight"[^>]*min="-8"/, "subHeight should allow lowering below 0");
    const appHtml = readText(path.join(webShareDir, "app.html"));
    assert.equal(appHtml.includes('id="subtitleSize"'), false, "size should be removed from Settings dialog");
    const css = readText(path.join(assetsDir, "player.css"));
    assert.match(css, /\.player-stage\.hud-visible:not\(\.sub-settings-open\)\s+\.subtitle-overlay/, "subtitles should not be pushed up while subtitle settings are open");
  });

  it("player offers an HLS quality menu and a buffered timeline bar", () => {
    const player = readText(path.join(assetsDir, "player.js"));
    const html = readText(path.join(webShareDir, "player.html"));
    const css = readText(path.join(assetsDir, "player.css"));
    for (const id of ["qualityWrap", "qualityBtn", "qualityMenu", "qualityList", "qualityCustomPanel", "qualityBitrate", "qualityBitrateOut", "qualityBitrateApply"]) {
      assert.ok(html.includes(`id="${id}"`), `player.html should define #${id}`);
    }
    for (const value of ['"auto"', '"original"', '"1080p"', '"720p"']) {
      assert.ok(player.includes(`value: ${value}`), `quality option ${value}`);
    }
    assert.ok(player.includes("Host setting") && player.includes("15 Mbps") && player.includes("8 Mbps"));
    // Reloads the master with ?quality= next to ?audio=, keeping position, and remembers the choice.
    const choice = readText(path.join(assetsDir, "hls-choice.js"));
    assert.match(player, /function hlsUrl[\s\S]*?hlsMasterQuery\(/);
    assert.match(choice, /params\.push\(`audio=/);
    assert.match(choice, /params\.push\(`quality=/);
    assert.match(player, /async function switchQuality[\s\S]*?try \{\s*localStorage\.setItem\(QUALITY_KEY/);
    assert.match(player, /async function reloadHls[\s\S]*?reportedPosition\(\)[\s\S]*?resumePlaying/);
    assert.match(player, /\["audio", "quality", "subtitle"\]/);
    // Buffered bar: video.buffered -> --buffered custom property via CSSOM (no inline style attributes).
    assert.match(player, /video\.buffered/);
    assert.match(player, /seekRange\.style\.setProperty\("--buffered"/);
    assert.match(player, /\["progress", "seeking", "emptied"\]/);
    assert.doesNotMatch(player, /setAttribute\(\s*"style"/);
    assert.match(css, /\.timeline-range \{\s*--buffered: 0%;[\s\S]*?var\(--buffered\)/);
  });

  it("builds menus, info rows, and library/remote extras with DOM text APIs only", () => {
    const player = readText(path.join(assetsDir, "player.js"));
    const info = readText(path.join(assetsDir, "playback-info.js"));
    const remote = readText(path.join(assetsDir, "remote.js"));
    const api = readText(path.join(assetsDir, "api.js"));

    assert.match(player, /function appendOption[\s\S]*?textContent = label/);
    assert.match(player, /labelEl\.textContent = label[\s\S]*?valueEl\.textContent = value/);
    assert.ok(info.includes('"Display output", "Unknown"'), "display output must stay Unknown");

    assert.ok(api.includes("/api/movie/"), "api.js should expose getMovieInfo");
    assert.ok(remote.includes('type: "audio"') && remote.includes('type: "subtitle"'), "remote should send audio and subtitle commands");
    assert.ok(remote.includes("confirmed.audioTrackId") && remote.includes("confirmed.subtitleTrackId"), "remote reflects confirmed track ids");

    // The playback-info helper is pure; exercise it.
    const probe = `
      import(${JSON.stringify(require("node:url").pathToFileURL(path.join(assetsDir, "playback-info.js")).href)}).then((m) => {
        const rows = m.buildPlaybackInfoRows({
          playback: { mode: "compatible", reason: "MKV repackaged", container: "MKV", videoCodec: "HEVC Main 10", width: 3840, height: 2160, hdr: "HDR10", bitrateKbps: 24500 },
          delivery: "hls",
          audioTrack: { id: "a1", label: "English", codec: "TrueHD", channels: 8, delivered: "aac" },
        });
        console.log(JSON.stringify(rows));
      });`;
    const out = JSON.parse(execFileSync(process.execPath, ["-e", probe], { encoding: "utf8" }));
    const map = Object.fromEntries(out);
    assert.equal(map["Mode"], "Compatible");
    assert.equal(map["Resolution"], "3840 × 2160");
    assert.equal(map["HDR"], "HDR10");
    assert.equal(map["Source bitrate"], "24.5 Mbps");
    assert.equal(map["Display output"], "Unknown");
    assert.match(map["Audio"], /TrueHD · 7\.1 → AAC/);
  });

  it("chooses H.264 when the browser can't decode the source or show its HDR", () => {
    const player = readText(path.join(assetsDir, "player.js"));
    const choice = readText(path.join(assetsDir, "hls-choice.js"));
    assert.ok(choice.includes('params.push("video=h264")'), "player requests ?video=h264 (hls-choice.js hlsMasterQuery)");
    assert.match(player, /fallBackToH264\(\)\)+ return;/, "decode errors retry with H.264 before failing");

    const probe = `
      import(${JSON.stringify(require("node:url").pathToFileURL(path.join(assetsDir, "video-format.js")).href)}).then(async (m) => {
        const hevcHdr = { codec: "hevc", width: 3840, height: 2160, frameRate: 23.976, is10Bit: true, range: "PQ" };
        const hevcSdr = { codec: "hevc", width: 1920, height: 1080, is10Bit: false, range: "SDR" };
        const h264 = { codec: "h264", width: 1920, height: 1080, range: "SDR" };
        const mse = (supported) => ({ isTypeSupported: (t) => supported.some((c) => t.includes(c)) });
        const mc = (supported) => ({ decodingInfo: async (cfg) => ({ supported: supported.some((c) => cfg.video.contentType.includes(c)) }) });
        const hdrScreen = (hdr) => (q) => ({ matches: q === "(dynamic-range: high)" && hdr });
        const firefox = { MediaSource: mse(["avc1"]), mediaCapabilities: mc(["avc1"]), matchMedia: hdrScreen(false) };
        const chromeHevcHdr = { MediaSource: mse(["avc1", "hvc1"]), mediaCapabilities: mc(["avc1", "hvc1"]), matchMedia: hdrScreen(true) };
        const chromeHevcSdr = { ...chromeHevcHdr, matchMedia: hdrScreen(false) };
        const mseOnlySaysNo = { MediaSource: mse(["avc1"]), matchMedia: hdrScreen(true) };
        const mcSaysNo = { MediaSource: mse(["avc1", "hvc1"]), mediaCapabilities: mc(["avc1"]), matchMedia: hdrScreen(true) };
        const throwing = { MediaSource: { isTypeSupported: () => { throw new Error("x"); } }, mediaCapabilities: { decodingInfo: async () => { throw new Error("x"); } } };
        const safari = { nativeHls: true, canPlayType: (t) => (t.includes("hvc1") ? "maybe" : "probably"), matchMedia: hdrScreen(true) };
        const oldSafari = { nativeHls: true, canPlayType: (t) => (t.includes("hvc1") ? "" : "probably"), matchMedia: hdrScreen(false) };
        const out = {
          firefoxHdr: await m.chooseVideoFormat(hevcHdr, "auto", firefox),
          firefoxH264: await m.chooseVideoFormat(h264, "auto", firefox),
          hdrScreen: await m.chooseVideoFormat(hevcHdr, "auto", chromeHevcHdr),
          sdrScreen: await m.chooseVideoFormat(hevcHdr, "auto", chromeHevcSdr),
          sdrScreen1080: await m.chooseVideoFormat(hevcHdr, "1080p", chromeHevcSdr),
          sdrScreen720: await m.chooseVideoFormat(hevcHdr, "720p", chromeHevcSdr),
          hdrScreen1080: await m.chooseVideoFormat(hevcHdr, "1080p", chromeHevcHdr),
          sdrScreenCustom: await m.chooseVideoFormat(hevcHdr, "40mbps", chromeHevcSdr),
          sdrScreenOriginal: await m.chooseVideoFormat(hevcHdr, "original", chromeHevcSdr),
          sdrSource: await m.chooseVideoFormat(hevcSdr, "auto", chromeHevcSdr),
          mseOnly: await m.chooseVideoFormat(hevcSdr, "auto", mseOnlySaysNo),
          mcNo: await m.chooseVideoFormat(hevcSdr, "auto", mcSaysNo),
          unknownApis: await m.chooseVideoFormat(hevcSdr, "auto", throwing),
          safari: await m.chooseVideoFormat(hevcHdr, "auto", safari),
          oldSafari: await m.chooseVideoFormat(hevcSdr, "auto", oldSafari),
          noSource: await m.chooseVideoFormat(undefined, "auto", firefox),
          codecs: [m.probeCodecString(hevcHdr), m.probeCodecString(hevcSdr), m.probeCodecString(h264), m.probeCodecString({ codec: "h264", is10Bit: true }), m.probeCodecString({ codec: "mpeg2video" })],
          labels: [m.h264DeliveryLabel(hevcHdr), m.h264DeliveryLabel(hevcSdr), m.h264ReasonText("codec", hevcSdr), m.h264ReasonText("hdr", hevcHdr)],
        };
        console.log(JSON.stringify(out));
      });`;
    const out = JSON.parse(execFileSync(process.execPath, ["-e", probe], { encoding: "utf8" }));
    const h264 = { format: "h264", reason: "codec" };
    const auto = { format: "auto", reason: null };
    assert.deepEqual(out.firefoxHdr, h264, "Firefox has no HEVC");
    assert.deepEqual(out.firefoxH264, auto, "8-bit H.264 sources are already playable");
    assert.deepEqual(out.hdrScreen, auto, "HEVC HDR on an HDR screen stays the copy");
    assert.deepEqual(out.sdrScreen, auto, "Auto keeps 4K HDR on an SDR screen instead of the 1080p H.264 stream");
    assert.deepEqual(out.sdrScreenCustom, auto, "a custom bitrate keeps the source resolution");
    const toneMapped = { format: "h264", reason: "hdr" };
    assert.deepEqual(out.sdrScreen1080, toneMapped, "1080p HDR on an SDR screen is tone-mapped");
    assert.deepEqual(out.sdrScreen720, toneMapped);
    assert.deepEqual(out.hdrScreen1080, auto);
    assert.deepEqual(out.sdrScreenOriginal, auto, "Original quality keeps the HDR copy");
    assert.deepEqual(out.sdrSource, auto);
    assert.deepEqual(out.mseOnly, h264, "MSE rejection alone is enough");
    assert.deepEqual(out.mcNo, h264, "MediaCapabilities rejection is enough");
    assert.deepEqual(out.unknownApis, auto, "unknown answers keep the copy (runtime fallback still applies)");
    assert.deepEqual(out.safari, auto);
    assert.deepEqual(out.oldSafari, h264);
    assert.deepEqual(out.noSource, auto);
    assert.deepEqual(out.codecs, ["hvc1.2.4.L153.B0", "hvc1.1.6.L123.B0", "avc1.640029", "avc1.6E0029", null]);
    assert.deepEqual(out.labels.slice(0, 2), ["H.264 (HDR → SDR)", "H.264"]);
    assert.match(out.labels[2], /cannot play HEVC/);
    assert.match(out.labels[3], /does not show HDR/);
  });

  it("asks for lossless FLAC only for lossless tracks, uncapped quality and browsers that decode it", () => {
    const player = readText(path.join(assetsDir, "player.js"));
    const choice = readText(path.join(assetsDir, "hls-choice.js"));
    assert.ok(choice.includes('params.push("sound=flac")'), "player requests ?sound=flac (hls-choice.js hlsMasterQuery)");
    assert.match(player, /fallBackFromFlac\(\) \|\| fallBackToH264\(\)\)\) return;/, "decode errors drop FLAC before H.264");

    const probe = `
      import(${JSON.stringify(require("node:url").pathToFileURL(path.join(assetsDir, "audio-format.js")).href)}).then(async (m) => {
        const truehd = { id: "a0", codec: "TrueHD Atmos", channels: 8, delivered: "aac", lossless: true };
        const eac3 = { id: "a1", codec: "E-AC-3", channels: 6, delivered: "copy" };
        const mse = (supported) => ({ isTypeSupported: (t) => supported.some((c) => t.includes(c)) });
        const mc = (max) => ({ decodingInfo: async (cfg) => ({ supported: Number(cfg.audio.channels) <= max }) });
        const chrome = { MediaSource: mse(['"flac"', '"fLaC"']), mediaCapabilities: mc(8) };
        const oldEngine = { MediaSource: mse(['"flac"']) };
        const stereoOnly = { MediaSource: mse(['"fLaC"']), mediaCapabilities: mc(2) };
        const noFlac = { MediaSource: mse(["mp4a"]), mediaCapabilities: mc(8) };
        const throwing = { MediaSource: { isTypeSupported: () => { throw new Error("x"); } } };
        const safari = { nativeHls: true, canPlayType: (t) => (t.includes("flac") || t.includes("fLaC") ? "maybe" : "") };
        const oldSafari = { nativeHls: true, canPlayType: () => "" };
        const uncapped = { capped: false };
        const out = {
          chromeAuto: await m.chooseAudioFormat(truehd, "auto", uncapped, chrome),
          chromeOriginal: await m.chooseAudioFormat(truehd, "original", { capped: true }, chrome),
          cappedAuto: await m.chooseAudioFormat(truehd, "auto", { capped: true }, chrome),
          q1080: await m.chooseAudioFormat(truehd, "1080p", uncapped, chrome),
          q720: await m.chooseAudioFormat(truehd, "720p", uncapped, chrome),
          lossy: await m.chooseAudioFormat(eac3, "original", uncapped, chrome),
          noTrack: await m.chooseAudioFormat(undefined, "original", uncapped, chrome),
          oldEngine: await m.chooseAudioFormat(truehd, "original", uncapped, oldEngine),
          stereoOnly: await m.chooseAudioFormat(truehd, "original", uncapped, stereoOnly),
          noFlac: await m.chooseAudioFormat(truehd, "original", uncapped, noFlac),
          throwing: await m.chooseAudioFormat(truehd, "original", uncapped, throwing),
          noApis: await m.chooseAudioFormat(truehd, "original", uncapped, {}),
          safari: await m.chooseAudioFormat(truehd, "original", uncapped, safari),
          oldSafari: await m.chooseAudioFormat(truehd, "original", uncapped, oldSafari),
        };
        console.log(JSON.stringify(out));
      });`;
    const out = JSON.parse(execFileSync(process.execPath, ["-e", probe], { encoding: "utf8" }));
    assert.equal(out.chromeAuto, "flac", "Auto without a host cap gets FLAC");
    assert.equal(out.chromeOriginal, "flac", "Original gets FLAC even when the host caps Auto");
    assert.equal(out.cappedAuto, "auto", "a host cap keeps AAC on Auto");
    assert.equal(out.q1080, "auto");
    assert.equal(out.q720, "auto");
    assert.equal(out.lossy, "auto", "lossy tracks are never sent as FLAC");
    assert.equal(out.noTrack, "auto");
    assert.equal(out.oldEngine, "flac", "the legacy 'flac' name counts");
    assert.equal(out.stereoOnly, "auto", "MediaCapabilities can veto 7.1");
    assert.equal(out.noFlac, "auto");
    assert.equal(out.throwing, "auto", "unknown answers keep AAC");
    assert.equal(out.noApis, "auto");
    assert.equal(out.safari, "flac");
    assert.equal(out.oldSafari, "auto");
  });

  it("copies src/web-share to dist/web-share in scripts/copy-renderer.mjs", () => {
    const copyScriptPath = path.join(appRoot, "scripts", "copy-renderer.mjs");
    execFileSync(process.execPath, ["--check", copyScriptPath], { stdio: "pipe" });
    const copyScript = readText(copyScriptPath);
    assert.match(copyScript, /src",\s*"web-share"/);
    assert.match(copyScript, /dist",\s*"web-share"/);
  });
});

it("sandboxed preload requires only electron and mirrors WEB_SHARE_IPC", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "../src/preload/index.ts"), "utf8");
  const valueImports = [...src.matchAll(/^import\s+(?!type\b)[^;]*from\s+"([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(valueImports.filter((m) => m !== "electron"), [], "sandboxed preload cannot require local modules");
  const proto = fs.readFileSync(path.join(__dirname, "../src/shared/web-share-protocol.ts"), "utf8");
  for (const channel of proto.matchAll(/"(lumex:[\w-]+)"/g)) assert.ok(src.includes(`"${channel[1]}"`), `preload missing ${channel[1]}`);
});

it("starts from the matching frame movie and looks up other movies on demand", async () => {
  const vm = require("node:vm");
  const source = readText(path.join(assetsDir, "player.js"));
  const ensure = source.slice(source.indexOf("async function ensureMovieKnown"), source.indexOf("function teardownHls"));
  const begin = source.slice(source.indexOf("async function beginPlayback"), source.lastIndexOf("init();"));
  const selected = { id: "selected", title: "Selected", delivery: "hls" };
  const remote = { id: "remote", title: "Remote" };

  for (const hostFrame of [{ lumexInitialMovie: selected }, { lumexInitialMovie: remote }, {}, null]) {
    const calls = [];
    const state = { moviesById: new Map() };
    const vmContext = vm.createContext({
      state, hostFrame,
      primeStart: (id) => calls.push(["prime", id]),
      getLibrary: async () => {
        calls.push(["library"]);
        return { movies: [selected, remote] };
      },
      connectEvents: () => calls.push(["events"]),
      updateVolumeUi() {},
      startMovie: async (id, seconds) => {
        await vmContext.ensureMovieKnown(id);
        calls.push(["play", state.moviesById.get(id), seconds]);
      },
    });
    vm.runInContext(ensure + begin, vmContext);
    const session = { paired: true, role: "player" };
    await vmContext.beginPlayback(session, selected.id, 12);
    assert.equal(state.session, session);
    const matching = hostFrame?.lumexInitialMovie === selected;
    assert.deepEqual(calls, [
      ["prime", selected.id],
      ...(matching ? [] : [["library"]]),
      ["events"],
      ["play", selected, 12],
    ]);
    calls.length = 0;
    await vmContext.startMovie(remote.id, 0);
    assert.deepEqual(calls, [...(matching ? [["library"]] : []), ["play", remote, 0]]);
  }
});

it("browser file and Dolby probes require explicit support and preserve HLS constraints", async () => {
  const { canPlayOriginalFile, canCopyDolby } = await import(require("node:url").pathToFileURL(path.join(assetsDir, "audio-format.js")).href);
  const audio = { id: "a0", codec: "AC-3", delivered: "copy" };
  const info = { delivery: "hls", playback: { mode: "compatible", container: "MKV" },
    sourceVideo: { codec: "h264" }, audioTracks: [audio] };
  const env = { canPlayType: () => "probably", MediaSource: { isTypeSupported: t => t.includes('"ac-3"') } };
  const direct = (changes = {}, quality = "auto", video = "auto", probe = env) =>
    canPlayOriginalFile({ ...info, ...changes }, quality, video, "a0", probe);
  assert.equal(direct(), true);
  assert.equal(direct({}, "original"), true);
  assert.equal(direct({}, "720p"), false);
  assert.equal(direct({}, "auto", "h264"), false);
  assert.equal(direct({}, "auto", "auto", { canPlayType: () => "maybe" }), false);
  assert.equal(direct({ playback: { ...info.playback, capped: { maxBitrateMbps: 5 } } }), false);
  assert.equal(direct({ audioTracks: [audio, { ...audio, id: "a1" }] }), false);
  assert.equal(direct({ audioTracks: [{ ...audio, codec: "TrueHD" }] }), false);
  assert.equal(direct({ sourceVideo: { codec: "hevc", range: "PQ" } }), false);
  assert.equal(canCopyDolby(audio, env), true);
  assert.equal(canCopyDolby({ ...audio, codec: "E-AC-3 Atmos" }, env), false);
  assert.equal(canCopyDolby({ ...audio, delivered: "aac" }, env), false);
  assert.equal(canCopyDolby(audio, {}), false);
});
