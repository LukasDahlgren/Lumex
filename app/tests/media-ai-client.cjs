const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const { MediaAiClient, createMediaAiClient, getMediaAiAddress, normalizeMediaAiUrl, setMediaAiUrl } = require(path.join(dist, "main/media-ai-client.js"));
const { updateLabsSettings } = require(path.join(dist, "main/labs.js"));
updateLabsSettings({ localAi: true });

/** A service whose answers the test controls. */
async function service(t, answer) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    requests.push({ method: req.method, url: req.url, body });
    const result = await answer(req.url, body, res);
    if (result !== undefined) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}
const detected = (lang, extra) => ({ lang, prob: 0.97, confident: true, topCandidates: [{ lang, prob: 0.97 }, { lang: "da", prob: 0.02 }], ...extra });

test("only addresses on this computer, the home network or Tailscale are accepted", () => {
  for (const url of ["http://127.0.0.1:8788", "http://localhost:8788", "http://[::1]:8788", "http://192.168.1.20:8788", "http://10.0.0.4",
    "http://172.31.0.2", "https://100.101.2.3:8788", "https://pc-lukas.tail1234.ts.net"]) assert.equal(normalizeMediaAiUrl(`${url}/`), url);
  for (const url of ["", "127.0.0.1:8788", "ftp://127.0.0.1", "file:///c:/x", "http://example.com", "http://8.8.8.8", "http://172.32.0.1", "http://100.128.0.1",
    "http://169.254.169.254", "http://0.0.0.0", "http://[::ffff:8.8.8.8]", "http://[2001:4860:4860::8888]", "http://localhost.example.com", "http://ts.net",
    "http://127.0.0.1.example.com", "http://evil.ts.net.example.com", "http://user:pw@127.0.0.1", "http://127.0.0.1/path", "http://127.0.0.1?x=1", undefined, {}]) {
    assert.throws(() => normalizeMediaAiUrl(url), String(url));
  }
});

test("a saved address is checked, an empty one is the default, and the environment wins", (t) => {
  const before = process.env.LUMEX_MEDIA_AI_URL;
  t.after(() => { if (before === undefined) delete process.env.LUMEX_MEDIA_AI_URL; else process.env.LUMEX_MEDIA_AI_URL = before; });
  delete process.env.LUMEX_MEDIA_AI_URL;
  assert.deepEqual(getMediaAiAddress(), { url: "http://127.0.0.1:8788", source: "default" });
  setMediaAiUrl("http://192.168.1.5:9000/");
  assert.deepEqual(getMediaAiAddress(), { url: "http://192.168.1.5:9000", source: "setting" });
  assert.throws(() => setMediaAiUrl("https://example.com"), /home network/);
  assert.equal(getMediaAiAddress().url, "http://192.168.1.5:9000");
  setMediaAiUrl(" ");
  assert.equal(getMediaAiAddress().source, "default");
  process.env.LUMEX_MEDIA_AI_URL = "http://example.com";
  assert.match(getMediaAiAddress().error, /home network/);
  assert.throws(() => createMediaAiClient(), /home network/, "never falls back to another address");
  assert.throws(() => setMediaAiUrl(""), /LUMEX_MEDIA_AI_URL/);
});

test("every endpoint gets the request it expects, and Norwegian is one language", async (t) => {
  const { url, requests } = await service(t, (route) => ({
    "/health": {
      ok: true,
      whisper: { model: "large-v3-turbo", device: "cuda", loaded: true },
      ocr: { ready: true },
      textLang: { ready: true },
      llm: { ready: true, model: "Qwen3-8B" },
    },
    "/detect-audio-language": detected("no", { speechSeconds: 41.5, perClip: [{ positionSec: 15, lang: "no", prob: 0.9, speechSeconds: 14 }] }),
    "/detect-text-language": detected("no", { forced: true, sdh: false }),
    "/ocr-pgs": { srt: "1\n", lines: ["Hej"], cueCount: 1, detected: detected("sv", { forced: false, sdh: true }) },
    "/parse-title": {
      kind: "movie",
      title: "Blade Runner",
      year: 1982,
      edition: "Final Cut",
      tmdbId: 78,
      confidence: 0.94,
      confident: true,
      reason: "Matched 117 min runtime",
    },
    "/proofread-srt": {
      cues: [
        { index: 1, text: "I'm coming home." },
        { index: 2, text: "a --> b\u0007" },
        { index: 999, text: "ignored unknown cue" },
      ],
    },
  })[route]);
  const client = new MediaAiClient(url);
  assert.deepEqual(await client.health(), {
    whisperModel: "large-v3-turbo", whisperDevice: "cuda", whisperLoaded: true,
    ocrReady: true, textReady: true, llmReady: true, llmModel: "Qwen3-8B",
  });
  const audio = await client.detectAudioLanguage([{ positionSec: 15, pcm: Buffer.from([1, 2, 3, 4, 5]) }], ["nb", "en"]);
  assert.deepEqual([audio.lang, audio.confident, audio.topCandidates[0].lang, audio.speechSeconds, audio.perClip[0].lang], ["nb", true, "nb", 41.5, "nb"]);
  const text = await client.detectTextLanguage(["Hei"], { totalCues: 12, durationSec: 5400 });
  assert.deepEqual([text.lang, text.forced, text.sdh], ["nb", true, false]);
  const ocr = await client.ocrPgs({ sup: Buffer.from("PG"), langHint: "nb" });
  assert.deepEqual([ocr.lines, ocr.cueCount, ocr.detected.lang, ocr.detected.sdh], [["Hej"], 1, "sv", true]);
  const parsed = await client.parseTitleWithLlm({
    filename: "blade runner old.mkv",
    parentFolders: ["Sci-Fi"],
    runtimeSec: 7020,
    audioLanguages: ["nb", "en"],
    candidates: [{ tmdbId: 78, kind: "movie", title: "Blade Runner", year: "1982", runtimeMin: 117 }],
  });
  assert.deepEqual(parsed, {
    kind: "movie", title: "Blade Runner", year: "1982", edition: "Final Cut",
    tmdbId: 78, confidence: 0.94, confident: true, reason: "Matched 117 min runtime",
  });
  const proofread = await client.proofreadSrt({
    cues: [{ index: 1, text: "l'm corning horne." }, { index: 2, text: "a -> b" }],
    language: "nb",
  });
  assert.deepEqual(proofread, {
    cues: [{ index: 1, text: "I'm coming home." }, { index: 2, text: "a -> b" }],
    changedCount: 1,
  });
  assert.deepEqual(requests.map(({ method, url: route }) => `${method} ${route}`),
    ["GET /health", "POST /detect-audio-language", "POST /detect-text-language", "POST /ocr-pgs", "POST /parse-title", "POST /proofread-srt"]);
  assert.deepEqual(requests[1].body, { clips: [{ positionSec: 15, pcm16kBase64: Buffer.from([1, 2, 3, 4]).toString("base64") }], hintLanguages: ["no", "en"] });
  assert.deepEqual(requests[2].body, { lines: ["Hei"], totalCues: 12, durationSec: 5400 });
  assert.deepEqual(requests[3].body, { supBase64: Buffer.from("PG").toString("base64"), langHint: "no" });
  assert.deepEqual(requests[4].body, {
    filename: "blade runner old.mkv",
    parentFolders: ["Sci-Fi"],
    runtimeSec: 7020,
    audioLanguages: ["no", "en"],
    candidates: [{ tmdbId: 78, kind: "movie", title: "Blade Runner", year: "1982", runtimeMin: 117 }],
  });
  assert.deepEqual(requests[5].body, {
    cues: [{ index: 1, text: "l'm corning horne." }, { index: 2, text: "a -> b" }],
    language: "no",
  });
});

test("an answer that names no usable language is never confident", async (t) => {
  let answer;
  const { url } = await service(t, () => answer);
  const client = new MediaAiClient(url);
  answer = { lang: "<b>", prob: 9, confident: true, topCandidates: [{ lang: "../x", prob: 1 }, { lang: "sv", prob: 7 }] };
  const result = await client.detectTextLanguage(["x"]);
  assert.equal(Boolean(result.confident && result.lang), false);
  assert.ok(result.topCandidates.every(({ lang, prob }) => lang === "sv" && prob >= 0 && prob <= 1));
  for (answer of [null, [], "text"]) {
    const empty = await client.detectTextLanguage(["x"]);
    assert.deepEqual([Boolean(empty.confident && empty.lang), empty.topCandidates], [false, []]);
  }
});

test("an offline, slow, broken or redirecting service is an error of its own kind", async (t) => {
  const elsewhere = await service(t, () => ({ ok: true }));
  let mode;
  const { url } = await service(t, (_route, _body, res) => {
    if (mode === "slow") return undefined;
    if (mode === "redirect") res.writeHead(302, { Location: `${elsewhere.url}/health` }).end();
    else if (mode === "busy") res.writeHead(503).end("{}");
    else if (mode === "refused") res.writeHead(422).end("{}");
    else if (mode === "huge") res.writeHead(200).end(Buffer.alloc(80 * 1024 * 1024));
    else res.writeHead(200).end("<html>");
    return undefined;
  });
  const client = new MediaAiClient(url, { health: 300 });
  for (const [next, kind] of [["slow", "timeout"], ["redirect", "rejected"], ["busy", "offline"], ["refused", "rejected"], ["huge", "invalid"], ["html", "invalid"]]) {
    mode = next;
    await assert.rejects(client.health(), { name: "MediaAiError", kind }, next);
  }
  assert.equal(elsewhere.requests.length, 0);
  await assert.rejects(new MediaAiClient("http://127.0.0.1:9").health(), (error) => ["offline", "timeout"].includes(error.kind));
  mode = "slow";
  const abort = new AbortController();
  const waiting = new MediaAiClient(url).health(abort.signal);
  abort.abort(new Error("cancelled by the user"));
  await assert.rejects(waiting, /cancelled by the user/);
});
