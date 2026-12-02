import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Return the complete list of asset filenames required for a GitHub release.
 */
export function expectedReleaseAssets(version) {
  return [
    `GWatch-${version}-win-x64-setup.exe`,
    `GWatch-${version}-win-x64-setup.exe.blockmap`,
    `GWatch-${version}-win-x64-portable.exe`,
    "latest.yml",
    `GWatch-${version}-mac-arm64.dmg`,
    `GWatch-${version}-mac-arm64.dmg.blockmap`,
    `GWatch-${version}-mac-arm64.zip`,
    `GWatch-${version}-mac-arm64.zip.blockmap`,
    `GWatch-${version}-mac-x64.dmg`,
    `GWatch-${version}-mac-x64.dmg.blockmap`,
    `GWatch-${version}-mac-x64.zip`,
    `GWatch-${version}-mac-x64.zip.blockmap`,
    "latest-mac.yml",
  ];
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlValue(raw) {
  const value = unquoteYamlScalar(raw);
  if (/^\d+$/.test(value) && !raw.trim().startsWith("'") && !raw.trim().startsWith('"')) {
    return Number(value);
  }
  return value;
}

/**
 * Parse an electron-builder update manifest (latest.yml / latest-mac.yml).
 */
export function parseUpdateManifest(text) {
  const manifest = { files: [] };
  let inFiles = false;
  let currentFile = null;

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const isTopLevel = !/^\s/.test(rawLine);

    if (isTopLevel) {
      inFiles = false;
      currentFile = null;
      const sep = rawLine.indexOf(":");
      if (sep === -1) throw new Error(`Invalid manifest line: ${rawLine}`);
      const key = rawLine.slice(0, sep).trim();
      const rest = rawLine.slice(sep + 1).trim();
      if (key === "files") {
        inFiles = true;
      } else {
        manifest[key] = parseYamlValue(rest);
      }
      continue;
    }

    if (!inFiles) continue;
    const itemMatch = /^\s*-\s+([^:]+):(.*)$/.exec(rawLine);
    if (itemMatch) {
      currentFile = { [itemMatch[1].trim()]: parseYamlValue(itemMatch[2]) };
      manifest.files.push(currentFile);
      continue;
    }
    const propMatch = /^\s+([^:]+):(.*)$/.exec(rawLine);
    if (propMatch && currentFile) {
      currentFile[propMatch[1].trim()] = parseYamlValue(propMatch[2]);
    }
  }

  return manifest;
}

function formatYamlScalar(key, value) {
  if (typeof value === "number") return String(value);
  const str = String(value);
  if (key === "releaseDate") return `'${str.replace(/'/g, "''")}'`;
  return str;
}

/**
 * Serialize an electron-builder update manifest back to YAML.
 */
export function formatUpdateManifest(manifest) {
  const lines = [`version: ${manifest.version}`, "files:"];
  for (const file of manifest.files) {
    const entries = Object.entries(file);
    if (entries.length === 0) continue;
    const [firstKey, firstValue] = entries[0];
    lines.push(`  - ${firstKey}: ${formatYamlScalar(firstKey, firstValue)}`);
    for (const [key, value] of entries.slice(1)) {
      lines.push(`    ${key}: ${formatYamlScalar(key, value)}`);
    }
  }
  for (const key of ["path", "sha512", "releaseDate"]) {
    if (manifest[key] !== undefined) {
      lines.push(`${key}: ${formatYamlScalar(key, manifest[key])}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function sha512Base64(filePath) {
  const hash = crypto.createHash("sha512");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("base64");
}

function verifyManifestAgainstDir(manifest, dir, expectedVersion, label) {
  if (String(manifest.version) !== expectedVersion) {
    throw new Error(`${label} version ${manifest.version} does not match ${expectedVersion}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error(`${label} has no files entries`);
  }

  const byUrl = new Map();
  for (const entry of manifest.files) {
    if (!entry.url) throw new Error(`${label} has a file entry without url`);
    const filePath = path.join(dir, entry.url);
    if (!fs.existsSync(filePath)) throw new Error(`${label} references missing file: ${entry.url}`);
    const stat = fs.statSync(filePath);
    if (stat.size <= 0) throw new Error(`${label} file is empty: ${entry.url}`);
    if (entry.size !== undefined && Number(entry.size) !== stat.size) {
      throw new Error(`${label} size mismatch for ${entry.url}: ${entry.size} != ${stat.size}`);
    }
    if (entry.sha512) {
      const actualSha = sha512Base64(filePath);
      if (actualSha !== entry.sha512) {
        throw new Error(`${label} sha512 mismatch for ${entry.url}`);
      }
    }
    byUrl.set(entry.url, entry);
  }

  if (manifest.path) {
    const primary = byUrl.get(manifest.path);
    if (!primary) throw new Error(`${label} path ${manifest.path} is not listed in files`);
    if (manifest.sha512 && primary.sha512 && manifest.sha512 !== primary.sha512) {
      throw new Error(`${label} top-level sha512 does not match ${manifest.path}`);
    }
  }
}

/**
 * Merge macOS arm64 and x64 update manifests into a single latest-mac.yml payload.
 */
export function mergeMacUpdateManifests(arm64Manifest, x64Manifest, expectedVersion) {
  if (String(arm64Manifest.version) !== expectedVersion || String(x64Manifest.version) !== expectedVersion) {
    throw new Error(`Manifest version mismatch for ${expectedVersion}`);
  }

  const seen = new Set();
  const zips = [];
  const others = [];
  for (const entry of [...x64Manifest.files, ...arm64Manifest.files]) {
    if (!entry.url || seen.has(entry.url)) continue;
    seen.add(entry.url);
    if (entry.url.endsWith(".zip")) zips.push(entry);
    else others.push(entry);
  }

  const x64Zip = `GWatch-${expectedVersion}-mac-x64.zip`;
  const arm64Zip = `GWatch-${expectedVersion}-mac-arm64.zip`;
  for (const requiredZip of [x64Zip, arm64Zip]) {
    if (!seen.has(requiredZip)) {
      throw new Error(`Merged latest-mac.yml is missing required entry ${requiredZip}`);
    }
  }

  const primary = zips.find((entry) => entry.url === x64Zip) || zips[0];
  const dates = [x64Manifest.releaseDate, arm64Manifest.releaseDate].filter(Boolean).sort();
  return {
    version: expectedVersion,
    files: [...zips, ...others],
    path: primary.url,
    sha512: primary.sha512,
    releaseDate: dates[dates.length - 1] || new Date().toISOString(),
  };
}

function copyNonEmpty(srcDir, fileNames, outDir) {
  for (const name of fileNames) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) throw new Error(`Missing build artifact: ${src}`);
    if (fs.statSync(src).size <= 0) throw new Error(`Build artifact is empty: ${src}`);
    fs.copyFileSync(src, path.join(outDir, name));
  }
}

/**
 * Verify all platform artifacts, merge latest-mac.yml, and stage the final release files.
 */
export function prepareReleaseAssets({ version, winDir, macArm64Dir, macX64Dir, outDir }) {
  fs.mkdirSync(outDir, { recursive: true });

  const winAssets = [
    `GWatch-${version}-win-x64-setup.exe`,
    `GWatch-${version}-win-x64-setup.exe.blockmap`,
    `GWatch-${version}-win-x64-portable.exe`,
    "latest.yml",
  ];
  const macArm64Assets = [
    `GWatch-${version}-mac-arm64.dmg`,
    `GWatch-${version}-mac-arm64.dmg.blockmap`,
    `GWatch-${version}-mac-arm64.zip`,
    `GWatch-${version}-mac-arm64.zip.blockmap`,
  ];
  const macX64Assets = [
    `GWatch-${version}-mac-x64.dmg`,
    `GWatch-${version}-mac-x64.dmg.blockmap`,
    `GWatch-${version}-mac-x64.zip`,
    `GWatch-${version}-mac-x64.zip.blockmap`,
  ];

  const winManifest = parseUpdateManifest(fs.readFileSync(path.join(winDir, "latest.yml"), "utf8"));
  const arm64Manifest = parseUpdateManifest(fs.readFileSync(path.join(macArm64Dir, "latest-mac.yml"), "utf8"));
  const x64Manifest = parseUpdateManifest(fs.readFileSync(path.join(macX64Dir, "latest-mac.yml"), "utf8"));

  verifyManifestAgainstDir(winManifest, winDir, version, "latest.yml");
  verifyManifestAgainstDir(arm64Manifest, macArm64Dir, version, "arm64 latest-mac.yml");
  verifyManifestAgainstDir(x64Manifest, macX64Dir, version, "x64 latest-mac.yml");

  copyNonEmpty(winDir, winAssets, outDir);
  copyNonEmpty(macArm64Dir, macArm64Assets, outDir);
  copyNonEmpty(macX64Dir, macX64Assets, outDir);

  const mergedMac = mergeMacUpdateManifests(arm64Manifest, x64Manifest, version);
  const mergedPath = path.join(outDir, "latest-mac.yml");
  fs.writeFileSync(mergedPath, formatUpdateManifest(mergedMac), "utf8");
  verifyManifestAgainstDir(mergedMac, outDir, version, "merged latest-mac.yml");

  const expected = expectedReleaseAssets(version);
  for (const name of expected) {
    const filePath = path.join(outDir, name);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size <= 0) {
      throw new Error(`Staged release asset is missing or empty: ${name}`);
    }
  }
  return expected;
}

/**
 * Verify that an uploaded GitHub asset name list includes every expected release file.
 */
export function verifyUploadedAssetNames(assetNames, version) {
  const actual = new Set(assetNames);
  const missing = expectedReleaseAssets(version).filter((name) => !actual.has(name));
  if (missing.length > 0) {
    throw new Error(`GitHub release is missing expected assets: ${missing.join(", ")}`);
  }
}

function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      throw new Error(`Invalid argument pair near ${flag || "(end)"}`);
    }
    parsed[flag.slice(2)] = value;
  }
  return parsed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.version) throw new Error("--version is required");
  if (args["verify-github-assets"]) {
    const input = args["verify-github-assets"] === "-"
      ? fs.readFileSync(0, "utf8")
      : fs.readFileSync(args["verify-github-assets"], "utf8");
    const names = JSON.parse(input);
    verifyUploadedAssetNames(names, args.version);
    console.log(`[release] Verified all ${expectedReleaseAssets(args.version).length} GitHub assets for v${args.version}.`);
  } else {
    const prepared = prepareReleaseAssets({
      version: args.version,
      winDir: args["win-dir"],
      macArm64Dir: args["mac-arm64-dir"],
      macX64Dir: args["mac-x64-dir"],
      outDir: args["out-dir"],
    });
    console.log(`[release] Prepared and verified ${prepared.length} release assets for v${args.version}.`);
  }
}
