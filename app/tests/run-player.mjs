import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-player-test-"));
try {
  execFileSync(process.execPath, [path.join(appRoot, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json", "--outDir", output], { cwd: appRoot, stdio: "inherit" });
  const windowsMpv = [path.join(appRoot, "resources-bin", "mpv.exe"), path.join(appRoot, "..", "mpv.exe")];
  const nativeMpv = process.env.LUMEX_TEST_MPV || (process.platform === "win32" ? windowsMpv.find(fs.existsSync) || "" : "");
  execFileSync(process.execPath, ["--test", "tests/native-mac-session.cjs", "tests/player-focus.cjs", "tests/player-overlay.cjs", "tests/playback-library-window.cjs", "tests/player-launch.cjs", "tests/player-native.cjs", "tests/playback-state.cjs", "tests/mini-player.cjs", "tests/hdr-playback.cjs", "tests/windows-media-broker.cjs", "tests/sidecar-subtitles.cjs"], {
    cwd: appRoot, stdio: "inherit", env: { ...process.env, LUMEX_TEST_DIST: output, LUMEX_TEST_MPV: nativeMpv, NODE_PATH: path.join(appRoot, "node_modules") },
  });
} finally {
  if (path.dirname(path.resolve(output)) !== path.resolve(os.tmpdir()) || !path.basename(output).startsWith("lumex-player-test-")) {
    throw new Error("Refusing cleanup outside the test directory");
  }
  fs.rmSync(output, { recursive: true, force: true });
}
