// Seek benchmark for the website, run inside the browser that plays the movie (any computer).
//
//   1. Open the website, start a Drive movie of 80 minutes or more, and leave fullscreen.
//   2. Open the browser's console, paste this whole file and press Enter.
//   3. Keep the tab visible for about 5 minutes. The results print at the end.
//
// It presses the player's own buttons and timeline, with the same seeks as scripts/bench-seek.mjs:
//   picture  last press to the first frame at the new position
//   playing  last press to the picture moving for good: the last pause within the 4 s after that is over
//   host     how long the first video segment took to start arriving (host, Drive and network)
//   download how long that segment then took to arrive
// It prints no title, sends nothing anywhere, and ends where the movie was, so the resume point stays right.
(async () => {
  const w = document.getElementById("playerFrame")?.contentWindow ?? window;
  const $ = (id) => w.document.getElementById(id);
  const video = $("videoEl");
  if (!video || !$("seekRange")) return console.error("Start a movie on the website first, then paste this again.");
  if (!(video.duration >= 4800)) return console.error("Pick a movie of at least 80 minutes.");
  if (w.lumexBenchRunning) return console.error("The benchmark is already running.");
  w.lumexBenchRunning = true;

  const now = () => w.performance.now();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : NaN; };
  const sec = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(2)} s` : "-").padStart(7);
  const PAUSE_MS = 400;
  const WATCH_MS = 4000;
  const LIMIT_MS = 40_000;

  // Every frame shown, and every seek the player really makes.
  let frames = [];
  let seeks = [];
  let done = false;
  const inBuffer = (t) => Array.from(video.buffered, (_, i) => i).some((i) => t >= video.buffered.start(i) - 0.1 && t < video.buffered.end(i) - 0.1);
  const onSeeking = () => seeks.push({ at: now(), to: video.currentTime, buffered: inBuffer(video.currentTime) });
  video.addEventListener("seeking", onSeeking);
  if (video.requestVideoFrameCallback) {
    const onFrame = (_, frame) => { frames.push({ at: now(), time: frame.mediaTime }); if (!done) video.requestVideoFrameCallback(onFrame); };
    video.requestVideoFrameCallback(onFrame);
  } else {
    let last = -1;
    const poll = () => {
      if (!video.seeking && video.readyState >= 2 && video.currentTime !== last) frames.push({ at: now(), time: last = video.currentTime });
      if (!done) w.requestAnimationFrame(poll);
    };
    poll();
  }

  const skip = (delta) => () => $(delta < 0 ? "backBtn" : "forwardBtn").click();
  const click = (position) => () => {
    const range = $("seekRange");
    range.value = String(Math.round(position));
    range.dispatchEvent(new w.Event("input", { bubbles: true }));
    range.dispatchEvent(new w.Event("change", { bubbles: true }));
  };
  const visible = () => { if (document.hidden) throw new Error("The tab was hidden, so frames were not drawn. Keep it visible and try again."); };

  async function measure(label, presses, gapMs = 180) {
    visible();
    frames = [];
    seeks = [];
    let pressed;
    for (const [i, press] of presses.entries()) {
      if (i) await sleep(gapMs);
      pressed = now();
      press();
    }
    const deadline = pressed + LIMIT_MS;
    // The first frame at the position of the last real seek. Frames of the old position do not count.
    let picture;
    let seek;
    // The player waits 0.25 s after a skip for more presses, so its last seek comes after that.
    await sleep(300);
    while (!picture) {
      if (now() > deadline) { console.log(`  ${label.padEnd(30)} no picture within ${LIMIT_MS / 1000} s`); return { label, failed: true }; }
      await sleep(20);
      seek = seeks.filter((s) => s.at >= pressed).at(-1);
      // A keyframe seek may show a frame a few seconds from the target.
      picture = seek && !video.seeking ? frames.find((f) => f.at >= seek.at && Math.abs(f.time - seek.to) < 8 && Math.abs(f.time - video.currentTime) < 8) : undefined;
    }
    let playing;
    for (;;) {
      await sleep(100);
      const shown = frames.filter((f) => f.at >= picture.at);
      const moving = shown.length > 1 && now() - shown.at(-1).at < PAUSE_MS;
      if (now() > deadline) break;
      if (now() - picture.at < WATCH_MS || !moving) continue;
      playing = picture.at;
      for (let i = 1; i < shown.length; i += 1) {
        if (shown[i].at - shown[i - 1].at > PAUSE_MS && shown[i - 1].at < picture.at + WATCH_MS) playing = shown[i].at;
      }
      break;
    }
    visible();
    const segment = seek.buffered ? undefined : (w.lumexStreamStats?.records ?? []).find((r) => r.ev === "frag" && r.at >= seek.at && r.start + r.dur > seek.to - 8);
    const row = {
      label, picture: picture.at - pressed, playing: playing ? playing - pressed : NaN, buffered: seek.buffered,
      host: segment?.ttfbMs, download: segment?.xferMs, mib: segment?.mib, at: new Date().toISOString(),
    };
    console.log(`  ${label.padEnd(30)} picture ${sec(row.picture)}   playing ${sec(row.playing)}   ${row.buffered ? "from the buffer" : `host ${sec(row.host)}   download ${sec(row.download)}${row.mib ? ` (${Math.round(row.mib)} MB)` : ""}`}`);
    return row;
  }

  const original = video.currentTime;
  const rows = [];
  const started = new Date().toISOString();
  try {
    visible();
    if (video.paused) await video.play();
    const trips = [];
    for (let i = 0; i < 7; i += 1) {
      const t0 = now();
      await (await w.fetch("/assets/tokens.css", { cache: "no-store" })).arrayBuffer();
      trips.push(now() - t0);
    }
    for (const [round, share] of [0.3, 0.55].entries()) {
      console.log(`Round ${round + 1} of 2`);
      const add = async (...step) => { rows.push(await measure(...step)); };
      await add("first jump", [click(video.duration * share)]);
      await sleep(12_000);
      await add("forward 10 s", [skip(10)]);
      await sleep(4000);
      await add("back 10 s", [skip(-10)]);
      await sleep(8000);
      await add("back 10 s x3, quickly", Array(3).fill(skip(-10)));
      await sleep(8000);
      await add("forward 10 s x6, quickly", Array(6).fill(skip(10)));
      await sleep(8000);
      const before = video.currentTime;
      await add("timeline click, 20 min ahead", [click(before + 1200)]);
      await sleep(4000);
      await add("click back to where I was", [click(before)]);
      await sleep(4000);
      await add("timeline click, 10 min back", [click(before - 600)]);
      await sleep(4000);
      await add("click 3 spots, quickly", [click(before + 1800), click(before + 2100), click(before + 2000)], 500);
      await sleep(4000);
    }
    const rate = median((w.lumexStreamStats?.records ?? []).filter((r) => r.ev === "frag" && r.mediaMbps > 0).map((r) => r.mediaMbps));
    const lines = [...new Set(rows.map((r) => r.label))].map((label) => {
      const group = rows.filter((r) => r.label === label && !r.failed);
      const waited = group.filter((r) => !r.buffered);
      const mid = (key, from = group) => sec(median(from.map((r) => r[key]).filter(Number.isFinite)));
      return `${label.padEnd(30)} ${mid("picture")}  ${mid("playing")}  ${mid("host", waited)}  ${mid("download", waited)}   ${group.length - waited.length}/${group.length}`;
    });
    console.log([
      "", "===== copy from here =====", `Lumex website seek benchmark, ${started} to ${new Date().toISOString()}`,
      `${w.navigator.userAgent}`,
      `movie about ${Number.isFinite(rate) ? Math.round(rate) : "?"} Mbps, small request ${Math.round(median(trips))} ms, frames ${video.requestVideoFrameCallback ? "exact" : "estimated"}`,
      `${"medians of 2 rounds".padEnd(30)} picture  playing     host  download  from buffer`, ...lines, "===== to here =====",
    ].join("\n"));
  } catch (error) {
    console.error(`Benchmark stopped: ${error.message}`);
  } finally {
    click(original)();
    done = true;
    video.removeEventListener("seeking", onSeeking);
    w.lumexBenchRunning = false;
  }
})();
