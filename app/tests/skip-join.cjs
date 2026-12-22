// Compiles and runs tests/skip-join.c, the rules both native players use for quick repeated skips.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

function findCompiler() {
  if (process.platform === "darwin") return ["xcrun", ["clang"], process.env];
  if (process.platform !== "win32") return null;
  const root = process.env.MSYS2_ROOT || path.join(process.env.SystemDrive || "C:", path.sep, "msys64");
  const bin = path.join(root, "clang64", "bin");
  const clang = path.join(bin, "clang.exe");
  return fs.existsSync(clang) ? [clang, [], { ...process.env, PATH: `${bin};${process.env.PATH}` }] : null;
}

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
