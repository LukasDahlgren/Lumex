const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const repoRoot = path.resolve(__dirname, "../..");
const read = (relative) => fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/g, "\n");

const winFfmpegKey = "win-minimal-ffmpeg-${{ hashFiles('app/scripts/build-windows-ffmpeg.sh', 'app/scripts/build-windows-ffmpeg.ps1') }}";
const macFfmpegKey = "mac-minimal-ffmpeg-${{ hashFiles('app/scripts/build-mac-ffmpeg.sh', 'app/scripts/build-windows-ffmpeg.sh') }}";
const macLibmpvKey = "mac-libmpv-${{ hashFiles('app/scripts/build-mac-libmpv.sh', 'app/scripts/build-mac-ffmpeg.sh', 'app/scripts/build-windows-ffmpeg.sh') }}-${{ steps.mac-player-deps.outputs.versions }}";

test("release tags can restore the media caches warmed on main", () => {
  const release = read(".github/workflows/release.yml");
  const native = read(".github/workflows/native.yml");
  const warmer = read(".github/workflows/warm-media-caches.yml");
  const prepare = read(".github/actions/prepare-release/action.yml");

  for (const key of [winFfmpegKey, macFfmpegKey, macLibmpvKey]) {
    assert.ok(prepare.includes(`key: ${key}`), `prepare-release is missing cache key ${key}`);
  }
  for (const key of [winFfmpegKey, macFfmpegKey]) {
    assert.ok(native.includes(`key: ${key}`), `native.yml is missing cache key ${key}`);
  }

  assert.match(release, /uses: \.\/\.github\/actions\/prepare-release/);
  assert.match(warmer, /uses: \.\/\.github\/actions\/prepare-release/);
  assert.match(warmer, /branches:\n\s+- main/);
  assert.match(warmer, /schedule:/);
  assert.match(warmer, /workflow_dispatch:/);
  assert.match(prepare, /app\/resources-libmpv-mac/);
  assert.doesNotMatch(release, /test:headless:built/);
  assert.match(release, /needs: \[test, package\]/);
  assert.match(release, /ELECTRON_BUILDER_COMPRESSION_LEVEL: "1"/);
  assert.doesNotMatch(native, /brew install ffmpeg/);
});
