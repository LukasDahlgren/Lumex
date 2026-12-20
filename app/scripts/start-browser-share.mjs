#!/usr/bin/env node
/**
 * Launch the installed Lumex desktop app silently in the tray with Browser access enabled
 * (`--browser-share`) and return immediately without opening the library window.
 *
 * For testing uncommitted source changes instead of the installed app, run `npm run dev:browser`.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BROWSER_SHARE_ARG = "--browser-share";

function findInstalledExecutable() {
  const override = (process.env.LUMEX_EXE || "").trim();
  if (override) {
    return fs.existsSync(override) ? override : null;
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const candidates = [
      path.join(localAppData, "Programs", "lumex", "Lumex.exe"),
      path.join(localAppData, "Programs", "Lumex", "Lumex.exe"),
      path.join(programFiles, "Lumex", "Lumex.exe"),
    ];
    return candidates.find((p) => fs.existsSync(p)) || null;
  }

  if (process.platform === "darwin") {
    const candidates = [
      "/Applications/Lumex.app",
      path.join(os.homedir(), "Applications", "Lumex.app"),
    ];
    return candidates.find((p) => fs.existsSync(p)) || null;
  }

  return null;
}

const installed = findInstalledExecutable();
if (!installed) {
  console.error(
    "Could not find an installed Lumex app. Install Lumex (or set LUMEX_EXE), or run `npm run dev:browser` to launch from source.",
  );
  process.exit(1);
}

if (process.platform === "darwin") {
  const child = spawn("open", ["-gj", "-a", installed, "--args", BROWSER_SHARE_ARG], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  console.log(`Started Lumex in background with Browser access (${installed}).`);
} else {
  const child = spawn(installed, [BROWSER_SHARE_ARG], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  console.log(`Started Lumex in background with Browser access (${installed}).`);
}
