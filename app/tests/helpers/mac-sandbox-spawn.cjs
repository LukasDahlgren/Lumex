"use strict";
const path = require("node:path");

/**
 * Decode a macOS worker spawn from wrapMacSandbox, whichever form it took:
 *   lumex-sandbox [limits] -p PROFILE -- BIN ARGS...   (launcher built)
 *   /usr/bin/sandbox-exec -p PROFILE BIN ARGS...        (source build fallback)
 *   /bin/sh -c 'ulimit ...' lumex-sandbox F T /usr/bin/sandbox-exec -p PROFILE BIN ARGS...
 * `prefix` is everything before BIN, so a test can splice extra worker args in.
 */
function parseMacSandboxSpawn(command, args) {
  if (path.basename(command) === "lumex-sandbox") {
    const sep = args.indexOf("--");
    if (sep < 0) throw new Error("lumex-sandbox spawn without --");
    const limits = {};
    let profile;
    for (let i = 0; i < sep; i += 2) {
      if (args[i] === "-p") profile = args[i + 1];
      else limits[args[i]] = args[i + 1];
    }
    return { form: "launcher", profile, limits, bin: args[sep + 1], workerArgs: args.slice(sep + 2), prefix: args.slice(0, sep + 1) };
  }
  let offset = 0;
  if (command === "/bin/sh") {
    offset = args.indexOf("/usr/bin/sandbox-exec");
    if (offset < 0) throw new Error("/bin/sh spawn without sandbox-exec");
    offset += 1;
  } else if (command !== "/usr/bin/sandbox-exec") {
    throw new Error(`Unexpected macOS worker command: ${command}`);
  }
  if (args[offset] !== "-p") throw new Error("sandbox-exec spawn without -p");
  return {
    form: command === "/bin/sh" ? "shell" : "sandbox-exec",
    profile: args[offset + 1],
    limits: {},
    bin: args[offset + 2],
    workerArgs: args.slice(offset + 3),
    prefix: args.slice(0, offset + 2),
  };
}

module.exports = { parseMacSandboxSpawn };
