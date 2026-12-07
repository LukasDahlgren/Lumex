const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const SCRIPT_PATH = path.resolve(__dirname, "..", "scripts", "media-provenance.mjs");

const FFMPEG_PROVENANCE_FIXTURE = [
  "FFmpeg: 9.1",
  "Source: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz",
  "SHA-256: 1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433",
  "License: GPL-3.0-only",
  "libx264: 0.165.3222M",
  "libx265: 4.3",
  "libdav1d: 1.5.4",
  "zlib: 1.3.2",
  "ffnvcodec: 13.0.19.0",
  "",
].join("\n");

const LIBMPV_PROVENANCE_FIXTURE = [
  "Windows development runtime: shinchiro/mpv-winbuild-cmake release 20261111",
  "Asset: mpv-dev-x86_64-20261111-git-bcde6b93cc.7z",
  "Source: https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/20261111",
  "mpv source: https://github.com/mpv-player/mpv/tree/bcde6b93cc",
  "This local runtime is ignored by Git. Retain dependency licenses when redistributing.",
  "",
].join("\r\n");

test("parses FFMPEG-PROVENANCE.txt and libmpv PROVENANCE.txt temp fixtures", async (t) => {
  const { parseFfmpegProvenance, parseLibmpvProvenance } = await import(
    "../scripts/media-provenance.mjs"
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-media-provenance-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const ffmpegFile = path.join(root, "FFMPEG-PROVENANCE.txt");
  const libmpvFile = path.join(root, "PROVENANCE.txt");
  fs.writeFileSync(ffmpegFile, FFMPEG_PROVENANCE_FIXTURE, "utf8");
  fs.writeFileSync(libmpvFile, LIBMPV_PROVENANCE_FIXTURE, "utf8");

  const ffmpeg = parseFfmpegProvenance(fs.readFileSync(ffmpegFile, "utf8"));
  assert.equal(ffmpeg.version, "9.1");
  assert.equal(ffmpeg.source, "https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz");
  assert.equal(
    ffmpeg.sha256,
    "1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433",
  );
  assert.equal(ffmpeg.license, "GPL-3.0-only");
  assert.deepEqual(ffmpeg.libraries, {
    libx264: "0.165.3222M",
    libx265: "4.3",
    libdav1d: "1.5.4",
    zlib: "1.3.2",
    ffnvcodec: "13.0.19.0",
  });

  const libmpv = parseLibmpvProvenance(fs.readFileSync(libmpvFile, "utf8"));
  assert.equal(libmpv.runtime, "shinchiro/mpv-winbuild-cmake release 20261111");
  assert.equal(libmpv.tag, "20261111");
  assert.equal(libmpv.asset, "mpv-dev-x86_64-20261111-git-bcde6b93cc.7z");
  assert.equal(
    libmpv.source,
    "https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/20261111",
  );
  assert.equal(libmpv.mpvSource, "https://github.com/mpv-player/mpv/tree/bcde6b93cc");
  assert.equal(libmpv.mpvCommit, "bcde6b93cc");
});

test("formatMediaProvenanceNotes renders Markdown section and CLI supports --out and workflow fallback", async (t) => {
  const { formatMediaProvenanceNotes, parseFfmpegProvenance, parseLibmpvProvenance } =
    await import("../scripts/media-provenance.mjs");

  const notes = formatMediaProvenanceNotes({
    ffmpegProvenance: parseFfmpegProvenance(FFMPEG_PROVENANCE_FIXTURE),
    libmpvProvenance: parseLibmpvProvenance(LIBMPV_PROVENANCE_FIXTURE),
  });

  assert.match(notes, /^## Bundled Windows media binaries\n/);
  assert.match(
    notes,
    /- \*\*FFmpeg:\*\* `9\.1` \(`GPL-3\.0-only`\) — static libraries: `libx264` `0\.165\.3222M`, `libx265` `4\.3`, `libdav1d` `1\.5\.4`, `zlib` `1\.3\.2`, `ffnvcodec` `13\.0\.19\.0`/,
  );
  assert.match(
    notes,
    /- \*\*libmpv:\*\* `shinchiro\/mpv-winbuild-cmake` release `20261111` \(`mpv-dev-x86_64-20261111-git-bcde6b93cc\.7z`, mpv commit `bcde6b93cc`\)/,
  );
  assert.match(notes, /FFMPEG-PROVENANCE\.txt/);
  assert.match(notes, /PROVENANCE\.txt/);

  // Verify CLI end-to-end with temp fixtures and --out.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-media-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const ffmpegFile = path.join(root, "FFMPEG-PROVENANCE.txt");
  const libmpvFile = path.join(root, "PROVENANCE.txt");
  const outFile = path.join(root, "out", "media-notes.md");
  fs.writeFileSync(ffmpegFile, FFMPEG_PROVENANCE_FIXTURE, "utf8");
  fs.writeFileSync(libmpvFile, LIBMPV_PROVENANCE_FIXTURE, "utf8");

  execFileSync(
    process.execPath,
    [
      SCRIPT_PATH,
      "--format-release-notes",
      "--ffmpeg-provenance",
      ffmpegFile,
      "--libmpv-provenance",
      libmpvFile,
      "--out",
      outFile,
    ],
    { encoding: "utf8" },
  );
  assert.equal(fs.readFileSync(outFile, "utf8"), notes);

  // Verify CLI works when --libmpv-provenance is omitted (falls back to release.yml).
  const stdoutFallback = execFileSync(
    process.execPath,
    [SCRIPT_PATH, "--format-release-notes", "--ffmpeg-provenance", ffmpegFile],
    { encoding: "utf8" },
  );
  assert.match(stdoutFallback, /^## Bundled Windows media binaries\n/);
  assert.match(stdoutFallback, /shinchiro\/mpv-winbuild-cmake/);
});

test("compareMediaVersions handles semver, date tags, -dev filtering, and non-v3 asset selection", async () => {
  const {
    compareMediaVersions,
    compareSemver,
    selectLatestFfmpegTag,
    selectLibmpvRelease,
  } = await import("../scripts/media-provenance.mjs");

  assert.equal(compareSemver("9.1", "9.1.0"), 0);
  assert.equal(compareSemver("9.1", "9.1.1"), -1);
  assert.equal(compareSemver("9.1.1", "10.0"), -1);
  assert.equal(compareSemver("10.0", "9.1.1"), 1);

  const selectedTag = selectLatestFfmpegTag([
    { name: "v0.6.1" },
    { name: "n10.1-dev" },
    { name: "n9.2-dev" },
    { name: "n9.1-rc1" },
    { name: "n9.0.3" },
    { name: "n9.1.1" },
    { name: "n9.1" },
  ]);
  assert.deepEqual(selectedTag, {
    tag: "n9.1.1",
    version: "9.1.1",
    tarballUrl: "https://ffmpeg.org/releases/ffmpeg-9.1.1.tar.xz",
  });

  const selectedMajor = selectLatestFfmpegTag([
    { name: "n9.1.1" },
    { name: "n10.0" },
    { name: "n10.1-dev" },
  ]);
  assert.equal(selectedMajor.version, "10.0");

  const selectedLibmpv = selectLibmpvRelease({
    tag_name: "20261204",
    html_url: "https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/20261204",
    assets: [
      {
        name: "mpv-dev-x86_64-v3-20261204-git-97f1d50712.7z",
        browser_download_url:
          "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261204/mpv-dev-x86_64-v3-20261204-git-97f1d50712.7z",
      },
      {
        name: "mpv-dev-x86_64-20261204-git-97f1d50712.7z",
        browser_download_url:
          "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261204/mpv-dev-x86_64-20261204-git-97f1d50712.7z",
      },
    ],
  });
  assert.equal(selectedLibmpv.tag, "20261204");
  assert.equal(selectedLibmpv.asset, "mpv-dev-x86_64-20261204-git-97f1d50712.7z");
  assert.equal(selectedLibmpv.mpvCommit, "97f1d50712");

  const pinned = {
    ffmpeg: { version: "9.1", sha256: "a".repeat(64) },
    libmpv: {
      tag: "20261111",
      asset: "mpv-dev-x86_64-20261111-git-bcde6b93cc.7z",
      sha256: "b".repeat(64),
    },
  };

  // Up to date (ignoring n9.2-dev)
  const upToDate = compareMediaVersions({
    pinned,
    latestFfmpeg: [{ name: "n9.2-dev" }, { name: "n9.1" }, { name: "n9.0.3" }],
    latestLibmpv: { tag: "20261111" },
  });
  assert.equal(upToDate.hasUpdates, false);
  assert.equal(upToDate.ffmpeg.outdated, false);
  assert.equal(upToDate.libmpv.outdated, false);

  // FFmpeg outdated (9.1 -> 9.1.1 and 9.1 -> 10.0)
  const ffmpegPatchOutdated = compareMediaVersions({
    pinned,
    latestFfmpeg: "9.1.1",
    latestLibmpv: "20261111",
  });
  assert.equal(ffmpegPatchOutdated.hasUpdates, true);
  assert.equal(ffmpegPatchOutdated.ffmpeg.outdated, true);
  assert.equal(ffmpegPatchOutdated.libmpv.outdated, false);

  const ffmpegMajorOutdated = compareMediaVersions({
    pinned,
    latestFfmpeg: "10.0",
    latestLibmpv: "20261111",
  });
  assert.equal(ffmpegMajorOutdated.hasUpdates, true);
  assert.equal(ffmpegMajorOutdated.ffmpeg.outdated, true);

  // libmpv outdated
  const libmpvOutdated = compareMediaVersions({
    pinned,
    latestFfmpeg: "9.1",
    latestLibmpv: selectedLibmpv,
  });
  assert.equal(libmpvOutdated.hasUpdates, true);
  assert.equal(libmpvOutdated.ffmpeg.outdated, false);
  assert.equal(libmpvOutdated.libmpv.outdated, true);
  assert.equal(libmpvOutdated.libmpv.latest, "20261204");
  assert.equal(libmpvOutdated.libmpv.latestAsset, "mpv-dev-x86_64-20261204-git-97f1d50712.7z");
});

test("checkUpstreamMediaVersions queries upstream APIs via mocked fetchImpl", async () => {
  const {
    checkUpstreamMediaVersions,
    FFMPEG_TAGS_URL,
    LIBMPV_LATEST_RELEASE_URL,
  } = await import("../scripts/media-provenance.mjs");

  const requests = [];
  const mockFetch = async (url, init) => {
    requests.push({ url, headers: init?.headers || {} });
    if (url === FFMPEG_TAGS_URL) {
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ name: "n9.2-dev" }, { name: "n9.1.1" }, { name: "n9.1" }];
        },
      };
    }
    if (url === LIBMPV_LATEST_RELEASE_URL) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            tag_name: "20261204",
            html_url: "https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/20261204",
            assets: [
              {
                name: "mpv-dev-x86_64-20261204-git-97f1d50712.7z",
                browser_download_url:
                  "https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/20261204/mpv-dev-x86_64-20261204-git-97f1d50712.7z",
              },
            ],
          };
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const result = await checkUpstreamMediaVersions({
    fetchImpl: mockFetch,
    githubToken: "test-token-123",
    pinned: {
      ffmpeg: { version: "9.1", sha256: "a".repeat(64) },
      libmpv: {
        tag: "20261111",
        asset: "mpv-dev-x86_64-20261111-git-bcde6b93cc.7z",
        sha256: "b".repeat(64),
      },
    },
  });

  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => r.headers.Authorization === "Bearer test-token-123"));
  assert.equal(result.hasUpdates, true);
  assert.equal(result.ffmpeg.latest, "9.1.1");
  assert.equal(result.ffmpeg.outdated, true);
  assert.equal(result.libmpv.latest, "20261204");
  assert.equal(result.libmpv.outdated, true);
  assert.match(result.markdown, /FFmpeg 9\.1 → 9\.1\.1/);
  assert.match(result.markdown, /libmpv 20261111 → 20261204/);

  await assert.rejects(
    () =>
      checkUpstreamMediaVersions({
        fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
        pinned: {
          ffmpeg: { version: "9.1", sha256: "a".repeat(64) },
          libmpv: { tag: "20261111", sha256: "b".repeat(64) },
        },
      }),
    /HTTP 503/,
  );
});

test("readPinnedMediaVersions extracts pinned FFmpeg and libmpv from repository files", async () => {
  const { readPinnedMediaVersions } = await import("../scripts/media-provenance.mjs");

  const pinned = readPinnedMediaVersions();
  assert.match(pinned.ffmpeg.version, /^\d+\.\d+(?:\.\d+)?$/);
  assert.equal(
    pinned.ffmpeg.url,
    `https://ffmpeg.org/releases/ffmpeg-${pinned.ffmpeg.version}.tar.xz`,
  );
  assert.match(pinned.ffmpeg.sha256, /^[0-9a-f]{64}$/);
  assert.equal(pinned.ffmpeg.license, "GPL-3.0-only");

  assert.match(pinned.libmpv.tag, /^\d{8}$/);
  assert.match(pinned.libmpv.asset, /^mpv-dev-x86_64-\d{8}-git-[0-9a-f]+\.7z$/);
  assert.equal(
    pinned.libmpv.url,
    `https://github.com/shinchiro/mpv-winbuild-cmake/releases/download/${pinned.libmpv.tag}/${pinned.libmpv.asset}`,
  );
  assert.match(pinned.libmpv.mpvCommit, /^[0-9a-f]+$/);
  assert.match(pinned.libmpv.sha256, /^[0-9a-f]{64}$/);
  // Confirm we matched the libmpv SHA-256 and NOT the mpv-v0.42.0-test SHA-256 earlier in release.yml.
  assert.notEqual(
    pinned.libmpv.sha256,
    "c7d4ff6a67dd33659f71d81efa56335fea2213c7522fd67235f3abf0d9ea1dbd",
  );
});

test("macOS mpv source pin is read from build-mac-libmpv.sh and checked upstream", async () => {
  const {
    checkUpstreamMediaVersions,
    readPinnedMediaVersions,
    selectMpvRelease,
    FFMPEG_TAGS_URL,
    LIBMPV_LATEST_RELEASE_URL,
    MPV_LATEST_RELEASE_URL,
  } = await import("../scripts/media-provenance.mjs");

  const pinned = readPinnedMediaVersions();
  assert.match(pinned.macMpv.version, /^\d+\.\d+\.\d+$/);
  assert.match(pinned.macMpv.sha256, /^[0-9a-f]{64}$/);
  assert.equal(
    pinned.macMpv.url,
    `https://github.com/mpv-player/mpv/archive/refs/tags/v${pinned.macMpv.version}.tar.gz`,
  );

  assert.equal(selectMpvRelease(null), null);
  assert.equal(selectMpvRelease({ tag_name: "v0.43.0-rc1" }), null);
  assert.equal(selectMpvRelease({ tag_name: "v0.43.0" }).version, "0.43.0");

  const responses = {
    [FFMPEG_TAGS_URL]: [{ name: "n9.1" }],
    [LIBMPV_LATEST_RELEASE_URL]: {
      tag_name: "20261111",
      assets: [{ name: "mpv-dev-x86_64-20261111-git-bcde6b93cc.7z" }],
    },
    [MPV_LATEST_RELEASE_URL]: { tag_name: "v0.43.0", html_url: "https://github.com/mpv-player/mpv/releases/tag/v0.43.0" },
  };
  const result = await checkUpstreamMediaVersions({
    fetchImpl: async (url) => ({ ok: true, status: 200, async json() { return responses[url]; } }),
    githubToken: "",
    pinned: {
      ffmpeg: { version: "9.1", sha256: "a".repeat(64) },
      libmpv: { tag: "20261111", sha256: "b".repeat(64) },
      macMpv: { version: "0.42.0", sha256: "c".repeat(64) },
    },
  });
  assert.equal(result.hasUpdates, true);
  assert.equal(result.ffmpeg.outdated, false);
  assert.equal(result.libmpv.outdated, false);
  assert.equal(result.macMpv.outdated, true);
  assert.match(result.markdown, /\| mpv \(macOS player\) \| `0\.42\.0` \| `0\.43\.0` \| Update available \|/);
  assert.match(result.markdown, /MPV_VERSION/);
});
