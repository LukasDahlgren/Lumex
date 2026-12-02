import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const script =
  process.platform === "win32"
    ? path.join(__dirname, "update-win.mjs")
    : process.platform === "darwin"
      ? path.join(__dirname, "update-mac.mjs")
      : null;

if (!script) {
  console.error(`Unsupported platform for update: ${process.platform}`);
  process.exit(1);
}

const res = spawnSync(process.execPath, [script, ...process.argv.slice(2)], {
  stdio: "inherit",
});
process.exit(res.status ?? 0);
