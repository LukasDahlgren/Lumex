import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const srcDir = path.join(appRoot, "native", "mac-menu");
const outDir = path.join(appRoot, "assets", "mac-menu");
const outBinary = path.join(outDir, "lumex-mac-menu.node");
const hashFile = path.join(outDir, ".build-hash");

function menuInputHash() {
  const hash = createHash("sha256");
  const addFile = (file) => {
    hash.update(path.basename(file));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  };
  addFile(fileURLToPath(import.meta.url));
  for (const name of readdirSync(srcDir).sort()) {
    if (name.endsWith(".swift") || name.endsWith(".c") || name.endsWith(".h")) {
      addFile(path.join(srcDir, name));
    }
  }
  return hash.digest("hex");
}

export function buildMacMenu({ reuse = false } = {}) {
  if (process.platform !== "darwin") return false;
  if (process.arch !== "arm64") {
    throw new Error("macOS native menu addon supports Apple Silicon (arm64) only.");
  }

  const expectedHash = menuInputHash();
  if (reuse && existsSync(outBinary) && existsSync(hashFile)) {
    try {
      if (readFileSync(hashFile, "utf8").trim() === expectedHash) {
        return true;
      }
    } catch {
      // Rebuild on unreadable hash stamp.
    }
  }

  const swiftFiles = readdirSync(srcDir)
    .filter((name) => name.endsWith(".swift"))
    .sort()
    .map((name) => path.join(srcDir, name));
  const bridgeC = path.join(srcDir, "bridge.c");

  const stage = mkdtempSync(path.join(os.tmpdir(), "lumex-mac-menu-"));
  try {
    const bridgeObj = path.join(stage, "bridge.o");
    execFileSync("xcrun", [
      "clang",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-fstack-protector-strong",
      "-D_FORTIFY_SOURCE=2",
      "-target", "arm64-apple-macosx14.0",
      "-c", bridgeC,
      "-o", bridgeObj,
    ], { stdio: "inherit" });

    mkdirSync(outDir, { recursive: true });
    execFileSync("xcrun", [
      "swiftc",
      "-swift-version", "6",
      "-O",
      "-whole-module-optimization",
      "-parse-as-library",
      "-emit-library",
      "-target", "arm64-apple-macosx14.0",
      "-module-name", "LumexMacMenu",
      "-framework", "Cocoa",
      "-framework", "SwiftUI",
      "-Xlinker", "-install_name",
      "-Xlinker", "@loader_path/lumex-mac-menu.node",
      "-Xlinker", "-undefined",
      "-Xlinker", "dynamic_lookup",
      "-o", outBinary,
      bridgeObj,
      ...swiftFiles,
    ], { stdio: "inherit" });

    execFileSync("/usr/bin/codesign", [
      "--force",
      "--sign", "-",
      "--options", "runtime",
      outBinary,
    ], { stdio: "pipe" });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", outBinary], { stdio: "pipe" });

    writeFileSync(hashFile, `${expectedHash}\n`);
    console.log(`[mac-menu] Built ${path.relative(appRoot, outBinary)}`);
    return true;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reuse = process.argv.includes("--reuse");
  buildMacMenu({ reuse });
}
