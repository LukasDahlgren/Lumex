const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Duplex } = require("node:stream");
const { EventEmitter } = require("node:events");

/**
 * An in-memory mpv JSON IPC endpoint. `onRequest(request, pipe)` answers with `pipe.reply` or
 * stays silent to stall the request. `pipe.send` writes events or raw text, so tests can split frames.
 */
function createMpvPipe(onRequest) {
  let buffer = "";
  const pipe = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const request = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        onRequest(request, pipe);
      }
      done();
    },
  });
  pipe.send = (value) => {
    if (!pipe.destroyed) pipe.push(typeof value === "string" ? value : JSON.stringify(value) + "\n");
  };
  pipe.reply = (request, data = true, error = "success") => pipe.send({ request_id: request.request_id, error, data });
  return pipe;
}

/**
 * A stand-in for `./windows-player` that runs player.ts's Windows path without the sandbox.
 * Each launch gets a real MpvInheritedIpc over an in-memory pipe. `onCommand(command, record, request)`
 * may answer a request itself and return true; otherwise every request succeeds with `true`.
 */
function fakeWindowsPlayer(dist, { onCommand, spawnError = false } = {}) {
  const { MpvInheritedIpc } = require(path.join(dist, "main/mpv-inherited-ipc.js"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-fake-player-"));
  const executable = path.join(root, "LumexPlayerPrototype.exe");
  const library = path.join(root, "libmpv-2.dll");
  fs.writeFileSync(executable, "");
  fs.writeFileSync(library, "");
  const players = [];
  const module = {
    usesWindowsPlayerSandbox: () => true,
    nativeWindowsPlayer: () => ({ executable, library }),
    launchWindowsPlayer(_bin, args) {
      const pid = 100 + players.length;
      const proc = new EventEmitter();
      const record = { proc, args, commands: [], pipe: null };
      const pipe = createMpvPipe((request) => {
        record.commands.push(request.command);
        if (onCommand?.(request.command, record, request)) return;
        pipe.reply(request);
      });
      record.pipe = pipe;
      record.event = (event) => pipe.send(event);
      Object.assign(proc, {
        pid, exitCode: null, signalCode: null, killed: false,
        unref() {},
        kill() {
          if (proc.exitCode !== null) return true;
          proc.killed = true;
          proc.exitCode = 0;
          pipe.destroy();
          proc.emit("exit", 0, null);
          return true;
        },
      });
      players.push(record);
      setImmediate(() => {
        if (proc.killed) return;
        if (spawnError) proc.emit("error", new Error("ENOENT"));
        else proc.emit("spawn");
      });
      const broker = {
        ready: Promise.resolve(),
        validate() {},
        select: (url) => url,
        addSubtitle: (url) => url,
        releaseSource() {},
        traceStats() {},
        onSourceRejected() {},
        close() {},
      };
      return { proc, ipc: new MpvInheritedIpc(pipe), broker, ready: Promise.resolve(), native: true, get pid() { return pid; } };
    },
  };
  const cleanup = () => {
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("lumex-fake-player-")) {
      throw new Error("Refusing cleanup outside the fake player directory");
    }
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { module, players, cleanup };
}

module.exports = { createMpvPipe, fakeWindowsPlayer };
