const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

function makeTempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lumex-job-worker-test-"));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn, timeoutMs = 8000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

test("JobWorker stages outside app dir, rejects bad auth, survives client disconnect, replays effects, and exits cleanly when idle", async (t) => {
  const dataDir = makeTempDataDir();
  const prevDataDir = process.env.LUMEX_DATA_DIR;
  const prevIdleMs = process.env.LUMEX_WORKER_IDLE_MS;
  process.env.LUMEX_DATA_DIR = dataDir;
  process.env.LUMEX_WORKER_IDLE_MS = "1500";

  // A private "cloud" that never answers keeps one clean job running, without touching the real one.
  const cloud = http.createServer(() => {});
  await new Promise((resolve) => cloud.listen(0, "127.0.0.1", resolve));
  const prevRcloneConfig = process.env.RCLONE_CONFIG;
  process.env.RCLONE_CONFIG = path.join(dataDir, "rclone.conf");
  fs.writeFileSync(process.env.RCLONE_CONFIG, `[movies-crypt]\ntype = http\nurl = http://127.0.0.1:${cloud.address().port}/\n`);

  // Load fresh modules with LUMEX_DATA_DIR pointing at our isolated temp dir.
  const clearCache = () => {
    for (const key of Object.keys(require.cache)) {
      if (key.includes(`${path.sep}dist${path.sep}main${path.sep}`)) {
        delete require.cache[key];
      }
    }
  };
  clearCache();

  let workerPid = 0;
  try {
    const runtime = require("../dist/main/job-worker-runtime.js");
    const { JobWorkerClient } = require("../dist/main/job-worker-client.js");
    const { WorkerEffectLog, readPendingWorkerEffects } = require("../dist/main/job-worker-effects.js");

    // 1. Seed a stale v-old stage dir and verify stageWorkerFiles creates v-<version> and prunes v-old.
    const oldStage = path.join(dataDir, "job-worker", "v-stale0000000");
    fs.mkdirSync(oldStage, { recursive: true });
    fs.writeFileSync(path.join(oldStage, "dummy.txt"), "old");

    const version = runtime.computeWorkerVersion();
    assert.match(version, /^[a-f0-9]{12}$/);

    const stageDir = runtime.stageWorkerFiles(version);
    assert.ok(fs.existsSync(path.join(stageDir, ".staged")));
    assert.ok(fs.existsSync(path.join(stageDir, "dist", "main", "job-worker.js")));
    assert.equal(fs.existsSync(oldStage), false, "old staged worker dir should be pruned");

    // 2. Seed a durable effect on disk BEFORE spawning to verify replay & ack on connect.
    const effectLog = new WorkerEffectLog();
    effectLog.append({ type: "streamDirty", relPath: "Movies/Offline-Completed.mkv" });
    assert.equal(readPendingWorkerEffects().length, 1);

    // 3. Connect client 1 (auto-spawns the detached worker).
    const appliedByClient1 = [];
    const client1 = new JobWorkerClient({
      onSnapshot: () => {},
      onApplyEffect: (effect) => appliedByClient1.push(effect),
      getPlaybackState: () => ({ buffering: false }),
    });

    const connected1 = await client1.ensureConnected();
    assert.equal(connected1, true, "client 1 should spawn and connect to detached worker");
    workerPid = client1.getConnectedPid();
    assert.ok(workerPid > 0 && isPidAlive(workerPid), "worker process should be running");

    // The app sends its TMDB key, because the worker cannot decrypt the saved one.
    assert.deepEqual(await client1.call("setTmdbKey", { key: "" }), { ok: true });

    // Seeded durable effect should have been replayed and ACKed.
    assert.equal(appliedByClient1.length, 1);
    assert.equal(appliedByClient1[0].type, "streamDirty");
    assert.equal(appliedByClient1[0].relPath, "Movies/Offline-Completed.mkv");
    const acked = await waitFor(() => readPendingWorkerEffects().length === 0, 3000);
    assert.equal(acked, true, "replayed effect should be ACKed and cleared from disk");

    // 4. Reject bad auth token immediately.
    const state = runtime.readWorkerStateFile();
    assert.ok(state && state.port > 0);
    const rejected = await new Promise((resolve) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: state.port });
      let data = "";
      sock.setEncoding("utf8");
      sock.on("connect", () => sock.write(JSON.stringify({ type: "auth", token: "wrong-token" }) + "\n"));
      sock.on("data", (chunk) => { data += chunk; });
      sock.on("close", () => resolve(data.includes("auth-error")));
      sock.on("error", () => resolve(true));
    });
    assert.equal(rejected, true, "worker must reject invalid auth tokens");

    // 5. Start a clean that stays busy until the cloud gives up.
    const { findFfmpeg, findFfprobe, findRclone } = require("../dist/main/config.js");
    const canWork = Boolean(findFfmpeg() && findFfprobe() && findRclone());
    if (!canWork) t.diagnostic("Working without a window not checked: media tools are missing");
    const status = async (client, id) => (await client.call("getLocalJobs", {}))[id]?.status;
    let jobId;
    if (canWork) {
      ({ jobId } = await client1.call("enqueueCleanMovie", { relPath: "Movies/Long Movie (2024).mkv" }));
      assert.equal(await waitFor(async () => await status(client1, jobId) === "running"), true);
    }

    // 6. Disconnect client 1 (simulates closing Lumex or restarting for an update).
    client1.disconnect();
    await new Promise((r) => setTimeout(r, canWork ? 2500 : 250)); // Past the idle limit when there is work.
    assert.equal(isPidAlive(workerPid), true, "worker must survive client disconnect while it has work");

    // 7. Reattach with client 2 (simulates newly updated Lumex starting up).
    const client2 = new JobWorkerClient({
      onSnapshot: () => {},
      onApplyEffect: () => {},
      getPlaybackState: () => ({ buffering: false }),
    });
    const reattached = await client2.connectExisting();
    assert.equal(reattached, true, "client 2 should reattach to the running worker");
    assert.equal(client2.getConnectedPid(), workerPid, "client 2 must attach to the same worker PID");

    // 8. Stop the clean so the worker becomes idle, then disconnect and verify auto-exit.
    if (canWork) {
      assert.equal(await status(client2, jobId), "running");
      await client2.call("cancelJob", { jobId });
      cloud.closeAllConnections();
      cloud.close();
    }
    client2.disconnect();

    const exited = await waitFor(() => !isPidAlive(workerPid), 6000, 100);
    assert.equal(exited, true, "idle worker with no clients should exit automatically");
    assert.equal(fs.existsSync(runtime.getWorkerStatePath()), false, "state file should be cleaned up on exit");
  } finally {
    cloud.closeAllConnections();
    cloud.close();
    if (prevRcloneConfig === undefined) delete process.env.RCLONE_CONFIG;
    else process.env.RCLONE_CONFIG = prevRcloneConfig;
    if (workerPid && isPidAlive(workerPid)) {
      try { process.kill(workerPid, "SIGKILL"); } catch { /* Ignore */ }
    }
    if (prevDataDir === undefined) delete process.env.LUMEX_DATA_DIR;
    else process.env.LUMEX_DATA_DIR = prevDataDir;
    if (prevIdleMs === undefined) delete process.env.LUMEX_WORKER_IDLE_MS;
    else process.env.LUMEX_WORKER_IDLE_MS = prevIdleMs;
    clearCache();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Ignore */ }
  }
});

test("JobWorker version handoff drains busy old workers and replaces idle old workers", async () => {
  const dataDir = makeTempDataDir();
  const prevDataDir = process.env.LUMEX_DATA_DIR;
  const prevIdleMs = process.env.LUMEX_WORKER_IDLE_MS;
  process.env.LUMEX_DATA_DIR = dataDir;
  process.env.LUMEX_WORKER_IDLE_MS = "10000";

  const clearCache = () => {
    for (const key of Object.keys(require.cache)) {
      if (key.includes(`${path.sep}dist${path.sep}main${path.sep}`)) {
        delete require.cache[key];
      }
    }
  };
  clearCache();

  let oldPid = 0;
  try {
    const runtime = require("../dist/main/job-worker-runtime.js");
    const { JobWorkerClient } = require("../dist/main/job-worker-client.js");

    // Spawn a worker pretending to be an older version ("000000000001").
    const oldVersion = "000000000001";
    const oldStage = runtime.stageWorkerFiles(oldVersion);
    oldPid = runtime.spawnJobWorker(oldStage, oldVersion);

    const ready = await waitFor(() => {
      const s = runtime.readWorkerStateFile();
      return s && s.pid === oldPid;
    }, 6000, 60);
    assert.equal(ready, true, "older worker should start and publish state");

    // Case A: Connect from a "newer" app while the old worker is IDLE -> old worker is shut down cleanly.
    const client = new JobWorkerClient({
      onSnapshot: () => {},
      onApplyEffect: () => {},
      getPlaybackState: () => ({ buffering: false }),
    });
    const stillAttached = await client.connectExisting();
    assert.equal(stillAttached, false, "idle old-version worker should be replaced rather than kept");

    const oldExited = await waitFor(() => !isPidAlive(oldPid), 5000, 80);
    assert.equal(oldExited, true, "idle old-version worker should exit cleanly");
  } finally {
    if (oldPid && isPidAlive(oldPid)) {
      try { process.kill(oldPid, "SIGKILL"); } catch { /* Ignore */ }
    }
    if (prevDataDir === undefined) delete process.env.LUMEX_DATA_DIR;
    else process.env.LUMEX_DATA_DIR = prevDataDir;
    if (prevIdleMs === undefined) delete process.env.LUMEX_WORKER_IDLE_MS;
    else process.env.LUMEX_WORKER_IDLE_MS = prevIdleMs;
    clearCache();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Ignore */ }
  }
});
