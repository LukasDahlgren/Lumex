import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";
import type { JobWorkerEffect, SequencedWorkerEffect } from "./job-worker-protocol";

interface EffectsFile {
  version: 1;
  nextSeq: number;
  effects: SequencedWorkerEffect[];
}

export function getWorkerEffectsPath(): string {
  return path.join(getDataDir(), "job-worker-effects.json");
}

function loadEffectsFile(): EffectsFile {
  const raw = readJsonFile<Partial<EffectsFile>>(getWorkerEffectsPath()) ?? {};
  const effects = Array.isArray(raw.effects)
    ? raw.effects.filter((e): e is SequencedWorkerEffect => Boolean(e && typeof e === "object" && typeof e.seq === "number" && typeof e.type === "string"))
    : [];
  const maxSeq = effects.reduce((max, e) => Math.max(max, e.seq), 0);
  const nextSeq = typeof raw.nextSeq === "number" && Number.isSafeInteger(raw.nextSeq) && raw.nextSeq > maxSeq
    ? raw.nextSeq
    : maxSeq + 1;
  return { version: 1, nextSeq, effects };
}

function saveEffectsFile(data: EffectsFile): void {
  const filePath = getWorkerEffectsPath();
  if (data.effects.length === 0) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Already removed
    }
    return;
  }
  writeJsonAtomic(filePath, data, { mode: 0o600 });
}

export class WorkerEffectLog {
  private state: EffectsFile | null = null;

  private ensureLoaded(): EffectsFile {
    if (!this.state) this.state = loadEffectsFile();
    return this.state;
  }

  append(effect: JobWorkerEffect): SequencedWorkerEffect {
    const state = this.ensureLoaded();
    const sequenced: SequencedWorkerEffect = {
      ...effect,
      seq: state.nextSeq++,
      createdAt: Date.now(),
    };
    state.effects.push(sequenced);
    saveEffectsFile(state);
    return sequenced;
  }

  pending(): SequencedWorkerEffect[] {
    return [...this.ensureLoaded().effects];
  }

  ack(upToSeq: number): void {
    const state = this.ensureLoaded();
    const before = state.effects.length;
    state.effects = state.effects.filter((e) => e.seq > upToSeq);
    if (state.effects.length !== before) {
      saveEffectsFile(state);
    }
  }
}

export function readPendingWorkerEffects(): SequencedWorkerEffect[] {
  return loadEffectsFile().effects;
}

export function ackPendingWorkerEffectsOnDisk(upToSeq: number): void {
  const state = loadEffectsFile();
  state.effects = state.effects.filter((e) => e.seq > upToSeq);
  saveEffectsFile(state);
}
