#!/usr/bin/env node
// Setup commands. Secrets are read from stdin, never from argv.
//   set-password     read a password from stdin and replace the viewer password (ends all sessions and devices)
//   generate-secret  print a random 48-character secret for an edge, service or management key file
//   check-config     validate the environment without printing secrets
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ARGON2, loadConfig } from "./config.mjs";
import { DEVICES_FILE } from "./sessions.mjs";
import { PasswordStore, argon2Available } from "./password.mjs";
import { writeJsonFileAtomic } from "./state-file.mjs";

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      const chunks = [];
      stdin.on("data", (c) => chunks.push(c));
      stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "")));
      stdin.on("error", reject);
      return;
    }
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return resolve(value);
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          return reject(new Error("cancelled"));
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

function stateDirFromArgs(args) {
  const i = args.indexOf("--state-dir");
  const dir = i !== -1 ? args[i + 1] : process.env.LUMEX_GATEWAY_STATE_DIR;
  if (!dir || !path.isAbsolute(dir)) throw new Error("pass --state-dir <absolute path> or set LUMEX_GATEWAY_STATE_DIR");
  return dir;
}

async function main(argv) {
  const [command, ...args] = argv;
  if (command === "generate-secret") {
    process.stdout.write(`${crypto.randomBytes(36).toString("base64url")}\n`);
    return 0;
  }
  if (command === "check-config") {
    const config = loadConfig(process.env);
    process.stdout.write(`ok: hosts=${config.hosts.join(",")} port=${config.listenPort} backend=${config.backend.port} management=${config.managementPort} argon2=${argon2Available()}\n`);
    return argon2Available() ? 0 : 1;
  }
  if (command === "set-password") {
    if (!argon2Available()) throw new Error("this Node.js runtime lacks crypto.argon2");
    const stateDir = stateDirFromArgs(args);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const first = await readHidden("New viewer password: ");
    if (process.stdin.isTTY) {
      const again = await readHidden("Repeat password: ");
      if (again !== first) throw new Error("passwords do not match");
    }
    const store = new PasswordStore({ stateDir, params: DEFAULT_ARGON2 });
    let epoch;
    try {
      epoch = await store.set(first);
    } catch (err) {
      if (err && typeof err.code === "string") throw new Error(`password rejected (${err.code}); use 12+ characters, ideally a generated 20+ character password`);
      throw err;
    }
    // Forget every remembered device. A running gateway also notices the new epoch within one sweep.
    writeJsonFileAtomic(path.join(stateDir, DEVICES_FILE), { version: 1, epoch, devices: [] });
    process.stderr.write("Password updated. All browser sessions and remembered devices are signed out.\n");
    return 0;
  }
  process.stderr.write("usage: cli.mjs set-password [--state-dir DIR] | generate-secret | check-config\n");
  return 2;
}

main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
  process.stderr.write(`error: ${err && err.message ? err.message : "failed"}\n`);
  process.exit(1);
});
