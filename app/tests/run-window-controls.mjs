import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";

const require = createRequire(import.meta.url);
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-window-ui-test-"));
try {
  const result = spawnSync(require("electron"), [path.join(appRoot, "tests/window-controls.cjs")], {
    cwd: appRoot, env: { ...env, GWATCH_WINDOW_TEST_ROOT: root }, windowsHide: true, stdio: "inherit", timeout: 45_000,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("gwatch-window-ui-test-")) {
    throw new Error("Refusing cleanup outside the UI test directory");
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
