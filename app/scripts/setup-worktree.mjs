// `npm run setup:worktree`: makes a new git worktree able to build and run every headless suite.
// Installs npm packages and copies the built media tools from the main checkout. Copies, never links,
// so a worktree can't change the main checkout's files.
import { execFileSync, spawnSync } from "node:child_process";
import { constants, cpSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: appRoot, encoding: "utf8" });
const mainApp = path.join(/^worktree (.+)$/m.exec(list)[1], "app");
if (path.resolve(mainApp) === appRoot) {
  console.error("[setup:worktree] This is the main checkout; run it from a worktree's app/ folder.");
  process.exit(1);
}

if (!existsSync(path.join(appRoot, "node_modules"))) {
  const installed = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: appRoot, stdio: "inherit", shell: process.platform === "win32" });
  if (installed.status !== 0) process.exit(installed.status || 1);
}
const folders = process.platform === "darwin"
  ? ["resources-bin", "resources-libmpv-mac"] : ["resources-bin", "resources-libmpv", "release-native"];
for (const name of folders) {
  const source = path.join(mainApp, name);
  const target = path.join(appRoot, name);
  if (existsSync(target)) {
    console.log(`[setup:worktree] Kept ${name}`);
  } else if (existsSync(source)) {
    // FICLONE shares the disk blocks where the file system can.
    cpSync(source, target, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    console.log(`[setup:worktree] Copied ${name}`);
  } else {
    console.warn(`[setup:worktree] MISSING in the main checkout: ${name}. Tests that need it will skip.`);
  }
}
