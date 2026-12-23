const fs = require("node:fs");
const path = require("node:path");

/** [command, leading arguments, environment] for the C compiler the native players build with, or null. */
function findCompiler() {
  if (process.platform === "darwin") return ["xcrun", ["clang"], process.env];
  if (process.platform !== "win32") return null;
  const root = process.env.MSYS2_ROOT || path.join(process.env.SystemDrive || "C:", path.sep, "msys64");
  const bin = path.join(root, "clang64", "bin");
  const clang = path.join(bin, "clang.exe");
  return fs.existsSync(clang) ? [clang, [], { ...process.env, PATH: `${bin};${process.env.PATH}` }] : null;
}

module.exports = { findCompiler };
