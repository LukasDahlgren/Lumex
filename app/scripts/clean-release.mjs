import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

for (const dir of ["release", "dist"]) {
  rmSync(path.join(appRoot, dir), { recursive: true, force: true });
}
