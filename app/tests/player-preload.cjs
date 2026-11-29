const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");

const dist = process.env.GWATCH_TEST_DIST || path.resolve(__dirname, "../dist");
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
  let bin = options.bin || "mpv.exe";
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

test("hidden preload is reused once, resumes and records playback, and replenishes independently", { timeout: 10000 }, async (t) => {
  const f = fixture(t, { previous: { positionSec: 42, watched: false } });
  f.player.preloadPlayer(); f.player.preloadPlayer();
  assert.equal(f.processes.length, 1);
  const spare = f.processes[0];
  assert.ok(spare.args.includes("--idle=once"));
  assert.ok(spare.args.includes("--force-window=no"));
  assert.ok(!spare.args.includes("--"));
  assert.equal(f.player.hasActivePlayers(), false);
  assert.deepEqual(f.records, []);
  await f.ready(spare);
  let loaded = 0;
  const result = await f.player.launchPlayer("http://localhost/movie?x=a&y=b", "Film.mkv", "Film", () => loaded++);
  assert.equal(result.pid, spare.pid);
  assert.equal(result.ok, true);
  assert.equal(f.player.hasActivePlayers(), true);
  assert.deepEqual(spare.commands.filter((c) => ["set_property", "loadfile"].includes(c[0])), [
    ["set_property", "options/start", "42"], ["set_property", "ontop", true],
    ["set_property", "fullscreen", true],
    ["loadfile", "http://localhost/movie?x=a&y=b", "replace"],
  ]);
  assert.equal(f.processes.length, 2);
  await until(() => f.records.length === 1 && f.saves.length > 0);
  assert.equal(loaded, 1, "file-loaded and playback-time must only notify the window once");
  assert.deepEqual(f.records[0], ["Film.mkv", "Film", 42]);
  assert.equal(f.saves[0][2], 42);
  f.player.stopPlayerPreload();
  assert.equal(f.processes[1].killed, true);
  assert.equal(spare.killed, false, "app shutdown only stops the unused spare");
  spare.kill();
  assert.equal(f.player.hasActivePlayers(), false);
});

test("a dead spare falls back to a fresh process and prepares a replacement", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  f.player.preloadPlayer(); await f.ready(f.processes[0]);
  f.processes[0].kill();
  const result = await f.player.launchPlayer("C:/Movies/Film.mkv", "@local/Film.mkv");
  assert.equal(result.ok, true);
  assert.equal(result.pid, f.processes[1].pid);
  assert.ok(f.processes[1].args.includes("C:/Movies/Film.mkv"));
  assert.ok(f.processes[1].args.includes("--start=0"));
  assert.ok(f.processes[1].args.includes("--fullscreen"));
  assert.ok(f.processes[1].args.includes("--ontop"));
  assert.equal(f.processes.length, 3);
});

test("failed handoff kills only the claimed spare before cold fallback", { timeout: 10000 }, async (t) => {
  const f = fixture(t, { rejectLoad: true });
  f.player.preloadPlayer(); await f.ready(f.processes[0]);
  let loaded = 0;
  const result = await f.player.launchPlayer("Film.mkv", "Film.mkv", "Film", () => loaded++);
  assert.equal(result.ok, true);
  assert.equal(f.processes[0].killed, true);
  assert.equal(result.pid, f.processes[1].pid);
  assert.deepEqual(f.records, [], "a rejected load must not create history");
  assert.equal(loaded, 0, "a failed load must not minimize the app");
});

test("Play during preparation launches immediately without waiting for preload IPC", { timeout: 10000 }, async (t) => {
  const f = fixture(t, { noIpc: true });
  f.player.preloadPlayer();
  const result = await f.player.launchPlayer("Film.mkv", "Film.mkv");
  assert.equal(result.ok, true);
  assert.equal(result.pid, f.processes[1].pid);
  assert.equal(f.processes[0].killed, false);
});

test("a missing command acknowledgement times out and falls back", { timeout: 10000 }, async (t) => {
  const f = fixture(t, { stallLoad: true });
  f.player.preloadPlayer(); await f.ready(f.processes[0]);
  const result = await f.player.launchPlayer("Film.mkv", "Film.mkv");
  assert.equal(result.ok, true);
  assert.equal(f.processes[0].killed, true);
  assert.equal(result.pid, f.processes[1].pid);
  assert.deepEqual(f.records, []);
});

test("simultaneous Play requests claim different processes", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  f.player.preloadPlayer(); await f.ready(f.processes[0]);
  const [first, second] = await Promise.all([f.player.launchPlayer("First.mkv"), f.player.launchPlayer("Second.mkv")]);
  assert.equal(first.ok, true); assert.equal(second.ok, true);
  assert.notEqual(first.pid, second.pid);
  assert.equal(f.processes.filter((p) => p.args.includes("--idle=once") && p.commands.some((c) => c[0] === "loadfile")).length, 1);
});

test("GUI wrappers retain their normal launch behavior", { timeout: 10000 }, async (t) => {
  for (const bin of ["iina", "mpvnet.exe"]) {
    const f = fixture(t, { bin });
    f.player.preloadPlayer();
    assert.equal(f.processes.length, 0);
    assert.equal((await f.player.launchPlayer("Film.mkv", "Film.mkv")).ok, true);
    assert.equal(f.processes.length, 1);
  }
});

test("shutdown cancels preparation and prevents replenishment", { timeout: 10000 }, async (t) => {
  const f = fixture(t, { noIpc: true });
  f.player.preloadPlayer(); await turn();
  f.player.stopPlayerPreload();
  f.player.preloadPlayer();
  assert.equal(f.processes[0].killed, true);
  assert.equal(f.processes.length, 1);
  assert.equal(f.player.hasActivePlayers(), false);
});

test("missing binary and spawn errors are reported without unhandled errors", { timeout: 10000 }, async (t) => {
  const f = fixture(t, { spawnError: true });
  f.player.preloadPlayer(); await turn();
  assert.equal(f.player.hasActivePlayers(), false);
  assert.equal((await f.player.launchPlayer("Film.mkv")).ok, false);
  f.setBin(null);
  assert.match((await f.player.launchPlayer("Film.mkv")).error, /not found/);
});
