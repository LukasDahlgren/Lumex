// app.js is split into plain scripts under src/renderer/app/ that index.html loads before it.
// Tests that evaluate or scan the renderer use these helpers so they see the same code the window does.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const rendererDir = path.resolve(__dirname, "../../src/renderer");

/** Absolute paths of the src/renderer/app/*.js scripts, in index.html load order. */
function appModulePaths() {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  return [...html.matchAll(/<script src="\.\/(app\/[\w-]+\.js)"/g)].map((match) => path.join(rendererDir, match[1]));
}

/** Runs every app module in a vm context, as index.html does before app.js. */
function loadAppModules(context) {
  for (const file of appModulePaths()) vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: file });
}

/** app.js and its modules as one string, for source scans (rendered ids, required strings). */
function appSource() {
  return [...appModulePaths(), path.join(rendererDir, "app.js")].map((file) => fs.readFileSync(file, "utf8")).join("\n");
}

/** One module's source, e.g. moduleSource("format.js"). */
function moduleSource(name) {
  return fs.readFileSync(path.join(rendererDir, "app", name), "utf8");
}

module.exports = { appModulePaths, loadAppModules, appSource, moduleSource };
