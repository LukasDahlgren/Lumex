import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FFMPEG_TAGS_URL = "https://api.github.com/repos/FFmpeg/FFmpeg/tags?per_page=100";
export const LIBMPV_LATEST_RELEASE_URL =
  "https://api.github.com/repos/shinchiro/mpv-winbuild-cmake/releases/latest";
export const HLS_JS_LATEST_RELEASE_URL = "https://api.github.com/repos/video-dev/hls.js/releases/latest";
export const MPV_LATEST_RELEASE_URL = "https://api.github.com/repos/mpv-player/mpv/releases/latest";

const FFMPEG_STATIC_LIBS = ["libx264", "libx265", "libdav1d", "zlib", "ffnvcodec"];
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Parse `Key: Value` lines from a provenance text file.
 * Values may contain colons (e.g. URLs); lines without a colon are preserved in `notes`.
 */
export function parseKeyValueLines(text) {
  const fields = {};
  const notes = [];

  for (const rawLine of String(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const sep = trimmed.indexOf(":");
    if (sep === -1) {
      notes.push(trimmed);
      continue;
    }
    const key = trimmed.slice(0, sep).trim();
    const value = trimmed.slice(sep + 1).trim();
    if (key) {
      fields[key] = value;
    }
  }

  return { fields, notes };
}

/**
 * Parse `app/resources-bin/FFMPEG-PROVENANCE.txt`.
 */
export function parseFfmpegProvenance(text) {
  const { fields } = parseKeyValueLines(text);
  const libraries = {};
  for (const lib of FFMPEG_STATIC_LIBS) {
    libraries[lib] = fields[lib] || null;
  }

  return {
    version: fields["FFmpeg"] || null,
    source: fields["Source"] || null,
    sha256: fields["SHA-256"] ? fields["SHA-256"].toLowerCase() : null,
    license: fields["License"] || null,
    libraries,
    raw: fields,
  };
}

/**
 * Parse `app/resources-libmpv/PROVENANCE.txt`.
 */
export function parseLibmpvProvenance(text) {
  const { fields } = parseKeyValueLines(text);
  const runtime = fields["Windows development runtime"] || null;
  const asset = fields["Asset"] || null;
  const source = fields["Source"] || null;
  const mpvSource = fields["mpv source"] || null;

  let tag = null;
  const sourceTagMatch = source && /\/releases\/tag\/([^/?#\s]+)/.exec(source);
  if (sourceTagMatch) {
    tag = sourceTagMatch[1];
  } else if (runtime) {
    const runtimeMatch = /\brelease\s+([0-9A-Za-z._-]+)\b/.exec(runtime);
    if (runtimeMatch) tag = runtimeMatch[1];
  }
  if (!tag && asset) {
    const assetTagMatch = /^mpv-dev-x86_64-(?:v3-)?(\d{8})-/.exec(asset);
    if (assetTagMatch) tag = assetTagMatch[1];
  }

  let mpvCommit = null;
  const mpvSourceMatch = mpvSource && /\/tree\/([0-9a-f]+)/i.exec(mpvSource);
  if (mpvSourceMatch) {
    mpvCommit = mpvSourceMatch[1].toLowerCase();
  } else if (asset) {
    const assetCommitMatch = /-git-([0-9a-f]+)\.7z$/i.exec(asset);
    if (assetCommitMatch) mpvCommit = assetCommitMatch[1].toLowerCase();
  }

  return {
    runtime,
    tag,
    asset,
    source,
    mpvSource,
    mpvCommit,
    sha256: fields["SHA-256"] ? fields["SHA-256"].toLowerCase() : null,
    raw: fields,
  };
}

function readShellVar(text, name) {
  const match = new RegExp(`^\\s*${name}=(?:"([^"]*)"|'([^']*)'|([^\\s#]+))`, "m").exec(text);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

/**
 * Extract pinned FFmpeg version, download URL, SHA-256, and license from
 * `app/scripts/build-windows-ffmpeg.sh`.
 */
export function parsePinnedFfmpegFromBuildScript(text) {
  const version = readShellVar(text, "FFMPEG_VERSION");
  if (!version) {
    throw new Error("Could not find FFMPEG_VERSION in build-windows-ffmpeg.sh");
  }

  const rawTarball = readShellVar(text, "FFMPEG_TARBALL") || `ffmpeg-${version}.tar.xz`;
  const tarball = rawTarball.replace(/\$\{FFMPEG_VERSION\}|\$FFMPEG_VERSION/g, version);

  const rawUrl = readShellVar(text, "FFMPEG_URL") || `https://ffmpeg.org/releases/${tarball}`;
  const url = rawUrl
    .replace(/\$\{FFMPEG_TARBALL\}|\$FFMPEG_TARBALL/g, tarball)
    .replace(/\$\{FFMPEG_VERSION\}|\$FFMPEG_VERSION/g, version);

  const sha256Raw = readShellVar(text, "FFMPEG_SHA256");
  if (!sha256Raw || !/^[0-9a-f]{64}$/i.test(sha256Raw)) {
    throw new Error("Could not find a valid 64-hex FFMPEG_SHA256 in build-windows-ffmpeg.sh");
  }

  const licenseMatch = /License:\s*([A-Za-z0-9._+-]+)/.exec(text);

  return {
    version,
    tarball,
    url,
    sha256: sha256Raw.toLowerCase(),
    license: licenseMatch ? licenseMatch[1] : null,
  };
}

/**
 * Extract the pinned mpv source release (macOS Lumex Player) from
 * `app/scripts/build-mac-libmpv.sh`.
 */
export function parsePinnedMpvFromBuildScript(text) {
  const version = readShellVar(text, "MPV_VERSION");
  const sha256 = readShellVar(text, "MPV_SHA256");
  if (!version || !parseFfmpegVersion(version)) {
    throw new Error("Could not find a valid MPV_VERSION in build-mac-libmpv.sh");
  }
  if (!sha256 || !/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new Error("Could not find a valid 64-hex MPV_SHA256 in build-mac-libmpv.sh");
  }
  return {
    version,
    url: `https://github.com/mpv-player/mpv/archive/refs/tags/v${version}.tar.gz`,
    sha256: sha256.toLowerCase(),
  };
}

/**
 * Libraries built from pinned sources into the macOS player (libmpv) that parse
 * movie-supplied data. Each one names the shell variables holding its pin, the
 * build script they live in, and where to look for upstream releases.
 *
 * `upstream.kind`:
 * - `github-release`: GitHub's latest-release endpoint (drafts and prereleases excluded).
 * - `gitlab-tags`: a GitLab tags list; the highest tag matching `tagPattern` wins,
 *   so release candidates and other non-release tags are ignored.
 */
export const MAC_PLAYER_LIBRARIES = [
  {
    id: "dav1d",
    name: "dav1d",
    varPrefix: "DAV1D",
    script: "build-mac-ffmpeg.sh",
    upstream: {
      kind: "gitlab-tags",
      url: "https://code.videolan.org/api/v4/projects/videolan%2Fdav1d/repository/tags?per_page=100",
      tagPattern: /^(\d+)\.(\d+)\.(\d+)$/,
      releaseUrl: (version) => `https://code.videolan.org/videolan/dav1d/-/tags/${version}`,
    },
  },
  {
    id: "libass",
    name: "libass",
    varPrefix: "LIBASS",
    script: "build-mac-libmpv.sh",
    upstream: {
      kind: "github-release",
      url: "https://api.github.com/repos/libass/libass/releases/latest",
      tagPattern: /^(\d+)\.(\d+)\.(\d+)$/,
    },
  },
  {
    id: "freetype",
    name: "FreeType",
    varPrefix: "FREETYPE",
    script: "build-mac-libmpv.sh",
    upstream: {
      kind: "gitlab-tags",
      url: "https://gitlab.freedesktop.org/api/v4/projects/freetype%2Ffreetype/repository/tags?per_page=100",
      tagPattern: /^VER-(\d+)-(\d+)-(\d+)$/,
      releaseUrl: (version) =>
        `https://gitlab.freedesktop.org/freetype/freetype/-/tags/VER-${version.replace(/\./g, "-")}`,
    },
  },
  {
    id: "harfbuzz",
    name: "HarfBuzz",
    varPrefix: "HARFBUZZ",
    script: "build-mac-libmpv.sh",
    upstream: {
      kind: "github-release",
      url: "https://api.github.com/repos/harfbuzz/harfbuzz/releases/latest",
      tagPattern: /^(\d+)\.(\d+)\.(\d+)$/,
    },
  },
  {
    id: "fribidi",
    name: "FriBidi",
    varPrefix: "FRIBIDI",
    script: "build-mac-libmpv.sh",
    upstream: {
      kind: "github-release",
      url: "https://api.github.com/repos/fribidi/fribidi/releases/latest",
      tagPattern: /^v(\d+)\.(\d+)\.(\d+)$/,
    },
  },
  {
    id: "libunibreak",
    name: "libunibreak",
    varPrefix: "LIBUNIBREAK",
    script: "build-mac-libmpv.sh",
    upstream: {
      kind: "github-release",
      url: "https://api.github.com/repos/adah1972/libunibreak/releases/latest",
      tagPattern: /^libunibreak_(\d+)_(\d+)(?:_(\d+))?$/,
    },
  },
  {
    id: "uchardet",
    name: "uchardet",
    varPrefix: "UCHARDET",
    script: "build-mac-libmpv.sh",
    upstream: {
      kind: "gitlab-tags",
      url: "https://gitlab.freedesktop.org/api/v4/projects/uchardet%2Fuchardet/repository/tags?per_page=100",
      tagPattern: /^v(\d+)\.(\d+)\.(\d+)$/,
      releaseUrl: (version) => `https://gitlab.freedesktop.org/uchardet/uchardet/-/tags/v${version}`,
    },
  },
];

/**
 * Extract the pinned version and SHA-256 of each `MAC_PLAYER_LIBRARIES` entry.
 * `scriptTexts` maps a build script's file name to its contents.
 */
export function parsePinnedMacPlayerLibraries(scriptTexts) {
  return MAC_PLAYER_LIBRARIES.map((lib) => {
    const text = scriptTexts[lib.script];
    if (typeof text !== "string") {
      throw new Error(`Missing ${lib.script} for the ${lib.name} pin`);
    }
    const version = readShellVar(text, `${lib.varPrefix}_VERSION`);
    const sha256 = readShellVar(text, `${lib.varPrefix}_SHA256`);
    if (!version || !parseFfmpegVersion(version)) {
      throw new Error(`Could not find a valid ${lib.varPrefix}_VERSION in ${lib.script}`);
    }
    if (!sha256 || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new Error(`Could not find a valid 64-hex ${lib.varPrefix}_SHA256 in ${lib.script}`);
    }
    return {
      id: lib.id,
      name: lib.name,
      version,
      sha256: sha256.toLowerCase(),
      script: lib.script,
      varPrefix: lib.varPrefix,
    };
  });
}

function versionFromTag(lib, tag) {
  const match = lib.upstream.tagPattern.exec(String(tag ?? "").trim());
  if (!match) return null;
  return [match[1], match[2], match[3] ?? "0"].map(Number).join(".");
}

/**
 * Pick the latest stable release of a `MAC_PLAYER_LIBRARIES` entry from its
 * upstream payload (a GitHub release object or a GitLab tag list).
 * Returns null when no tag matches the library's release pattern.
 */
export function selectLatestLibraryRelease(libOrId, payload) {
  const lib =
    typeof libOrId === "string" ? MAC_PLAYER_LIBRARIES.find((l) => l.id === libOrId) : libOrId;
  if (!lib) throw new Error(`Unknown macOS player library: ${libOrId}`);

  if (lib.upstream.kind === "github-release") {
    if (!payload || typeof payload !== "object" || !payload.tag_name) {
      throw new Error(`Invalid ${lib.name} release payload`);
    }
    const version = versionFromTag(lib, payload.tag_name);
    if (!version) return null;
    return { tag: payload.tag_name, version, url: payload.html_url || null };
  }

  if (!Array.isArray(payload)) {
    throw new Error(`Expected a tag list for ${lib.name}`);
  }
  let best = null;
  for (const item of payload) {
    const tag = typeof item === "string" ? item : item?.name;
    const version = versionFromTag(lib, tag);
    if (version && (!best || compareSemver(best.version, version) < 0)) {
      best = { tag, version };
    }
  }
  if (!best) return null;
  return { ...best, url: lib.upstream.releaseUrl ? lib.upstream.releaseUrl(best.version) : null };
}

/**
 * Extract pinned Windows libmpv release tag, asset, download URL, mpv commit,
 * and SHA-256 from `.github/workflows/release.yml`.
 */
export function parsePinnedLibmpvFromReleaseWorkflow(text) {
  const urlRegex =
    /https:\/\/github\.com\/shinchiro\/mpv-winbuild-cmake\/releases\/download\/([^/\s'"]+)\/([^/\s'"]+\.7z)/;
  const urlMatch = urlRegex.exec(text);
  if (!urlMatch) {
    throw new Error("Could not find shinchiro/mpv-winbuild-cmake download URL in release.yml");
  }

  const [url, tag, asset] = urlMatch;
  // Anchor SHA-256 search right after the libmpv download URL so we don't match
  // earlier test-binary SHA-256 pins in the same workflow.
  const afterUrl = text.slice(urlMatch.index + url.length, urlMatch.index + url.length + 500);
  const shaMatch = /\$expected\s*=\s*['"]([0-9a-f]{64})['"]/i.exec(afterUrl);
  if (!shaMatch) {
    throw new Error("Could not find libmpv SHA-256 pin near shinchiro download URL in release.yml");
  }

  const commitMatch = /-git-([0-9a-f]+)\.7z$/i.exec(asset);
  const mpvCommit = commitMatch ? commitMatch[1].toLowerCase() : null;

  return {
    tag,
    asset,
    url,
    source: `https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/${tag}`,
    mpvSource: mpvCommit ? `https://github.com/mpv-player/mpv/tree/${mpvCommit}` : null,
    mpvCommit,
    sha256: shaMatch[1].toLowerCase(),
  };
}

/**
 * Read pinned FFmpeg and libmpv versions from the repository scripts/workflows.
 */
export function readPinnedMediaVersions({
  repoRoot = DEFAULT_REPO_ROOT,
  ffmpegBuildScriptPath,
  releaseWorkflowPath,
  macLibmpvBuildScriptPath,
  macFfmpegBuildScriptPath,
} = {}) {
  const ffmpegPath =
    ffmpegBuildScriptPath || path.join(repoRoot, "app", "scripts", "build-windows-ffmpeg.sh");
  const workflowPath =
    releaseWorkflowPath || path.join(repoRoot, ".github", "workflows", "release.yml");

  const ffmpeg = parsePinnedFfmpegFromBuildScript(fs.readFileSync(ffmpegPath, "utf8"));
  const libmpv = parsePinnedLibmpvFromReleaseWorkflow(fs.readFileSync(workflowPath, "utf8"));
  const mpvPath =
    macLibmpvBuildScriptPath || path.join(repoRoot, "app", "scripts", "build-mac-libmpv.sh");
  const mpvScriptText = fs.readFileSync(mpvPath, "utf8");
  const macMpv = parsePinnedMpvFromBuildScript(mpvScriptText);
  const macFfmpegPath =
    macFfmpegBuildScriptPath || path.join(repoRoot, "app", "scripts", "build-mac-ffmpeg.sh");
  const macLibraries = parsePinnedMacPlayerLibraries({
    "build-mac-libmpv.sh": mpvScriptText,
    "build-mac-ffmpeg.sh": fs.readFileSync(macFfmpegPath, "utf8"),
  });
  // hls.js parses the media playlists and fMP4 segments inside the Web Share player page.
  const appPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, "app", "package.json"), "utf8"));
  const hlsJs = { version: appPackage.dependencies["hls.js"] };
  return { ffmpeg, libmpv, macMpv, macLibraries, hlsJs };
}

/**
 * Format a clean Markdown release-notes section documenting bundled Windows
 * FFmpeg and libmpv versions.
 */
export function formatMediaProvenanceNotes({ ffmpegProvenance, libmpvProvenance }) {
  const ffmpeg =
    typeof ffmpegProvenance === "string"
      ? parseFfmpegProvenance(ffmpegProvenance)
      : ffmpegProvenance;
  const libmpv =
    typeof libmpvProvenance === "string"
      ? parseLibmpvProvenance(libmpvProvenance)
      : libmpvProvenance;

  if (!ffmpeg || !ffmpeg.version) {
    throw new Error("ffmpegProvenance with a valid version is required");
  }
  if (!libmpv || !libmpv.tag) {
    throw new Error("libmpvProvenance with a valid release tag is required");
  }

  const licensePart = ffmpeg.license ? ` (\`${ffmpeg.license}\`)` : "";
  const libEntries = [];
  if (ffmpeg.libraries && typeof ffmpeg.libraries === "object") {
    for (const lib of FFMPEG_STATIC_LIBS) {
      if (ffmpeg.libraries[lib]) {
        libEntries.push(`\`${lib}\` \`${ffmpeg.libraries[lib]}\``);
      }
    }
  }
  const libsPart = libEntries.length > 0 ? ` — static libraries: ${libEntries.join(", ")}` : "";

  const libmpvDetails = [];
  if (libmpv.asset) libmpvDetails.push(`\`${libmpv.asset}\``);
  if (libmpv.mpvCommit) libmpvDetails.push(`mpv commit \`${libmpv.mpvCommit}\``);
  const libmpvDetailsPart = libmpvDetails.length > 0 ? ` (${libmpvDetails.join(", ")})` : "";

  return [
    "## Bundled Windows media binaries",
    "",
    `- **FFmpeg:** \`${ffmpeg.version}\`${licensePart}${libsPart}`,
    `- **libmpv:** \`shinchiro/mpv-winbuild-cmake\` release \`${libmpv.tag}\`${libmpvDetailsPart}`,
    "",
    "Full source URLs and SHA-256 digests are recorded in `FFMPEG-PROVENANCE.txt` and `PROVENANCE.txt`.",
    "",
  ].join("\n");
}

/**
 * Parse a stable FFmpeg release version or tag (`9.1`, `9.1.1`, `n10.0`).
 * Returns null for `-dev`, `-rc`, or non-release tags.
 */
export function parseFfmpegVersion(input, { requireNPrefix = false } = {}) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  const pattern = requireNPrefix
    ? /^n(\d+)\.(\d+)(?:\.(\d+))?$/
    : /^n?(\d+)\.(\d+)(?:\.(\d+))?$/;
  const match = pattern.exec(trimmed);
  if (!match) return null;

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  const version = match[3] !== undefined ? `${major}.${minor}.${patch}` : `${major}.${minor}`;

  return {
    raw: trimmed,
    version,
    parts: [major, minor, patch],
  };
}

/**
 * Compare two FFmpeg semver strings (e.g. `9.1`, `9.1.1`, `10.0`).
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareSemver(a, b) {
  const pa = parseFfmpegVersion(String(a));
  const pb = parseFfmpegVersion(String(b));
  if (!pa) throw new Error(`Invalid FFmpeg version: ${a}`);
  if (!pb) throw new Error(`Invalid FFmpeg version: ${b}`);

  for (let i = 0; i < 3; i += 1) {
    if (pa.parts[i] !== pb.parts[i]) {
      return pa.parts[i] < pb.parts[i] ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Compare two date-based release tags (e.g. `20261111` vs `20261204`).
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareDateTag(a, b) {
  const sa = String(a).trim();
  const sb = String(b).trim();
  if (sa === sb) return 0;

  const da = /^(\d{8})/.exec(sa);
  const db = /^(\d{8})/.exec(sb);
  if (da && db && da[1] !== db[1]) {
    return Number(da[1]) < Number(db[1]) ? -1 : 1;
  }
  return sa < sb ? -1 : 1;
}

/**
 * Select the highest stable `nX.Y` / `nX.Y.Z` release from FFmpeg GitHub tags,
 * ignoring `-dev` and non-release tags.
 */
export function selectLatestFfmpegTag(tags) {
  if (!Array.isArray(tags)) {
    throw new Error("Expected an array of FFmpeg tags");
  }

  let best = null;
  for (const item of tags) {
    const name = typeof item === "string" ? item : item?.name;
    const parsed = parseFfmpegVersion(name, { requireNPrefix: true });
    if (!parsed) continue;
    if (!best || compareSemver(best.version, parsed.version) < 0) {
      best = parsed;
    }
  }

  if (!best) return null;
  return {
    tag: best.raw,
    version: best.version,
    tarballUrl: `https://ffmpeg.org/releases/ffmpeg-${best.version}.tar.xz`,
  };
}

/**
 * Extract the latest release tag and matching baseline `mpv-dev-x86_64-*.7z`
 * asset (excluding `-v3-`) from a GitHub release payload for
 * `shinchiro/mpv-winbuild-cmake`.
 */
export function selectLibmpvRelease(releaseData) {
  if (!releaseData || typeof releaseData !== "object" || !releaseData.tag_name) {
    throw new Error("Invalid shinchiro/mpv-winbuild-cmake release payload");
  }

  const tag = String(releaseData.tag_name).trim();
  const assets = Array.isArray(releaseData.assets) ? releaseData.assets : [];

  const matchedAsset =
    assets.find((a) => /^mpv-dev-x86_64-\d{8}-git-[0-9a-f]+\.7z$/i.test(a?.name || "")) ||
    assets.find(
      (a) => /^mpv-dev-x86_64-(?!v3-).+\.7z$/i.test(a?.name || ""),
    ) ||
    null;

  const assetName = matchedAsset?.name || null;
  const commitMatch = assetName && /-git-([0-9a-f]+)\.7z$/i.exec(assetName);
  const mpvCommit = commitMatch ? commitMatch[1].toLowerCase() : null;

  let sha256 = null;
  if (typeof matchedAsset?.digest === "string" && /^sha256:[0-9a-f]{64}$/i.test(matchedAsset.digest)) {
    sha256 = matchedAsset.digest.slice("sha256:".length).toLowerCase();
  }

  return {
    tag,
    url:
      releaseData.html_url ||
      `https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/${tag}`,
    asset: assetName,
    downloadUrl: matchedAsset?.browser_download_url || null,
    mpvCommit,
    mpvSource: mpvCommit ? `https://github.com/mpv-player/mpv/tree/${mpvCommit}` : null,
    sha256,
  };
}

/**
 * Parse a stable `vX.Y.Z` release from the video-dev/hls.js latest-release payload.
 * Returns null when there is no payload or the tag is not a stable release.
 */
export function selectHlsJsRelease(releaseData) {
  const match = /^v(\d+\.\d+\.\d+)$/.exec(String(releaseData?.tag_name ?? "").trim());
  return match ? { version: match[1], url: releaseData.html_url || null } : null;
}

export function selectMpvRelease(releaseData) {
  if (!releaseData) return null;
  if (typeof releaseData !== "object" || !releaseData.tag_name) {
    throw new Error("Invalid mpv-player/mpv release payload");
  }
  const tag = String(releaseData.tag_name).trim();
  const match = /^v(\d+\.\d+(?:\.\d+)?)$/.exec(tag);
  if (!match) return null;
  return {
    tag,
    version: match[1],
    url: releaseData.html_url || `https://github.com/mpv-player/mpv/releases/tag/${tag}`,
  };
}

function normalizeLatestFfmpeg(latestFfmpeg) {
  if (Array.isArray(latestFfmpeg)) {
    return selectLatestFfmpegTag(latestFfmpeg);
  }
  if (typeof latestFfmpeg === "string") {
    const parsed = parseFfmpegVersion(latestFfmpeg);
    if (!parsed) throw new Error(`Invalid latest FFmpeg version: ${latestFfmpeg}`);
    return {
      tag: parsed.raw.startsWith("n") ? parsed.raw : `n${parsed.version}`,
      version: parsed.version,
      tarballUrl: `https://ffmpeg.org/releases/ffmpeg-${parsed.version}.tar.xz`,
    };
  }
  if (latestFfmpeg && typeof latestFfmpeg === "object") {
    const rawVersion = latestFfmpeg.version || latestFfmpeg.tag;
    const parsed = parseFfmpegVersion(String(rawVersion));
    if (!parsed) throw new Error(`Invalid latest FFmpeg version: ${rawVersion}`);
    return {
      tag: latestFfmpeg.tag || `n${parsed.version}`,
      version: parsed.version,
      tarballUrl:
        latestFfmpeg.tarballUrl ||
        latestFfmpeg.url ||
        `https://ffmpeg.org/releases/ffmpeg-${parsed.version}.tar.xz`,
    };
  }
  return null;
}

function normalizeLatestLibmpv(latestLibmpv) {
  if (typeof latestLibmpv === "string") {
    return {
      tag: latestLibmpv.trim(),
      url: `https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/${latestLibmpv.trim()}`,
      asset: null,
      downloadUrl: null,
      mpvCommit: null,
      mpvSource: null,
      sha256: null,
    };
  }
  if (latestLibmpv && typeof latestLibmpv === "object") {
    if ("tag_name" in latestLibmpv) {
      return selectLibmpvRelease(latestLibmpv);
    }
    if (!latestLibmpv.tag) return null;
    return {
      tag: String(latestLibmpv.tag).trim(),
      url:
        latestLibmpv.url ||
        `https://github.com/shinchiro/mpv-winbuild-cmake/releases/tag/${latestLibmpv.tag}`,
      asset: latestLibmpv.asset || null,
      downloadUrl: latestLibmpv.downloadUrl || null,
      mpvCommit: latestLibmpv.mpvCommit || null,
      mpvSource: latestLibmpv.mpvSource || null,
      sha256: latestLibmpv.sha256 || null,
    };
  }
  return null;
}

/**
 * Compare pinned FFmpeg and libmpv versions against upstream releases.
 */
export function compareMediaVersions({
  pinned,
  latestFfmpeg,
  latestLibmpv,
  latestMpv,
  latestLibraries = {},
  latestHlsJs,
}) {
  if (!pinned?.ffmpeg?.version) {
    throw new Error("pinned.ffmpeg.version is required");
  }
  if (!pinned?.libmpv?.tag) {
    throw new Error("pinned.libmpv.tag is required");
  }

  const normalizedFfmpeg = normalizeLatestFfmpeg(latestFfmpeg);
  const normalizedLibmpv = normalizeLatestLibmpv(latestLibmpv);

  const ffmpegCmp = normalizedFfmpeg
    ? compareSemver(pinned.ffmpeg.version, normalizedFfmpeg.version)
    : null;
  const libmpvCmp = normalizedLibmpv
    ? compareDateTag(pinned.libmpv.tag, normalizedLibmpv.tag)
    : null;

  const ffmpegOutdated = ffmpegCmp !== null && ffmpegCmp < 0;
  const libmpvOutdated = libmpvCmp !== null && libmpvCmp < 0;

  // The macOS player's mpv source pin (optional so callers can check Windows only).
  let macMpv = null;
  if (pinned.macMpv?.version) {
    const latestVersion = latestMpv?.version ?? null;
    const cmp = latestVersion ? compareSemver(pinned.macMpv.version, latestVersion) : null;
    macMpv = {
      current: pinned.macMpv.version,
      latest: latestVersion,
      outdated: cmp !== null && cmp < 0,
      comparison: cmp,
      latestUrl: latestMpv?.url ?? null,
    };
  }

  // Libraries built into the macOS player. `latestLibraries[id]` is
  // `{ release }` from selectLatestLibraryRelease, or `{ error }` when the upstream
  // check failed; one unreachable host leaves that row unknown instead of
  // hiding the other results.
  const macLibraries = (pinned.macLibraries || []).map((lib) => {
    const entry = latestLibraries[lib.id] || {};
    const latest = entry.release?.version ?? null;
    const cmp = latest ? compareSemver(lib.version, latest) : null;
    return {
      id: lib.id,
      name: lib.name,
      script: lib.script,
      varPrefix: lib.varPrefix,
      current: lib.version,
      latest,
      outdated: cmp !== null && cmp < 0,
      comparison: cmp,
      latestUrl: entry.release?.url ?? null,
      error: entry.error ?? null,
    };
  });
  const checkErrors = macLibraries
    .filter((lib) => lib.error)
    .map((lib) => `${lib.name}: ${lib.error}`);

  // The Web Share player's hls.js (npm pin). `latestHlsJs` is `{ release }` or `{ error }`.
  let hlsJs = null;
  if (pinned.hlsJs?.version) {
    const latest = latestHlsJs?.release?.version ?? null;
    hlsJs = {
      current: pinned.hlsJs.version,
      latest,
      outdated: latest !== null && compareSemver(pinned.hlsJs.version, latest) < 0,
      latestUrl: latestHlsJs?.release?.url ?? null,
    };
    if (latestHlsJs?.error) checkErrors.push(`hls.js: ${latestHlsJs.error}`);
  }

  return {
    hasUpdates:
      ffmpegOutdated ||
      libmpvOutdated ||
      Boolean(macMpv?.outdated) ||
      Boolean(hlsJs?.outdated) ||
      macLibraries.some((lib) => lib.outdated),
    macMpv,
    macLibraries,
    hlsJs,
    checkErrors,
    ffmpeg: {
      current: pinned.ffmpeg.version,
      latest: normalizedFfmpeg?.version ?? null,
      outdated: ffmpegOutdated,
      comparison: ffmpegCmp,
      currentSha256: pinned.ffmpeg.sha256 ?? null,
      latestTag: normalizedFfmpeg?.tag ?? null,
      latestUrl: normalizedFfmpeg?.tarballUrl ?? null,
    },
    libmpv: {
      current: pinned.libmpv.tag,
      latest: normalizedLibmpv?.tag ?? null,
      outdated: libmpvOutdated,
      comparison: libmpvCmp,
      currentAsset: pinned.libmpv.asset ?? null,
      currentSha256: pinned.libmpv.sha256 ?? null,
      latestAsset: normalizedLibmpv?.asset ?? null,
      latestUrl: normalizedLibmpv?.downloadUrl ?? normalizedLibmpv?.url ?? null,
      latestReleaseUrl: normalizedLibmpv?.url ?? null,
      latestMpvCommit: normalizedLibmpv?.mpvCommit ?? null,
      latestSha256: normalizedLibmpv?.sha256 ?? null,
    },
  };
}

/**
 * Format a Markdown summary report for an upstream update check.
 */
export function formatUpdateReport(comparison, { checkedAt } = {}) {
  const ffmpegStatus = comparison.ffmpeg.outdated ? "Update available" : "Up to date";
  const libmpvStatus = comparison.libmpv.outdated ? "Update available" : "Up to date";

  const lines = [
    "## Media binary update check",
    "",
    "| Component | Pinned | Latest upstream | Status |",
    "| --- | --- | --- | --- |",
    `| FFmpeg | \`${comparison.ffmpeg.current}\` | \`${comparison.ffmpeg.latest || "unknown"}\` | ${ffmpegStatus} |`,
    `| libmpv (\`shinchiro/mpv-winbuild-cmake\`) | \`${comparison.libmpv.current}\` | \`${comparison.libmpv.latest || "unknown"}\` | ${libmpvStatus} |`,
  ];
  if (comparison.macMpv) {
    const status = comparison.macMpv.outdated ? "Update available" : "Up to date";
    lines.push(
      `| mpv (macOS player) | \`${comparison.macMpv.current}\` | \`${comparison.macMpv.latest || "unknown"}\` | ${status} |`,
    );
  }
  if (comparison.hlsJs) {
    const { current, latest, outdated } = comparison.hlsJs;
    const status = !latest ? "Check failed" : outdated ? "Update available" : "Up to date";
    lines.push(`| hls.js (Web Share player) | \`${current}\` | \`${latest || "unknown"}\` | ${status} |`);
  }
  for (const lib of comparison.macLibraries || []) {
    const status = lib.error ? "Check failed" : lib.outdated ? "Update available" : "Up to date";
    lines.push(
      `| ${lib.name} (macOS player) | \`${lib.current}\` | \`${lib.latest || "unknown"}\` | ${status} |`,
    );
  }
  lines.push("");

  if (comparison.hasUpdates) {
    lines.push("### Action items");
    lines.push("");
    if (comparison.ffmpeg.outdated) {
      lines.push(
        `- **FFmpeg ${comparison.ffmpeg.current} → ${comparison.ffmpeg.latest}**: download \`${comparison.ffmpeg.latestUrl}\`, verify its SHA-256, update \`FFMPEG_VERSION\` and \`FFMPEG_SHA256\` in \`app/scripts/build-windows-ffmpeg.sh\`, and rebuild/test.`,
      );
    }
    if (comparison.libmpv.outdated) {
      const assetNote = comparison.libmpv.latestAsset
        ? ` (\`${comparison.libmpv.latestAsset}\`)`
        : "";
      const linkNote = comparison.libmpv.latestUrl || comparison.libmpv.latestReleaseUrl || "";
      lines.push(
        `- **libmpv ${comparison.libmpv.current} → ${comparison.libmpv.latest}**${assetNote}: download ${linkNote ? `\`${linkNote}\`` : "the latest archive"}, verify its SHA-256, and update \`.github/workflows/release.yml\` (and local \`app/resources-libmpv/PROVENANCE.txt\`).`,
      );
    }
    if (comparison.macMpv?.outdated) {
      lines.push(
        `- **mpv ${comparison.macMpv.current} → ${comparison.macMpv.latest}** (macOS Lumex Player): download \`https://github.com/mpv-player/mpv/archive/refs/tags/v${comparison.macMpv.latest}.tar.gz\`, verify its SHA-256, update \`MPV_VERSION\` and \`MPV_SHA256\` in \`app/scripts/build-mac-libmpv.sh\`, and run \`npm run build:mac-libmpv\` and \`npm run test:mac-player\`.`,
      );
    }
    if (comparison.hlsJs?.outdated) {
      lines.push(
        `- **hls.js ${comparison.hlsJs.current} → ${comparison.hlsJs.latest}** (Web Share player): run \`npm install --save-exact hls.js@${comparison.hlsJs.latest}\` in \`app\`, then \`npm run test:sharing\`.`,
      );
    }
    for (const lib of comparison.macLibraries || []) {
      if (!lib.outdated) continue;
      const rebuild =
        lib.script === "build-mac-ffmpeg.sh"
          ? "`npm run build:mac-ffmpeg` and `npm run build:mac-libmpv` (both link it)"
          : "`npm run build:mac-libmpv`";
      const link = lib.latestUrl ? ` (${lib.latestUrl})` : "";
      lines.push(
        `- **${lib.name} ${lib.current} → ${lib.latest}**${link} (macOS Lumex Player): update \`${lib.varPrefix}_VERSION\` and \`${lib.varPrefix}_SHA256\` in \`app/scripts/${lib.script}\` after verifying the new archive's SHA-256, then run ${rebuild} and \`npm run test:mac-player\`.`,
      );
    }
    lines.push("");
  } else {
    lines.push("All pinned media binaries are up to date.");
    lines.push("");
  }

  if (comparison.checkErrors?.length) {
    lines.push("### Upstream checks that failed");
    lines.push("");
    for (const error of comparison.checkErrors) lines.push(`- ${error}`);
    lines.push("");
  }

  if (checkedAt) {
    lines.push(`_Checked at ${checkedAt}._`);
    lines.push("");
  }

  return lines.join("\n");
}

async function fetchJson(fetchImpl, url, headers) {
  const response = await fetchImpl(url, { headers });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  return response.json();
}

/**
 * Query upstream FFmpeg tags and `shinchiro/mpv-winbuild-cmake` latest release,
 * then compare against the versions pinned in the repository.
 */
export async function checkUpstreamMediaVersions({
  fetchImpl = globalThis.fetch,
  pinned,
  repoRoot = DEFAULT_REPO_ROOT,
  githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required");
  }

  const resolvedPinned = pinned || readPinnedMediaVersions({ repoRoot });
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "lumex-media-provenance-check",
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const [ffmpegTags, libmpvRelease, mpvRelease] = await Promise.all([
    fetchJson(fetchImpl, FFMPEG_TAGS_URL, headers),
    fetchJson(fetchImpl, LIBMPV_LATEST_RELEASE_URL, headers),
    resolvedPinned.macMpv ? fetchJson(fetchImpl, MPV_LATEST_RELEASE_URL, headers) : null,
  ]);

  const latestFfmpeg = selectLatestFfmpegTag(ffmpegTags);
  if (!latestFfmpeg) {
    throw new Error("Could not determine latest stable FFmpeg release from upstream tags");
  }
  const latestLibmpv = selectLibmpvRelease(libmpvRelease);
  const latestMpv = selectMpvRelease(mpvRelease);

  // The GitHub token goes only to api.github.com, never to GitLab hosts.
  const plainHeaders = { "User-Agent": headers["User-Agent"] };
  const latestLibraries = {};
  await Promise.all(
    (resolvedPinned.macLibraries || []).map(async (pin) => {
      const lib = MAC_PLAYER_LIBRARIES.find((l) => l.id === pin.id);
      if (!lib) {
        latestLibraries[pin.id] = { error: "no upstream source configured" };
        return;
      }
      const isGithub = new URL(lib.upstream.url).hostname === "api.github.com";
      try {
        const payload = await fetchJson(fetchImpl, lib.upstream.url, isGithub ? headers : plainHeaders);
        const release = selectLatestLibraryRelease(lib, payload);
        latestLibraries[pin.id] = release
          ? { release }
          : { error: "no stable release tag found upstream" };
      } catch (err) {
        latestLibraries[pin.id] = { error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  let latestHlsJs = null;
  if (resolvedPinned.hlsJs) {
    try {
      const release = selectHlsJsRelease(await fetchJson(fetchImpl, HLS_JS_LATEST_RELEASE_URL, headers));
      latestHlsJs = release ? { release } : { error: "no stable release tag found upstream" };
    } catch (err) {
      latestHlsJs = { error: err instanceof Error ? err.message : String(err) };
    }
  }

  const comparison = compareMediaVersions({
    pinned: resolvedPinned,
    latestHlsJs,
    latestFfmpeg,
    latestLibmpv,
    latestMpv,
    latestLibraries,
  });
  const checkedAt = new Date().toISOString();
  const markdown = formatUpdateReport(comparison, { checkedAt });

  return {
    checkedAt,
    pinned: resolvedPinned,
    latest: {
      ffmpeg: latestFfmpeg,
      libmpv: latestLibmpv,
      macMpv: latestMpv,
      macLibraries: latestLibraries,
    },
    hasUpdates: comparison.hasUpdates,
    checkErrors: comparison.checkErrors,
    ffmpeg: comparison.ffmpeg,
    libmpv: comparison.libmpv,
    macMpv: comparison.macMpv,
    macLibraries: comparison.macLibraries,
    hlsJs: comparison.hlsJs,
    markdown,
  };
}

const BOOLEAN_FLAGS = new Set([
  "format-release-notes",
  "check-updates",
  "json",
  "fail-on-outdated",
]);

const VALUE_FLAGS = new Set([
  "ffmpeg-provenance",
  "libmpv-provenance",
  "release-workflow",
  "out",
  "repo-root",
]);

function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token?.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      parsed[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for --${name}`);
      }
      parsed[name] = value;
      i += 1;
    } else {
      throw new Error(`Unknown flag: --${name}`);
    }
  }
  return parsed;
}

async function runCli(argv) {
  const args = parseCliArgs(argv);

  if (args["format-release-notes"] && args["check-updates"]) {
    throw new Error("Specify either --format-release-notes or --check-updates, not both");
  }

  if (args["format-release-notes"]) {
    if (!args["ffmpeg-provenance"]) {
      throw new Error("--ffmpeg-provenance <path> is required with --format-release-notes");
    }
    const ffmpegText = fs.readFileSync(args["ffmpeg-provenance"], "utf8");
    const ffmpegProvenance = parseFfmpegProvenance(ffmpegText);

    let libmpvProvenance;
    if (args["libmpv-provenance"]) {
      const libmpvText = fs.readFileSync(args["libmpv-provenance"], "utf8");
      libmpvProvenance = parseLibmpvProvenance(libmpvText);
    } else {
      const workflowPath =
        args["release-workflow"] ||
        path.join(args["repo-root"] || DEFAULT_REPO_ROOT, ".github", "workflows", "release.yml");
      libmpvProvenance = parsePinnedLibmpvFromReleaseWorkflow(
        fs.readFileSync(workflowPath, "utf8"),
      );
    }

    const markdown = formatMediaProvenanceNotes({ ffmpegProvenance, libmpvProvenance });
    if (args.out) {
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
      fs.writeFileSync(args.out, markdown, "utf8");
    } else {
      process.stdout.write(markdown);
    }
    return;
  }

  if (args["check-updates"]) {
    const result = await checkUpstreamMediaVersions({
      repoRoot: args["repo-root"] || DEFAULT_REPO_ROOT,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(result.markdown);
    }
    if (args["fail-on-outdated"] && result.hasUpdates) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(
    "Usage: media-provenance.mjs --format-release-notes --ffmpeg-provenance <path> [--libmpv-provenance <path>] [--out <path>] | --check-updates [--json] [--fail-on-outdated]",
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`[media-provenance] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
