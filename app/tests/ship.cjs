const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${command} ${args.join(" ")}\n${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

for (const resume of [false, true]) {
  test(resume ? "ship resumes a bumped version without bumping again" : "ship preserves commit and tag messages with spaces", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwatch ship test "));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const repo = path.join(root, "repo with spaces");
    const app = path.join(repo, "app");
    const origin = path.join(root, "origin.git");
    fs.mkdirSync(path.join(app, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
    fs.mkdirSync(path.join(repo, "ui"));
    fs.copyFileSync(path.join(__dirname, "../scripts/ship.mjs"), path.join(app, "scripts/ship.mjs"));
    const pkg = {
      name: "ship-test", version: "1.0.2", private: true,
      scripts: { typecheck: "node --version", build: "node --version" },
    };
    const writePackage = () => fs.writeFileSync(path.join(app, "package.json"), JSON.stringify(pkg, null, 2));
    writePackage();
    fs.writeFileSync(path.join(repo, ".github/workflows/release.yml"), "fixture\n");
    for (const icon of ["icon.ico", "icon.png", "icon-mac.png"]) fs.writeFileSync(path.join(repo, "ui", icon), "fixture");
    run("git", ["init", "--initial-branch=main", repo], root);
    run("git", ["init", "--bare", origin], root);
    run("git", ["config", "user.name", "Ship Test"], repo);
    run("git", ["config", "user.email", "ship@example.invalid"], repo);
    run("git", ["config", "commit.gpgsign", "false"], repo);
    run("git", ["config", "tag.gpgsign", "false"], repo);
    run("git", ["remote", "add", "origin", origin], repo);
    run("git", ["add", "."], repo);
    run("git", ["commit", "-m", "initial fixture"], repo);
    if (resume) {
      pkg.version = "1.0.3";
      writePackage();
      run("git", ["add", "app/"], repo);
    }

    run(process.execPath, [path.join(app, "scripts/ship.mjs"), ...(resume ? ["--resume"] : [])], app);

    assert.equal(JSON.parse(fs.readFileSync(path.join(app, "package.json"))).version, "1.0.3");
    assert.equal(run("git", ["log", "-1", "--format=%s"], repo), "chore: release v1.0.3");
    assert.equal(run("git", ["for-each-ref", "--format=%(contents:subject)", "refs/tags/v1.0.3"], repo), "GWatch Desktop v1.0.3");
    assert.equal(run("git", ["--git-dir", origin, "rev-parse", "refs/heads/main"], root), run("git", ["rev-parse", "HEAD"], repo));
    assert.equal(run("git", ["--git-dir", origin, "tag", "--list"], root), "v1.0.3");
  });
}
