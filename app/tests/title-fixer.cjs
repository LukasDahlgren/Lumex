const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const main = (name) => require(path.join(dist, `main/${name}.js`));
const {
  TitleFixer,
  TitleReviewStore,
  evaluateRuntimeMatch,
  extractEditionFromFilename,
  extractMediaTags,
  extractParentFolders,
  formatStandardFilename,
  isStandardizedFilename,
  needsLlmTitleFix,
  stripEditionWords,
} = main("title-fixer");
const { parseTitle } = main("media-title");
const { resolveEpisode } = require(path.join(dist, "shared/episodes.js"));
const { proofreadSrtWithLlm } = main("pgs-ocr");
const { MediaAiError } = main("media-ai-client");
const { extractContainerTitle, parseFfprobeData } = main("media-probe");

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-title-fixer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};

test("filename helpers extract useful folder context, strip editions, and check runtimes", () => {
  assert.deepEqual(extractParentFolders("Movies/Sci-Fi/Blade Runner/blade runner old.mkv"), ["Sci-Fi", "Blade Runner"]);
  assert.equal(stripEditionWords("Blade Runner Final Cut IMAX"), "Blade Runner");
  assert.equal(evaluateRuntimeMatch("movie", 117 * 60, 117), "good");
  assert.equal(evaluateRuntimeMatch("movie", 145 * 60, 125, "Extended"), "good");
  assert.equal(evaluateRuntimeMatch("movie", 150 * 60, 125), "close");
  assert.equal(evaluateRuntimeMatch("movie", 90 * 60, 165), "mismatch");
  assert.equal(evaluateRuntimeMatch("tv", 45 * 60, 45), undefined);
});

test("needsLlmTitleFix triggers on messy editions, cryptic names, and ambiguous TMDB hits", () => {
  const hit = { tmdbId: 78, kind: "movie", title: "Blade Runner", year: "1982", posterUrl: "" };
  assert.equal(needsLlmTitleFix({
    filename: "Blade.Runner.1982.mkv", parsedTitle: "Blade Runner", parsedYear: "1982",
    hasOverrideTitle: false, hasPosterMatch: true, tmdbHits: [hit],
  }).needed, false);
  assert.equal(needsLlmTitleFix({
    filename: "Blade.Runner.Final.Cut.mkv", parsedTitle: "Blade Runner Final Cut", parsedYear: "",
    hasOverrideTitle: false, hasPosterMatch: true, tmdbHits: [hit],
  }).needed, true);
  assert.equal(needsLlmTitleFix({
    filename: "into.mkv", parsedTitle: "into", parsedYear: "",
    hasOverrideTitle: false, hasPosterMatch: false, tmdbHits: [],
  }).needed, true);
  assert.equal(needsLlmTitleFix({
    filename: "Into the Spider-Verse (2018).mkv", parsedTitle: "Into the Spider-Verse", parsedYear: "2018",
    hasOverrideTitle: true, hasPosterMatch: false, tmdbHits: [],
  }).needed, false);
});

test("standard filename formatting preserves editions, resolution, HDR, and source tags and round-trips cleanly", () => {
  assert.equal(extractEditionFromFilename("Oppenheimer.2023.UHD.IMAX.BluRay.2160p.REMUX.mkv"), "IMAX");
  assert.equal(extractEditionFromFilename("Harry.Potter.2001.TC.2160p.BluRay.REMUX.mkv"), "Theatrical");
  assert.deepEqual(
    extractMediaTags("Oppenheimer.2023.UHD.IMAX.BluRay.2160p.REMUX.DV.HDR10.HEVC.mkv"),
    ["2160p", "DV", "HDR10", "BluRay REMUX"],
  );
  assert.deepEqual(
    extractMediaTags("Across.mkv", { height: 2160, hdr: "DV HDR10+" }),
    ["2160p", "DV", "HDR10+"],
  );

  const movieName = formatStandardFilename({
    kind: "movie",
    title: "Spider-Man: Across the Spider-Verse",
    year: "2023",
    tags: ["2160p", "DV", "HDR10", "BluRay REMUX"],
    originalFilename: "Across.mkv",
  });
  assert.equal(movieName, "Spider-Man - Across the Spider-Verse (2023) [2160p DV HDR10 BluRay REMUX].mkv");
  assert.equal(isStandardizedFilename(movieName), true);
  assert.deepEqual(parseTitle(movieName), { title: "Spider-Man - Across the Spider-Verse", year: "2023" });

  const editionMovie = formatStandardFilename({
    kind: "movie",
    title: "Blade Runner",
    year: "1982",
    edition: "final cut",
    tags: ["2160p", "HDR10", "BluRay REMUX"],
    originalFilename: "blade runner old.mkv",
  });
  assert.equal(editionMovie, "Blade Runner (1982) - Final Cut [2160p HDR10 BluRay REMUX].mkv");
  assert.equal(isStandardizedFilename(editionMovie), true);
  assert.deepEqual(parseTitle(editionMovie), { title: "Blade Runner", year: "1982" });

  const tvName = formatStandardFilename({
    kind: "tv",
    title: "Andor",
    year: "2022",
    season: 2,
    episode: 8,
    tags: ["2160p", "DV", "WEB-DL"],
    originalFilename: "Andor.S02E08.Who.Are.You.2160p.DSNP.WEB-DL.DV.mkv",
  });
  assert.equal(tvName, "Andor (2022) - S02E08 [2160p DV WEB-DL].mkv");
  assert.equal(isStandardizedFilename(tvName), true);
  const ep = resolveEpisode(tvName);
  assert.equal(ep.show, "Andor");
  assert.equal(ep.showYear, "2022");
  assert.equal(ep.season, 2);
  assert.equal(ep.episode, 8);
  assert.equal(isStandardizedFilename("Oppenheimer.2023.UHD.BluRay.2160p.REMUX.mkv"), false);
  assert.equal(isStandardizedFilename("Across.mkv"), false);
});

test("TitleFixer uses LLM + TMDB runtime verification, retries with thinking, and applies overrides", async (t) => {
  const dir = tempDir(t);
  const store = new TitleReviewStore(path.join(dir, "title-review.json"));
  const applied = [];
  const llmCalls = [];

  const tmdbCatalog = new Map([
    ["movie:78", { tmdbId: 78, kind: "movie", title: "Blade Runner", year: "1982", posterUrl: "https://image.tmdb.org/t/p/w342/br82.jpg", runtimeMin: 117 }],
    ["movie:335984", { tmdbId: 335984, kind: "movie", title: "Blade Runner 2049", year: "2017", posterUrl: "https://image.tmdb.org/t/p/w342/br49.jpg", runtimeMin: 164 }],
    ["movie:157336", { tmdbId: 157336, kind: "movie", title: "Interstellar", year: "2014", posterUrl: "https://image.tmdb.org/t/p/w342/int.jpg", runtimeMin: 169 }],
  ]);

  const fixer = new TitleFixer({
    store: () => store,
    files: () => [
      { path: "Sci-Fi/blade runner old.mkv", name: "blade runner old.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
      { path: "into.mkv", name: "into.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
      { path: "Clean (2014) [2160p].mkv", name: "Clean (2014) [2160p].mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
    ],
    hasOverrideTitle: () => false,
    hasPosterMatch: () => false,
    runtimeSec: (f) => f.name === "blade runner old.mkv" ? 117 * 60 : f.name === "into.mkv" ? 95 * 60 : 169 * 60,
    client: () => ({
      health: async () => ({
        whisperModel: "large-v3-turbo", whisperDevice: "cuda", whisperLoaded: false,
        ocrReady: true, textReady: true, llmReady: true, llmModel: "Qwen3-8B",
      }),
      parseTitleWithLlm: async (req) => {
        llmCalls.push({ filename: req.filename, thinking: Boolean(req.thinking) });
        if (req.filename === "blade runner old.mkv") {
          if (!req.thinking) {
            return { kind: "movie", title: "Blade Runner", year: "1982", confidence: 0.6, confident: false };
          }
          return {
            kind: "movie", title: "Blade Runner", year: "1982", edition: "Final Cut",
            tmdbId: 78, confidence: 0.95, confident: true, reason: "117 min matches 1982 release",
          };
        }
        return { kind: "movie", title: "Interstellar", year: "2014", tmdbId: 157336, confidence: 0.9, confident: true };
      },
    }),
    tmdb: {
      searchMovies: async (q) => q.toLowerCase().includes("blade")
        ? [tmdbCatalog.get("movie:78"), tmdbCatalog.get("movie:335984")]
        : [],
      searchTv: async () => [],
      getDetails: async (kind, id) => tmdbCatalog.get(`${kind}:${id}`) ?? null,
    },
    applyOverride: (relPath, choice) => applied.push({ relPath, choice }),
  });

  await fixer.scan();
  const state = fixer.state();
  assert.equal(state.scan.summary.clean, 1);
  assert.equal(state.scan.summary.review, 2);
  assert.equal(state.scan.summary.waiting, 0);
  // Retried blade runner old.mkv with thinking=true when initial confidence was 0.6 < 0.75.
  assert.deepEqual(llmCalls.filter((c) => c.filename === "blade runner old.mkv"), [
    { filename: "blade runner old.mkv", thinking: false },
    { filename: "blade runner old.mkv", thinking: true },
  ]);
  assert.deepEqual(llmCalls.filter((c) => c.filename === "into.mkv"), [
    { filename: "into.mkv", thinking: false },
  ]);

  const blade = state.review.find((r) => r.path === "Sci-Fi/blade runner old.mkv");
  assert.equal(blade.suggestion.tmdbId, 78);
  assert.equal(blade.suggestion.verified, true);
  assert.equal(blade.suggestion.runtimeMatch, "good");
  assert.equal(blade.alternatives.length, 1);
  assert.equal(blade.alternatives[0].tmdbId, 335984);

  // into.mkv is 95 min vs Interstellar 169 min -> runtime mismatch, never auto-verified.
  const into = state.review.find((r) => r.path === "into.mkv");
  assert.equal(into.suggestion.runtimeMatch, "mismatch");
  assert.equal(into.suggestion.verified, false);

  // applyAllVerified only applies verified matches (Blade Runner), leaving into.mkv in review.
  const batch = await fixer.applyAllVerified();
  assert.equal(batch.applied, 1);
  assert.equal(batch.failed, 0);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].relPath, "Sci-Fi/blade runner old.mkv");
  assert.equal(applied[0].choice.title, "Blade Runner");
  assert.equal(applied[0].choice.proposedFilename, "Blade Runner (1982) - Final Cut.mkv");
  assert.equal(fixer.state().review.length, 1);

  // Dismissing into.mkv removes it and skips it on future scans.
  assert.equal(fixer.dismiss(into.id), true);
  assert.equal(store.isDismissed("into.mkv"), true);
});

test("TitleFixer skips files gracefully when the local LLM is offline or not configured", async (t) => {
  const dir = tempDir(t);
  const store = new TitleReviewStore(path.join(dir, "title-review.json"));
  const fixer = new TitleFixer({
    store: () => store,
    files: () => [{ path: "into.mkv", name: "into.mkv", size: 100, modTime: "2026-01-01T00:00:00Z" }],
    hasOverrideTitle: () => false,
    hasPosterMatch: () => false,
    runtimeSec: () => undefined,
    client: () => ({
      health: async () => ({
        whisperModel: "large-v3-turbo", whisperDevice: "cuda", whisperLoaded: false,
        ocrReady: true, textReady: true, llmReady: false, llmModel: "",
      }),
      parseTitleWithLlm: async () => assert.fail("should not call LLM when llmReady is false"),
    }),
    tmdb: { searchMovies: async () => [], searchTv: async () => [], getDetails: async () => null },
    applyOverride: () => assert.fail("should not apply"),
  });

  await fixer.scan();
  assert.equal(fixer.state().scan.summary.waiting, 1);
  assert.equal(fixer.state().review.length, 0);
});

test("proofreadSrtWithLlm fixes OCR typos while preserving exact timestamps and falling back cleanly", async (t) => {
  const { updateLabsSettings } = require(path.join(dist, "main/labs.js"));
  updateLabsSettings({ deepCleanTools: true });
  t.after(() => updateLabsSettings({ deepCleanTools: false }));
  const original = [
    "1",
    "00:00:01,234 --> 00:00:03,456",
    "l'm corning horne.",
    "",
    "2",
    "00:00:05,000 --> 00:00:07,100",
    "Vi gar till affaren.",
    "",
  ].join("\n");

  const fixed = await proofreadSrtWithLlm(original, "sv", {
    proofreadSrt: async ({ cues }) => ({
      cues: [
        { index: 1, text: "I'm coming home." },
        // Runaway hallucination should be ignored in favor of original cue.
        { index: 2, text: "x".repeat(500) },
      ],
      changedCount: 2,
    }),
  });
  assert.equal(fixed, [
    "1",
    "00:00:01,234 --> 00:00:03,456",
    "I'm coming home.",
    "",
    "2",
    "00:00:05,000 --> 00:00:07,100",
    "Vi gar till affaren.",
    "",
  ].join("\n"));

  // Offline / missing endpoint falls back to original SRT without throwing.
  const fallback = await proofreadSrtWithLlm(original, "en", {
    proofreadSrt: async () => { throw new MediaAiError("HTTP 404", "rejected"); },
  });
  assert.equal(fallback, original);
});

test("parseFfprobeData stores normalized audioLanguages and extractContainerTitle sanitizes title tags", () => {
  const probe = {
    format: { duration: "7020.4", tags: { TITLE: "Spider-Man:\u0007 Into the Spider-Verse  " } },
    streams: [
      { codec_type: "video", width: 3840, height: 2160, codec_name: "hevc" },
      { codec_type: "audio", codec_name: "truehd", channels: 8, tags: { language: "eng" } },
      { codec_type: "audio", codec_name: "ac3", channels: 6, tags: { LANGUAGE: "swe" } },
      { codec_type: "audio", codec_name: "aac", channels: 2, tags: { language: "und" } },
      { codec_type: "audio", codec_name: "ac3", channels: 6, tags: { language: "en" } },
    ],
  };
  const meta = parseFfprobeData(probe);
  assert.deepEqual(meta.audioLanguages, ["en", "sv"]);
  assert.equal(meta.duration, 7020);
  assert.equal(extractContainerTitle(probe), "Spider-Man: Into the Spider-Verse");
  assert.equal("title" in meta, false, "untrusted container title is never saved into shared MediaMeta");
});

test("TitleFixer probes container header for cryptic filenames like into.mkv and searches TMDB with it", async (t) => {
  const dir = tempDir(t);
  const store = new TitleReviewStore(path.join(dir, "title-review.json"));
  let seenRequest;
  const spiderVerse = {
    tmdbId: 324857, kind: "movie", title: "Spider-Man: Into the Spider-Verse",
    year: "2018", posterUrl: "https://image.tmdb.org/t/p/w342/sv.jpg", runtimeMin: 117,
  };

  const fixer = new TitleFixer({
    store: () => store,
    files: () => [{ path: "into.mkv", name: "into.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" }],
    hasOverrideTitle: () => false,
    hasPosterMatch: () => false,
    runtimeSec: () => undefined,
    probeHeader: async () => ({
      containerTitle: "Spider-Man: Into the Spider-Verse",
      runtimeSec: 117 * 60,
      audioLanguages: ["en", "sv"],
    }),
    client: () => ({
      health: async () => ({
        whisperModel: "large-v3-turbo", whisperDevice: "cuda", whisperLoaded: false,
        ocrReady: true, textReady: true, llmReady: true, llmModel: "Qwen3-8B",
      }),
      parseTitleWithLlm: async (req) => {
        seenRequest = req;
        return { kind: "movie", title: "Spider-Man: Into the Spider-Verse", year: "2018", tmdbId: 324857, confidence: 0.98, confident: true };
      },
    }),
    tmdb: {
      searchMovies: async (q) => q.toLowerCase().includes("spider-verse") ? [spiderVerse] : [],
      searchTv: async () => [],
      getDetails: async (_kind, id) => id === 324857 ? spiderVerse : null,
    },
    applyOverride: () => {},
  });

  await fixer.scan();
  assert.equal(seenRequest.containerTitle, "Spider-Man: Into the Spider-Verse");
  assert.equal(seenRequest.runtimeSec, 117 * 60);
  assert.deepEqual(seenRequest.audioLanguages, ["en", "sv"]);
  assert.equal(seenRequest.candidates[0].tmdbId, 324857);
  const [item] = fixer.state().review;
  assert.equal(item.suggestion.title, "Spider-Man: Into the Spider-Verse");
  assert.equal(item.suggestion.verified, true);
  assert.equal(item.suggestion.runtimeMatch, "good");
  assert.equal(item.suggestion.proposedFilename, "Spider-Man - Into the Spider-Verse (2018).mkv");
});

test("TitleFixer fast-paths clean TMDB matches and files with old manual overrides without needing the LLM", async (t) => {
  const dir = tempDir(t);
  const store = new TitleReviewStore(path.join(dir, "title-review.json"));
  const oppenheimer = {
    tmdbId: 872585, kind: "movie", title: "Oppenheimer", year: "2023",
    posterUrl: "https://image.tmdb.org/t/p/w342/opp.jpg", runtimeMin: 180,
  };
  const across = {
    tmdbId: 569094, kind: "movie", title: "Spider-Man: Across the Spider-Verse", year: "2023",
    posterUrl: "https://image.tmdb.org/t/p/w342/across.jpg", runtimeMin: 140,
  };

  const fixer = new TitleFixer({
    store: () => store,
    files: () => [
      { path: "Oppenheimer.2023.UHD.IMAX.BluRay.2160p.REMUX.DV.HDR10.HEVC.mkv", name: "Oppenheimer.2023.UHD.IMAX.BluRay.2160p.REMUX.DV.HDR10.HEVC.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
      { path: "Across.mkv", name: "Across.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
    ],
    hasOverrideTitle: (p) => p === "Across.mkv",
    overrideHint: (p) => p === "Across.mkv" ? { title: "Spider-Man Across The Spider-Verse" } : undefined,
    hasPosterMatch: () => true,
    runtimeSec: (f) => f.name === "Across.mkv" ? 140 * 60 : 180 * 60,
    mediaMeta: (f) => f.name === "Across.mkv" ? { height: 2160, hdr: "HDR10" } : undefined,
    client: () => ({
      health: async () => assert.fail("LLM should not be needed for unambiguous TMDB matches"),
      parseTitleWithLlm: async () => assert.fail("LLM should not be called"),
    }),
    tmdb: {
      searchMovies: async (q) => q.toLowerCase().includes("oppenheimer") ? [oppenheimer]
        : q.toLowerCase().includes("across") ? [across] : [],
      searchTv: async () => [],
      getDetails: async (_k, id) => id === 872585 ? oppenheimer : id === 569094 ? across : null,
    },
    applyOverride: async () => {},
  });

  await fixer.scan();
  const state = fixer.state();
  assert.equal(state.scan.summary.review, 2);
  assert.equal(state.scan.summary.waiting, 0);
  const oppItem = state.review.find((r) => r.path.startsWith("Oppenheimer"));
  assert.equal(oppItem.suggestion.verified, true);
  assert.equal(oppItem.suggestion.proposedFilename, "Oppenheimer (2023) - IMAX [2160p DV HDR10 BluRay REMUX].mkv");
  const acrossItem = state.review.find((r) => r.path === "Across.mkv");
  assert.equal(acrossItem.suggestion.verified, true);
  assert.equal(acrossItem.suggestion.proposedFilename, "Spider-Man - Across the Spider-Verse (2023) [2160p HDR10].mkv");
});

test("TitleFixer supports scanning selected movie subsets and parallel batch renames resilient to single failures", async (t) => {
  const dir = tempDir(t);
  const store = new TitleReviewStore(path.join(dir, "title-review.json"));
  const activeRenames = { cur: 0, max: 0 };
  const renamed = [];
  const catalog = new Map([
    ["movie:1", { tmdbId: 1, kind: "movie", title: "Alpha", year: "2020", posterUrl: "https://image.tmdb.org/t/p/w342/a.jpg", runtimeMin: 100 }],
    ["movie:2", { tmdbId: 2, kind: "movie", title: "Beta", year: "2021", posterUrl: "https://image.tmdb.org/t/p/w342/b.jpg", runtimeMin: 110 }],
    ["movie:3", { tmdbId: 3, kind: "movie", title: "Gamma", year: "2022", posterUrl: "https://image.tmdb.org/t/p/w342/c.jpg", runtimeMin: 120 }],
  ]);

  const fixer = new TitleFixer({
    store: () => store,
    files: () => [
      { path: "Alpha.2020.2160p.mkv", name: "Alpha.2020.2160p.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
      { path: "Beta.2021.2160p.mkv", name: "Beta.2021.2160p.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
      { path: "Gamma.2022.2160p.mkv", name: "Gamma.2022.2160p.mkv", size: 1000, modTime: "2026-01-01T00:00:00Z" },
    ],
    hasOverrideTitle: () => false,
    hasPosterMatch: () => false,
    runtimeSec: () => undefined,
    client: () => ({ health: async () => assert.fail("no LLM needed"), parseTitleWithLlm: async () => assert.fail("no LLM needed") }),
    tmdb: {
      searchMovies: async (q) => [...catalog.values()].filter((c) => q.toLowerCase().includes(c.title.toLowerCase())),
      searchTv: async () => [],
      getDetails: async (_k, id) => catalog.get(`movie:${id}`) ?? null,
    },
    applyOverride: async (relPath, choice) => {
      activeRenames.cur++;
      activeRenames.max = Math.max(activeRenames.max, activeRenames.cur);
      await new Promise((r) => setTimeout(r, 25));
      activeRenames.cur--;
      if (relPath === "Beta.2021.2160p.mkv") throw new Error("Simulated Drive conflict");
      renamed.push({ relPath, to: choice.proposedFilename });
    },
  });

  // Only scan Alpha and Beta (Gamma stays untouched).
  await fixer.scan(["Alpha.2020.2160p.mkv", "Beta.2021.2160p.mkv"]);
  assert.equal(fixer.state().scan.summary.checked, 2);
  assert.equal(fixer.state().review.length, 2);

  // Batch rename runs in parallel and succeeds for Alpha even though Beta throws.
  const res = await fixer.applyAllVerified();
  assert.equal(res.applied, 1);
  assert.equal(res.failed, 1);
  assert.equal(activeRenames.max, 2);
  assert.deepEqual(renamed, [{ relPath: "Alpha.2020.2160p.mkv", to: "Alpha (2020) [2160p].mkv" }]);
  assert.equal(fixer.state().review.length, 1);
  assert.equal(fixer.state().review[0].path, "Beta.2021.2160p.mkv");
});
