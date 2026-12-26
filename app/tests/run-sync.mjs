import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lumex-sync-test-")));
try {
  execFileSync(process.execPath, [path.join(appRoot, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json", "--outDir", output], { cwd: appRoot, stdio: "inherit" });
  const suites = ["local-library.cjs", "episodes.cjs", "cloud-sync.cjs", "explicit-sync.cjs", "transfer-sync.cjs", "remote-control.cjs", "media-cache.cjs", "folders.cjs", "discover-watchlist.cjs"]
    .map((name) => path.join("tests", name));
  execFileSync(process.execPath, ["--test", ...suites], {
    cwd: appRoot, stdio: "inherit", env: { ...process.env, LUMEX_TEST_DIST: output, NODE_PATH: path.join(appRoot, "node_modules") },
  });
} finally {
  // The path is created directly above by mkdtemp; no production files are removed.
  if (path.dirname(path.resolve(output)) !== fs.realpathSync(os.tmpdir()) || !path.basename(output).startsWith("lumex-sync-test-")) {
    throw new Error("Refusing cleanup outside the test directory");
  }
  fs.rmSync(output, { recursive: true, force: true });
}
