// `npm run test:server`: the sync server's tests against a throwaway PostgreSQL. uv fetches the pinned
// server packages and a self-contained PostgreSQL into its own cache; nothing is installed system-wide.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server");
if (spawnSync("uv", ["--version"], { stdio: "ignore" }).status !== 0) {
  console.warn("[test:server] SKIPPED: the sync server tests need uv (https://docs.astral.sh/uv/).");
  process.exit(0);
}
const result = spawnSync("uv", [
  // The newest Python that pgserver has builds for.
  "run", "--quiet", "--no-project", "--python", "3.12",
  "--with-requirements", path.join(serverRoot, "requirements.txt"), "--with", "pgserver==0.1.4",
  "python", path.join(serverRoot, "run_tests.py"),
], { cwd: serverRoot, stdio: "inherit" });
if (result.error) console.error(`[test:server] ${result.error.message}`);
process.exit(result.status ?? 1);
