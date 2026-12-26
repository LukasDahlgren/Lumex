import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

// Without its input stamp the native Mac player is compiled again too.
for (const dir of ["release", "dist", "assets/mac-native/.inputs"]) {
  rmSync(path.join(appRoot, dir), { recursive: true, force: true });
}
