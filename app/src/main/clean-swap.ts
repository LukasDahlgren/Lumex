import type { LibraryRawItem, MediaMeta } from "../shared/types";

export interface CleanSwap {
  original: string;
  target: string;
  stage: string;
  backup: string;
  originalId: string;
  stagedId: string;
  originalSize: number;
  originalModTime: string;
  meta: MediaMeta;
}

interface SwapOperations {
  stat(path: string): Promise<LibraryRawItem | null>;
  move(from: string, to: string): Promise<void>;
  trash(path: string): Promise<void>;
  commit(file: LibraryRawItem): void;
}

export async function finishCleanSwap(swap: CleanSwap, ops: SwapOperations, publish: boolean): Promise<boolean> {
  const { original, target, stage, backup, originalId, stagedId } = swap;

  async function move(from: string, to: string, id: string): Promise<boolean> {
    if ((await ops.stat(from))?.ID !== id || await ops.stat(to)) {
      throw new Error("A Drive file changed during movie replacement.");
    }
    try {
      await ops.move(from, to);
    } catch {
      // A timeout can occur after Drive completed the rename.
    }
    const [source, destination] = await Promise.all([ops.stat(from), ops.stat(to)]);
    if (!source && destination?.ID === id) return true;
    if (source?.ID === id && !destination) return false;
    throw new Error("Could not confirm the Drive rename. Recovery files were kept.");
  }

  function isOriginal(file: LibraryRawItem | null): boolean {
    return file?.ID === originalId && file.Size === swap.originalSize && file.ModTime === swap.originalModTime;
  }

  let final = await ops.stat(target);
  if (publish && final?.ID !== stagedId) {
    if (!isOriginal(await ops.stat(original))) throw new Error("The original movie changed during cleaning.");
    if (original !== target || await move(original, backup, originalId)) {
      if (await move(stage, target, stagedId)) final = await ops.stat(target);
      else final = null;
    }
  }

  if (final?.ID === stagedId) {
    if (await ops.stat(stage)) throw new Error("The staged movie still exists. Recovery files were kept.");
    ops.commit(final);
    if (original !== target && isOriginal(await ops.stat(original))) {
      if (!await move(original, backup, originalId)) {
        throw new Error("The clean copy was published, but the original could not be retired.");
      }
    }
    if (isOriginal(await ops.stat(backup))) await ops.trash(backup);
    return true;
  }

  const saved = await ops.stat(backup);
  if (isOriginal(saved) && !await move(backup, original, originalId)) {
    throw new Error("Could not restore the original movie. Its backup was kept.");
  }
  if (!isOriginal(await ops.stat(original))) {
    throw new Error("Could not confirm the original movie. Recovery files were kept.");
  }
  if ((await ops.stat(stage))?.ID === stagedId) await ops.trash(stage);
  return false;
}
