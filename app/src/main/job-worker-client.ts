import net from "node:net";
import type { TransferJob } from "../shared/types";
import { diagnosticLog } from "./diagnostic-log";
import { ackPendingWorkerEffectsOnDisk, readPendingWorkerEffects } from "./job-worker-effects";
import type {
  JobWorkerSnapshot,
  JobWorkerStateFile,
  SequencedWorkerEffect,
  WorkerPushMessage,
  WorkerRpcMethod,
  WorkerRpcResponse,
} from "./job-worker-protocol";
import {
  computeWorkerVersion,
  findNodeBinary,
  readWorkerStateFile,
  spawnJobWorker,
  stageWorkerFiles,
} from "./job-worker-runtime";

const CONNECT_TIMEOUT_MS = 2_500;
const SPAWN_READY_TIMEOUT_MS = 8_000;
const RPC_TIMEOUT_MS = 30_000;

export interface JobWorkerClientHooks {
  onSnapshot: (snapshot: JobWorkerSnapshot) => void;
  onApplyEffect: (effect: SequencedWorkerEffect) => void;
  onDriveCounter?: (direction: "read" | "upload", procKey: string, bytes?: number) => void;
  getPlaybackState: () => { buffering: boolean };
  /** The worker cannot decrypt the saved key itself. */
  getTmdbKey?: () => string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function emptySnapshot(): JobWorkerSnapshot {
  return {
    jobs: {},
    activeCount: 0,
    hasActiveJobs: false,
    hasRunningTransfers: false,
    cleaningPaths: [],
    ownRclonePids: [],
    version: "",
    pid: 0,
    draining: false,
  };
}

export class JobWorkerClient {
  private socket: net.Socket | null = null;
  private connectedVersion = "";
  private connectedPid = 0;
  private nextReqId = 1;
  private pendingRpcs = new Map<number, PendingRpc>();
  private connectPromise: Promise<boolean> | null = null;
  private snapshot: JobWorkerSnapshot = emptySnapshot();
  private lastAppliedSeq = 0;
  private lastWorkerToken = "";
  /** Captured subtitles the app could not record. They and later effects stay on disk for the next launch. */
  private unsavedSeq = Infinity;
  private disconnectedForQuit = false;
  private hooks: JobWorkerClientHooks;
  private expectedVersion: string | null = null;

  constructor(hooks: JobWorkerClientHooks) {
    this.hooks = hooks;
  }

  isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  getSnapshot(): JobWorkerSnapshot {
    return this.snapshot;
  }

  getConnectedPid(): number {
    return this.isConnected() ? this.connectedPid : 0;
  }

  getConnectedVersion(): string {
    return this.isConnected() ? this.connectedVersion : "";
  }

  /** Optimistically merge a local job row into the cached snapshot until the worker pushes the next update. */
  patchOptimisticJob(job: TransferJob): void {
    const nextJobs = { ...this.snapshot.jobs, [job.id]: job };
    const values = Object.values(nextJobs);
    const activeCount = values.filter((j) => j.status === "queued" || j.status === "running" || j.status === "paused").length;
    const hasActiveJobs = values.some(
      (j) => j.kind !== "subtitles" && (j.status === "queued" || j.status === "running" || j.status === "paused"),
    );
    const hasRunningTransfers = values.some((j) => j.status === "running" && j.kind !== "subtitles");
    const cleaningPaths = values
      .filter((j) => j.kind === "clean" && (j.status === "queued" || j.status === "running" || j.status === "paused"))
      .map((j) => j.url);
    this.snapshot = {
      ...this.snapshot,
      jobs: nextJobs,
      activeCount,
      hasActiveJobs,
      hasRunningTransfers,
      cleaningPaths,
    };
    this.hooks.onSnapshot(this.snapshot);
  }

  /**
   * Reattaches to an already-running worker if one exists (e.g. after an app update or restart),
   * and replays any durable effects saved while Lumex was closed. Does NOT spawn a new worker if none is running.
   */
  async connectExisting(): Promise<boolean> {
    if (this.disconnectedForQuit) return false;
    if (this.isConnected()) return true;

    const state = readWorkerStateFile();
    if (state) {
      const attached = await this.tryConnectState(state);
      if (attached) {
        await this.handleVersionHandoffIfNeeded();
        return this.isConnected();
      }
    }

    // No live worker: still replay any effects left behind by a worker that finished while Lumex was closed.
    this.replayEffectsFromDisk();
    return false;
  }

  /** Ensures a live worker connection, spawning the staged worker if none is running. */
  async ensureConnected(): Promise<boolean> {
    if (this.disconnectedForQuit) return false;
    if (this.isConnected()) return true;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = this.connectOrSpawn().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async connectOrSpawn(): Promise<boolean> {
    if (await this.connectExisting()) {
      return true;
    }

    if (!findNodeBinary()) {
      return false;
    }

    const version = this.getExpectedVersion();
    const stageDir = stageWorkerFiles(version);
    const previousState = readWorkerStateFile();
    const spawnedPid = spawnJobWorker(stageDir, version);

    const deadline = Date.now() + SPAWN_READY_TIMEOUT_MS;
    while (Date.now() < deadline && !this.disconnectedForQuit) {
      const state = readWorkerStateFile();
      if (state && (state.pid === spawnedPid || state.token !== previousState?.token)) {
        if (await this.tryConnectState(state)) {
          return true;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
    }

    diagnosticLog("app", `[job-worker] Timed out waiting for worker pid=${spawnedPid} to become ready.`);
    return false;
  }

  private getExpectedVersion(): string {
    if (!this.expectedVersion) {
      this.expectedVersion = computeWorkerVersion();
    }
    return this.expectedVersion;
  }

  private async handleVersionHandoffIfNeeded(): Promise<void> {
    const expected = this.getExpectedVersion();
    if (!this.connectedVersion || this.connectedVersion === expected) return;

    const busy = this.snapshot.activeCount > 0;

    if (!busy) {
      diagnosticLog("app", `[job-worker] Replacing idle worker v=${this.connectedVersion} with v=${expected}.`);
      try {
        await this.call("shutdown", { force: false });
      } catch {
        // Ignore
      }
      this.dropSocket();
    } else {
      diagnosticLog("app", `[job-worker] Reattached to busy worker v=${this.connectedVersion} (app is v=${expected}); marking drain-and-exit.`);
      try {
        await this.call("drainAndExit");
      } catch {
        // Ignore
      }
    }
  }

  private replayEffectsFromDisk(): void {
    const pending = readPendingWorkerEffects();
    if (pending.length === 0) return;
    let maxSeq = 0;
    for (const effect of pending) {
      if (effect.seq <= this.lastAppliedSeq) continue;
      try {
        this.hooks.onApplyEffect(effect);
      } catch (err) {
        diagnosticLog("app", `[job-worker] Failed to replay effect seq=${effect.seq} (${effect.type}): ${String(err)}`);
        if (effect.type === "addSubtitles") this.unsavedSeq = Math.min(this.unsavedSeq, effect.seq);
      }
      this.lastAppliedSeq = effect.seq;
      if (effect.seq > maxSeq) maxSeq = effect.seq;
    }
    maxSeq = Math.min(maxSeq, this.unsavedSeq - 1);
    if (maxSeq > 0) {
      ackPendingWorkerEffectsOnDisk(maxSeq);
    }
  }

  private applyIncomingEffects(effects: SequencedWorkerEffect[]): void {
    if (effects.length === 0) return;
    let maxSeq = 0;
    for (const effect of effects) {
      if (effect.seq <= this.lastAppliedSeq) {
        if (effect.seq > maxSeq) maxSeq = effect.seq;
        continue;
      }
      try {
        this.hooks.onApplyEffect(effect);
      } catch (err) {
        diagnosticLog("app", `[job-worker] Failed to apply effect seq=${effect.seq} (${effect.type}): ${String(err)}`);
        if (effect.type === "addSubtitles") this.unsavedSeq = Math.min(this.unsavedSeq, effect.seq);
      }
      this.lastAppliedSeq = effect.seq;
      if (effect.seq > maxSeq) maxSeq = effect.seq;
    }
    maxSeq = Math.min(maxSeq, this.unsavedSeq - 1);
    if (maxSeq > 0 && this.isConnected()) {
      void this.call("ackEffects", { upToSeq: maxSeq }).catch(() => {});
    }
  }

  private tryConnectState(state: JobWorkerStateFile): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };

      const socket = net.createConnection({ host: "127.0.0.1", port: state.port });
      socket.setEncoding("utf8");

      const timer = setTimeout(() => {
        socket.destroy();
        finish(false);
      }, CONNECT_TIMEOUT_MS);
      timer.unref();

      let buffer = "";
      let authed = false;

      socket.on("connect", () => {
        socket.write(JSON.stringify({ type: "auth", token: state.token }) + "\n");
      });

      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          if (!line) continue;

          let msg: WorkerPushMessage | WorkerRpcResponse;
          try {
            msg = JSON.parse(line) as WorkerPushMessage | WorkerRpcResponse;
          } catch {
            continue;
          }

          if (!authed) {
            if (msg.type === "auth-ok") {
              authed = true;
              // Effect numbers belong to one worker. One that replaces an older version can start again at 1.
              if (this.lastWorkerToken !== state.token) {
                this.lastWorkerToken = state.token;
                this.lastAppliedSeq = 0;
                this.unsavedSeq = Infinity;
              }
              this.socket = socket;
              this.connectedVersion = msg.version;
              this.connectedPid = msg.pid;
              this.snapshot = msg.snapshot;
              this.hooks.onSnapshot(msg.snapshot);
              this.applyIncomingEffects(msg.pendingEffects);
              const pb = this.hooks.getPlaybackState();
              void this.call("setPlaybackState", pb).catch(() => {});
              this.pushTmdbKey();
              finish(true);
            } else {
              socket.destroy();
              finish(false);
            }
            continue;
          }

          this.handleMessage(msg);
        }
      });

      socket.on("error", () => {
        if (!authed) {
          socket.destroy();
          finish(false);
        }
      });

      socket.on("close", () => {
        if (!authed) {
          finish(false);
          return;
        }
        if (this.socket === socket) {
          this.handleDisconnect();
        }
      });
    });
  }

  private handleMessage(msg: WorkerPushMessage | WorkerRpcResponse): void {
    if (msg.type === "res") {
      const pending = this.pendingRpcs.get(msg.id);
      if (!pending) return;
      this.pendingRpcs.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(msg.error || "Worker RPC failed."));
      return;
    }

    if (msg.type === "snapshot") {
      this.snapshot = msg.snapshot;
      this.hooks.onSnapshot(msg.snapshot);
      return;
    }

    if (msg.type === "effect") {
      this.applyIncomingEffects([msg.effect]);
      return;
    }

    if (msg.type === "driveCounter") {
      this.hooks.onDriveCounter?.(msg.direction, msg.procKey, msg.bytes);
    }
  }

  private handleDisconnect(): void {
    this.socket = null;
    this.connectedPid = 0;
    this.connectedVersion = "";
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Disconnected from job worker."));
      this.pendingRpcs.delete(id);
    }
    if (!this.disconnectedForQuit) {
      // Worker exited (e.g. drained or idle). Clear stale active state so UI reflects idle.
      this.snapshot = emptySnapshot();
      this.hooks.onSnapshot(this.snapshot);
    }
  }

  private dropSocket(): void {
    const sock = this.socket;
    this.socket = null;
    this.connectedPid = 0;
    this.connectedVersion = "";
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Job worker connection closed."));
      this.pendingRpcs.delete(id);
    }
    if (sock && !sock.destroyed) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
  }

  async call<T = unknown>(method: WorkerRpcMethod, params?: Record<string, unknown>, autoSpawn = false): Promise<T> {
    if (!this.isConnected()) {
      const ok = autoSpawn ? await this.ensureConnected() : await this.connectExisting();
      if (!ok || !this.socket || this.socket.destroyed) {
        throw new Error("Lumex Job Worker is not running.");
      }
    }

    const id = this.nextReqId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`Job worker RPC "${method}" timed out.`));
      }, RPC_TIMEOUT_MS);
      timer.unref();

      this.pendingRpcs.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        this.socket!.write(JSON.stringify({ type: "req", id, method, ...(params ? { params } : {}) }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Pushes current playback/buffering state to the worker if connected. */
  pushPlaybackState(buffering: boolean): void {
    if (!this.isConnected()) return;
    void this.call("setPlaybackState", { buffering }).catch(() => {});
  }

  /** Sends the current TMDB key, or "" for none. A worker from an older version does not know this call. */
  pushTmdbKey(): void {
    if (!this.hooks.getTmdbKey || !this.isConnected()) return;
    void this.call("setTmdbKey", { key: this.hooks.getTmdbKey() }).catch(() => {});
  }

  /** Disconnects cleanly on app exit WITHOUT stopping the background worker. */
  disconnect(): void {
    this.disconnectedForQuit = true;
    this.dropSocket();
  }

  /** Explicitly stops the worker (only used in tests or explicit shutdown). */
  async shutdown(force = false): Promise<void> {
    if (this.isConnected()) {
      try {
        await this.call("shutdown", { force });
      } catch {
        // Ignore
      }
    }
    this.dropSocket();
  }
}
