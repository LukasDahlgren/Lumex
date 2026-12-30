import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const srcDir = path.join(appRoot, "native", "mac-player-host");
const outDir = path.join(appRoot, "assets", "mac-player-host");
const outBinary = path.join(outDir, "lumex-mac-player-host.node");
const hashFile = path.join(outDir, ".build-hash");

function hostInputHash() {
  const hash = createHash("sha256");
  const addFile = (file) => {
    hash.update(path.basename(file));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  };
  addFile(fileURLToPath(import.meta.url));
  addFile(path.join(appRoot, "native", "remote-connection.h"));
  addFile(path.join(appRoot, "native", "mac", "text-bounds.h"));
  for (const name of readdirSync(srcDir).sort()) {
    if (name.endsWith(".m") || name.endsWith(".c") || name.endsWith(".h")) {
      addFile(path.join(srcDir, name));
    }
  }
  return hash.digest("hex");
}

export function buildMacPlayerHost({ reuse = false } = {}) {
  if (process.platform !== "darwin") return false;
  if (process.arch !== "arm64") {
    throw new Error("macOS native player host addon supports Apple Silicon (arm64) only.");
  }

  const expectedHash = hostInputHash();
  if (reuse && existsSync(outBinary) && existsSync(hashFile)) {
    try {
      if (readFileSync(hashFile, "utf8").trim() === expectedHash) {
        return true;
      }
    } catch {
      // Rebuild on unreadable hash stamp.
    }
  }

  const bridgeC = path.join(srcDir, "bridge.c");
  const hostM = path.join(srcDir, "PlayerHostWindow.m");

  const stage = mkdtempSync(path.join(os.tmpdir(), "lumex-mac-player-host-"));
  try {
    const bridgeObj = path.join(stage, "bridge.o");
    const hostObj = path.join(stage, "PlayerHostWindow.o");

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

    execFileSync("xcrun", [
      "clang",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wno-unused-parameter",
      "-fobjc-arc",
      "-fblocks",
      "-fstack-protector-strong",
      "-D_FORTIFY_SOURCE=2",
      "-target", "arm64-apple-macosx14.0",
      "-c", hostM,
      "-o", hostObj,
    ], { stdio: "inherit" });

    mkdirSync(outDir, { recursive: true });
    execFileSync("xcrun", [
      "clang",
      "-bundle",
      "-target", "arm64-apple-macosx14.0",
      "-undefined", "dynamic_lookup",
      "-Wl,-install_name,@loader_path/lumex-mac-player-host.node",
      "-framework", "Cocoa",
      "-framework", "QuartzCore",
      "-framework", "AVFAudio",
      "-framework", "MediaPlayer",
      bridgeObj,
      hostObj,
      "-o", outBinary,
    ], { stdio: "inherit" });

    execFileSync("/usr/bin/codesign", [
      "--force",
      "--sign", "-",
      "--options", "runtime",
      outBinary,
    ], { stdio: "pipe" });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", outBinary], { stdio: "pipe" });

    writeFileSync(hashFile, `${expectedHash}\n`);
    console.log(`[mac-player-host] Built ${path.relative(appRoot, outBinary)}`);
    return true;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reuse = process.argv.includes("--reuse");
  buildMacPlayerHost({ reuse });
}
