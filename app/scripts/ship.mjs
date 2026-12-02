import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(appRoot, "..");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

const args = process.argv.slice(2);
const resume = args.includes("--resume");
const skipTests = args.includes("--skip-tests");
const bumps = args.filter((arg) => arg !== "--resume" && arg !== "--skip-tests");
const bump = (bumps[0] || "patch").trim();
if (bumps.length > 1 || !["patch", "minor", "major"].includes(bump) || (resume && bumps.length)) {
  console.error("Use: npm run ship -- [patch | minor | major | --resume] [--skip-tests]");
  process.exit(1);
}

function run(cmd, cmdArgs, cwd = appRoot) {
  let executable = cmd;
  let finalArgs = cmdArgs;
  if (process.platform === "win32" && cmd === npmCmd) {
    executable = process.env.ComSpec || "cmd.exe";
    finalArgs = ["/d", "/c", "npm", ...cmdArgs];
  }
  const res = spawnSync(executable, finalArgs, {
    cwd,
    stdio: "inherit",
  });
  if (res.error) console.error(`[ship] ${res.error.message}`);
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

console.log("[ship] Running typecheck & build...");
run(npmCmd, ["run", "typecheck"], appRoot);
run(npmCmd, ["run", "build"], appRoot);

const initialPkg = JSON.parse(readFileSync(path.join(appRoot, "package.json"), "utf-8"));
if (!skipTests) {
  const preflightScripts = ["test:local", "test:stream", "test:updater"].filter(
    (name) => Boolean(initialPkg.scripts?.[name]),
  );
  for (const scriptName of preflightScripts) {
    console.log(`[ship] Running ${scriptName}...`);
    run(npmCmd, ["run", scriptName], appRoot);
  }

  const releaseTests = ["release-assets.cjs", "mac-signature.cjs"]
    .map((file) => path.join("tests", file))
    .filter((rel) => existsSync(path.join(appRoot, rel)));
  if (releaseTests.length > 0) {
    console.log(`[ship] Running ${releaseTests.join(", ")}...`);
    run(process.execPath, ["--test", ...releaseTests], appRoot);
  }
}

if (resume) {
  console.log("[ship] Resuming with the current package version (no version bump)...");
} else {
  console.log(`[ship] Bumping version (${bump})...`);
  run(npmCmd, ["version", bump, "--no-git-tag-version"], appRoot);
}

const pkg = JSON.parse(readFileSync(path.join(appRoot, "package.json"), "utf-8"));
const tag = `v${pkg.version}`;

console.log(`[ship] Committing, tagging ${tag}, and pushing...`);
run(
  "git",
  ["add", "app/", ".github/workflows/release.yml", "ui/icon.ico", "ui/icon.png", "ui/icon-mac.png"],
  repoRoot,
);
run("git", ["commit", "-m", `chore: release ${tag}`], repoRoot);
run("git", ["tag", "-a", tag, "-m", `GWatch Desktop ${tag}`], repoRoot);
run("git", ["push", "origin", "main", "--follow-tags"], repoRoot);

let repoUrl = "https://github.com/LukasDahlgren/GWatch";
try {
  const remote = execFileSync("git", ["remote", "get-url", "origin"], {
    cwd: repoRoot,
    encoding: "utf-8",
  }).trim();
  if (remote.startsWith("https://")) {
    repoUrl = remote.replace(/\.git$/, "");
  }
} catch {
  // Keep default URL
}

console.log(`\n[ship] Shipped ${tag}!`);
console.log(`  Actions  : ${repoUrl}/actions`);
console.log(`  Releases : ${repoUrl}/releases`);
console.log("  Open GWatch in ~4 min and click the version pill to auto-update.");
