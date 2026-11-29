import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch-updater-test-"));
try {
  execFileSync(process.execPath, [path.join(appRoot, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json", "--outDir", output], { cwd: appRoot, stdio: "inherit" });
  execFileSync(process.execPath, ["--test", "tests/updater.cjs"], {
    cwd: appRoot, stdio: "inherit", env: { ...process.env, GWATCH_TEST_DIST: output },
  });
} finally {
  if (path.dirname(path.resolve(output)) !== path.resolve(os.tmpdir()) || !path.basename(output).startsWith("gwatch-updater-test-")) {
    throw new Error("Refusing cleanup outside the test directory");
  }
  fs.rmSync(output, { recursive: true, force: true });
}
