// Keeps artwork for shared movies on this computer while sharing runs. Other devices only ever see images
// and TMDB details already saved here, and a movie that finished downloading has none yet.

const LOOKUP_CONCURRENCY = 3;
/** Movies looked up per pass, so a large library without metadata does not flood TMDB. */
const MAX_LOOKUPS_PER_PASS = 200;

export interface SharedArtworkSource<T> {
  /** False once sharing has stopped; ends the pass between downloads. */
  isActive(): boolean;
  entries(): T[];
  /** True while the poster address or the description is unknown. */
  needsLookup(entry: T): boolean;
  /** Finds and saves the poster address and the description. */
  lookup(entry: T): Promise<unknown>;
  downloadArt(entries: T[]): Promise<void>;
  downloadPosters(entries: T[]): Promise<void>;
  /** A movie that had no metadata now has some. */
  onFound(): void;
}

async function fillOnce<T>(source: SharedArtworkSource<T>): Promise<void> {
  const known: T[] = [];
  const missing: T[] = [];
  for (const entry of source.entries()) (source.needsLookup(entry) ? missing : known).push(entry);
  const downloads = Promise.all([source.downloadArt(known), source.downloadPosters(known)]);

  const queue = missing.slice(0, MAX_LOOKUPS_PER_PASS);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, queue.length) }, async () => {
    while (next < queue.length && source.isActive()) {
      await source.lookup(queue[next++]).catch(() => undefined);
    }
  }));
  if (queue.length && source.isActive()) {
    // Posters last: a movie page reloads its details when the poster appears, so the rest must be ready.
    await source.downloadArt(queue);
    await source.downloadPosters(queue);
    if (source.isActive() && queue.some((entry) => !source.needsLookup(entry))) source.onFound();
  }
  await downloads;
}

/** Returns a function that starts a pass; calls during a pass run one more afterwards. */
export function createSharedArtworkFiller<T>(source: SharedArtworkSource<T>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  return () => {
    again = true;
    running ??= (async () => {
      while (again && source.isActive()) {
        again = false;
        await fillOnce(source).catch(() => undefined);
      }
    })().finally(() => { running = null; });
    return running;
  };
}
