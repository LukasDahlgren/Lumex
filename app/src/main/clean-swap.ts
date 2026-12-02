import type { LibraryRawItem, MediaMeta } from "../shared/types";

export interface CleanSwap {
  original: string;
  target: string;
  stage: string;
  backup: string;
  originalId?: string;
  stagedId?: string;
  originalSize: number;
  originalModTime: string;
  stagedSize?: number;
  stagedModTime?: string;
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

  function isOriginal(file: LibraryRawItem | null): boolean {
    if (!file) return false;
    if (originalId && file.ID !== originalId) return false;
    return file.Size === swap.originalSize && file.ModTime === swap.originalModTime;
  }

  function isStaged(file: LibraryRawItem | null): boolean {
    if (!file) return false;
    if (stagedId) return file.ID === stagedId;
    if (swap.stagedSize !== undefined && swap.stagedModTime !== undefined) {
      return file.Size === swap.stagedSize && file.ModTime === swap.stagedModTime;
    }
    return false;
  }

  async function move(from: string, to: string, matches: (file: LibraryRawItem | null) => boolean): Promise<boolean> {
    if (!matches(await ops.stat(from)) || await ops.stat(to)) {
      throw new Error("A remote file changed during movie replacement.");
    }
    try {
      await ops.move(from, to);
    } catch {
      // A timeout can occur after the remote completed the rename.
    }
    const [source, destination] = await Promise.all([ops.stat(from), ops.stat(to)]);
    if (!source && matches(destination)) return true;
    if (matches(source) && !destination) return false;
    throw new Error("Could not confirm the remote rename. Recovery files were kept.");
  }

  let final = await ops.stat(target);
  if (publish && !isStaged(final)) {
    if (!isOriginal(await ops.stat(original))) throw new Error("The original movie changed during cleaning.");
    if (original !== target || await move(original, backup, isOriginal)) {
      if (await move(stage, target, isStaged)) final = await ops.stat(target);
      else final = null;
    }
  }

  if (isStaged(final)) {
    if (await ops.stat(stage)) throw new Error("The staged movie still exists. Recovery files were kept.");
    ops.commit(final!);
    if (original !== target && isOriginal(await ops.stat(original))) {
      if (!await move(original, backup, isOriginal)) {
        throw new Error("The clean copy was published, but the original could not be retired.");
      }
    }
    if (isOriginal(await ops.stat(backup))) await ops.trash(backup);
    return true;
  }

  const saved = await ops.stat(backup);
  if (isOriginal(saved) && !await move(backup, original, isOriginal)) {
    throw new Error("Could not restore the original movie. Its backup was kept.");
  }
  if (!isOriginal(await ops.stat(original))) {
    throw new Error("Could not confirm the original movie. Recovery files were kept.");
  }
  if (isStaged(await ops.stat(stage))) await ops.trash(stage);
  return false;
}
