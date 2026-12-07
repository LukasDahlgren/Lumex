const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");

const dist = process.env.LUMEX_TEST_DIST || path.resolve(__dirname, "../dist");
const turn = () => new Promise(setImmediate);
async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Fixture condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fixture(t, options = {}) {
  const processes = [];
  const servers = [];
  const connections = new Set();
  const records = [];
  const saves = [];
  let bin = options.bin || "fixture-mpv.exe";
  const spawn = (_bin, args) => {
    const proc = new EventEmitter();
    Object.assign(proc, { pid: processes.length + 100, exitCode: null, signalCode: null, killed: false, args, commands: [], clients: new Set() });
    proc.unref = () => {};
    proc.kill = () => {
      proc.killed = true; proc.exitCode = 0;
      for (const client of proc.clients) client.destroy();
      proc.server?.close();
      proc.emit("exit", 0);
      return true;
    };
    processes.push(proc);
    setImmediate(() => {
      if (proc.killed) return;
      if (options.spawnError) { proc.emit("error", new Error("ENOENT")); return; }
      proc.emit("spawn");
      const socketPath = args.find((arg) => arg.startsWith("--input-ipc-server="))?.split("=").slice(1).join("=");
      if (!socketPath || options.noIpc) return;
      const server = net.createServer((client) => {
        connections.add(client); proc.clients.add(client);
        client.on("error", () => {});
        client.on("close", () => { connections.delete(client); proc.clients.delete(client); });
        let buffer = "";
        client.setEncoding("utf8");
        client.on("data", (chunk) => {
          buffer += chunk;
          let newline;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const request = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
            const command = request.command;
            proc.commands.push(command);
            if (command[0] === "loadfile" && options.stallLoad) continue;
            if (command[0] === "loadfile" && options.rejectLoad) {
              client.write(JSON.stringify({ request_id: request.request_id, error: "invalid parameter" }) + "\n");
              continue;
            }
            if (command[0] === "loadfile") {
              for (const observer of proc.clients) {
                observer.write('{"event":"file-loaded"}\n{"event":"property-change","name":"duration","data":300}\n{"event":"property-change","name":"playback-time","data":42}\n');
              }
            }
            // Split responses to exercise IPC framing, with an unrelated event first.
            const reply = JSON.stringify({ request_id: request.request_id, error: "success", data: true }) + "\n";
            if (request.request_id === undefined) { client.write(reply); continue; }
            client.write('null\n{"event":"idle"}\n' + reply.slice(0, 12));
            setImmediate(() => { if (!client.destroyed) client.write(reply.slice(12)); });
          }
        });
      });
      proc.server = server; servers.push(server);
      server.listen(socketPath);
    });
    return proc;
  };
  const filename = path.join(dist, "main/player.js");
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  const mocks = {
    "./windows-player": { usesWindowsPlayerSandbox: () => false },
    "node:fs": { ...fs, existsSync: (filename) => filename.endsWith("lumex-controls.lua") ? !!options.customControls : fs.existsSync(filename) },
    child_process: { spawn },
    "./config": { getResolvedBins: () => ({ mpv: bin }) },
    "./cloud-sync": {
      getProgress: () => options.previous || null,
      recordPlayback: (...args) => { records.push(args); return "session"; },
      savePlaybackProgress: (...args) => saves.push(args),
    },
  };
  instance.require = (request) => request in mocks ? mocks[request] : Module.prototype.require.call(instance, request);
  instance._compile(fs.readFileSync(filename, "utf8"), filename);
  const player = instance.exports;
  // Readiness can be detected through a second successful connection, without inspecting internals.
  const ready = async (proc) => {
    await until(() => proc.commands.some((c) => c[0] === "get_property"));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  t.after(async () => {
    player.stopAllPlayers();
    for (const proc of processes) if (!proc.killed && proc.exitCode === null) proc.kill();
    for (const client of connections) client.destroy();
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });
  return { player, processes, records, saves, ready, setBin: (value) => { bin = value; } };
}

test("starts no player until playback is requested", async (t) => {
  const f = fixture(t, { previous: { positionSec: 42, watched: false } });
  await turn();
  assert.equal(f.processes.length, 0);
  const result = await f.player.launchPlayer("http://fixture/movie", "movie", "Movie");
  assert.equal(result.ok, true);
  assert.equal(f.processes.length, 1);
  assert.ok(f.processes[0].args.includes("http://fixture/movie"));
  assert.ok(f.processes[0].args.includes("--start=32"), "resume starts 10 s before the saved point");
  assert.ok(f.processes[0].args.includes("--alang=en"));
  await f.ready(f.processes[0]);
  assert.equal(f.processes.length, 1, "no spare player is started");
});

test("reused player applies the next movie's audio language before loading", async (t) => {
  const f = fixture(t);
  const french = "http://127.0.0.1:41234/stream/token/french.mkv";
  const english = "http://127.0.0.1:41234/stream/token/english.mkv";
  assert.equal((await f.player.launchPlayer(french, "french", "French", undefined, 0, "fr")).ok, true);
  const proc = f.processes[0];
  assert.ok(proc.args.includes("--alang=fr"));
  await f.ready(proc);
  assert.equal((await f.player.launchPlayer(english, "english", "English")).ok, true);
  assert.equal(f.processes.length, 1);
  const load = proc.commands.findIndex((command) => command[0] === "loadfile" && command[1] === english);
  assert.deepEqual(proc.commands.slice(load - 2, load), [
    ["set_property", "options/alang", "en"],
    ["set_property", "options/aid", "auto"],
  ]);
});

test("a reused player gets no URL until the header check passes, and a play from the start does not seek", async (t) => {
  const f = fixture(t);
  const resumed = "http://127.0.0.1:41234/stream/token/resumed.mkv";
  const blocked = "http://127.0.0.1:41234/stream/token/blocked.mkv";
  assert.equal((await f.player.launchPlayer(resumed, "resumed", "Resumed", undefined, 120)).ok, true);
  const proc = f.processes[0];
  assert.ok(proc.args.includes("--start=120"));
  await f.ready(proc);
  const rejected = await f.player.launchPlayer(blocked, "blocked", "Blocked", undefined, 0, "en", [],
    Promise.reject(new Error("File blocked: invalid video header")));
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /File blocked/);
  assert.ok(!proc.commands.some((command) => command.includes(blocked)), "the blocked URL never reaches the player");
  assert.equal(f.processes.length, 1);
  assert.equal((await f.player.launchPlayer(blocked, "blocked", "Blocked", undefined, 0, "en", [], Promise.resolve())).ok, true);
  const load = proc.commands.findIndex((command) => command[0] === "loadfile" && command[1] === blocked);
  assert.ok(load > 0);
  assert.ok(proc.commands.slice(0, load).some((command) => command[1] === "options/start" && command[2] === "none"),
    "a play from the start clears the previous resume position instead of seeking to 0");
});

test("reports player spawn failure", async (t) => {
  const f = fixture(t, { spawnError: true });
  assert.equal((await f.player.launchPlayer("http://fixture/movie")).ok, false);
});

test("custom controls disable mpv's native seek bar", async (t) => {
  const f = fixture(t, { customControls: true });
  assert.equal((await f.player.launchPlayer("http://fixture/movie")).ok, true);
  const args = f.processes[0].args;
  assert.ok(args.includes("--osc=no"));
  assert.ok(args.includes("--osd-bar=no"));
  assert.ok(args.includes("--hwdec=auto-safe"));
  assert.ok(args.includes("--cache=yes"));
  assert.ok(args.includes("--cache-on-disk=no"));
  assert.ok(args.includes("--cache-secs=50"));
  assert.ok(args.includes("--demuxer-max-bytes=512MiB"));
  assert.ok(args.includes("--demuxer-max-back-bytes=192MiB"));
  assert.ok(args.includes("--demuxer-donate-buffer=no"));
  assert.ok(args.includes("--demuxer-readahead-secs=50"));
  assert.ok(args.includes("--demuxer-mkv-subtitle-preroll=yes"));
  assert.ok(args.includes("--demuxer-mkv-subtitle-preroll-secs=4"));
  assert.ok(args.includes("--sub-font=Inter"));
  assert.ok(args.some(arg => arg.startsWith("--sub-fonts-dir=") && arg.endsWith(path.join("assets", "fonts"))));
  assert.ok(args.some((arg) => arg.startsWith("--script=") && arg.endsWith("lumex-controls.lua")));

});


 test("external player restricts untrusted media while retaining bundled controls", async (t) => {
  const f = fixture(t, { customControls: true });
  assert.equal((await f.player.launchPlayer("http://fixture/movie")).ok, true);
  const args = f.processes[0].args;
  for (const option of ["config", "load-scripts", "ytdl", "access-references", "load-unsafe-playlists", "sub-auto", "audio-file-auto", "cover-art-auto"]) {
    assert.ok(args.includes(`--${option}=no`), option);
  }
  assert.ok(args.some(arg => arg.startsWith("--script=") && arg.endsWith("lumex-controls.lua")));
});
