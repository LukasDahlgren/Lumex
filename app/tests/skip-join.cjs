// Compiles and runs tests/skip-join.c, the rules both native players use for quick repeated skips.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { findCompiler } = require("./helpers/c-compiler.cjs");

test("quick skips join into one seek to the final spot", (t) => {
  const compiler = findCompiler();
  if (!compiler) return t.skip("no C compiler");
  const [command, prefix, env] = compiler;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-skip-join-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, process.platform === "win32" ? "skip-join.exe" : "skip-join");
  execFileSync(command, [...prefix, "-Wall", "-Wextra", "-Werror", path.join(__dirname, "skip-join.c"), "-o", binary], { env, stdio: "pipe" });
  execFileSync(binary, { env, stdio: "pipe" });
});
