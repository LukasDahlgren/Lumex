import { rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const releaseDir = path.join(appRoot, "release");

rmSync(releaseDir, { recursive: true, force: true });
