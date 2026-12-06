const assert = require("node:assert/strict");
const { parseMacSandboxSpawn } = require("./helpers/mac-sandbox-spawn.cjs");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { spawn } = require("node:child_process");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const mpv = process.env.LUMEX_TEST_MPV;

test("native mpv starts on demand, resumes and reports EOF", {
  skip: !mpv && "Set LUMEX_TEST_MPV to run against a native mpv binary", timeout: 15000,
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-native-player-"));
  const wavPath = path.join(root, "silence.wav");
  const samples = 90 * 8000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
  fs.writeFileSync(wavPath, wav);
  const processes = [];
  const records = [];
  const logs = [];
  t.mock.method(console, "info", (message) => logs.push(message));
  const filename = path.join(dist, "main/player.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const mocks = {
    child_process: { spawn: (bin, args, options) => {
      // Exercise the real binary and IPC, while avoiding a window, sound or user configuration.
      let testArgs;
      if (process.platform === "darwin") {
        const mac = parseMacSandboxSpawn(bin, args);
        testArgs = [...mac.prefix, mac.bin, "--no-config", "--vo=null", "--ao=null", "--pause=yes", ...mac.workerArgs];
      } else {
        testArgs = ["--no-config", "--vo=null", "--ao=null", "--pause=yes", ...args];
      }
      const proc = spawn(bin, testArgs, options);
      processes.push({ proc, args, socketPath: args.find((arg) => arg.startsWith("--input-ipc-server="))?.slice("--input-ipc-server=".length) });
      return proc;
    } },
    "./config": { getResolvedBins: () => ({ mpv }) },
    "./windows-player": { usesWindowsPlayerSandbox: () => false },
    "./player-focus": { focusPlayerWindow() {} },
    "./playback-trace": { tracePlayback: (message) => logs.push(message) },
    "./cloud-sync": {
      getProgress: () => ({ positionSec: 12.5, watched: false }),
      recordPlayback: (...args) => { records.push(args); return "native-session"; },
      savePlaybackProgress: () => {},
    },
  };
  instance.require = (request) => request in mocks ? mocks[request] : Module.prototype.require.call(instance, request);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const player = instance.exports;
  const { sendMpvCommand } = require(path.join(dist, "main/mpv-command"));
  t.after(async () => {
    player.stopAllPlayers();
    await Promise.all(processes.map(({ proc }) => proc.exitCode !== null || proc.signalCode !== null
      ? Promise.resolve() : new Promise((resolve) => proc.once("exit", resolve))));
    const resolved = path.resolve(root);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("lumex-native-player-")) {
      throw new Error("Refusing cleanup outside native test directory");
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    for (const message of logs) t.diagnostic(message);
  });
  const until = async (condition) => {
    const deadline = Date.now() + 8000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`Native mpv condition timed out (${JSON.stringify(player.getActivePlayback())}, history count ${records.length}): ${logs.join("; ")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  assert.equal(processes.length, 0);
  const result = await player.launchPlayer(wavPath, "@local/native-test.wav", "Native test");
  assert.equal(result.ok, true);
  const spare = processes[0];
  // Saved at 12.5 s; resume rewinds 10 s.
  await until(() => records.length === 1 && Math.abs((player.getActivePlayback()[0]?.positionSec ?? 0) - 2.5) < 0.1);
  await until(() => player.getActivePlayback()[0]?.status === "paused");
  assert.equal(player.getActivePlayback()[0].durationSec, 90);
  await sendMpvCommand(spare.socketPath, ["seek", 89.99, "absolute+exact"]);
  await sendMpvCommand(spare.socketPath, ["set_property", "pause", false]);
  await until(() => player.getActivePlayback().length === 0);
  player.stopAllPlayers();
  assert.equal(player.hasActivePlayers(), false);
  assert.deepEqual(player.getActivePlayback(), []);
});
