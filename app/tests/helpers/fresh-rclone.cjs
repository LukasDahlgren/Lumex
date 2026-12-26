const path = require("node:path");

/** Loads main/rclone.js with none of the state earlier tests left in its modules. */
function freshRclone(distMain) {
  forgetRclone(distMain);
  return require(path.join(distMain, "rclone.js"));
}

function forgetRclone(distMain) {
  const main = path.resolve(distMain);
  for (const file of Object.keys(require.cache)) {
    if (file === path.join(main, "rclone.js") || file.startsWith(path.join(main, "rclone") + path.sep)) delete require.cache[file];
  }
}

module.exports = { forgetRclone, freshRclone };
