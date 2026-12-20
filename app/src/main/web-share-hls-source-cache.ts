import { addAbortSignal, PassThrough, Readable, pipeline } from "node:stream";
import type { WebShareSource } from "./web-share-hls";

const PAGE_BYTES = 256 * 1024;
const MAX_PAGES = 16 * 1024 * 1024 / PAGE_BYTES;
const PLAYHEAD_BYTES = 8 * 1024 * 1024;

interface Page {
  key: string;
  start: number;
  end: number;
  data: Buffer;
}

interface SourceEntry {
  key: string;
  closed?: boolean;
  sourcePlayhead?: number;
}

/** Source bytes shared by the HLS workers on one host. Offsets refer to the unmodified input. */
export class HlsSourceCache {
  private readonly pages = new Map<string, Page>();

  forget(entry: SourceEntry): void {
    for (const [id, page] of this.pages) {
      if (page.key === entry.key) this.pages.delete(id);
    }
  }

  open(
    entry: SourceEntry,
    source: WebShareSource,
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Readable | Promise<Readable> {
    if (source.local) return source.createStream(start, end, signal);
    signal?.throwIfAborted();
    const abort = new AbortController();
    const output = new PassThrough({ signal, highWaterMark: PAGE_BYTES });
    output.once("close", () => abort.abort());
    pipeline(
      Readable.from(this.read(entry, source, start, end + 1, abort.signal), { objectMode: false, highWaterMark: 0 }),
      output,
      () => {},
    );
    return output;
  }

  private async *read(
    entry: SourceEntry,
    source: WebShareSource,
    start: number,
    end: number,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    let position = start;
    while (position < end) {
      signal.throwIfAborted();
      const cached = this.cachedPage(entry, position);
      if (cached) {
        const stop = Math.min(end, cached.end);
        const base = this.pageBase(position);
        // A concurrent reader can extend or evict this page while downstream is paused.
        yield Buffer.from(cached.data.subarray(position - base, stop - base));
        position = stop;
        continue;
      }

      // Fetch one contiguous miss. If the range intersects a cached island, stop before it.
      let stop = end;
      if (!entry.closed) {
        for (const page of this.pages.values()) {
          if (page.key === entry.key && page.start > position) stop = Math.min(stop, page.start);
        }
      }
      const body = addAbortSignal(signal, await source.createStream(position, stop - 1, signal));
      for await (const chunk of body) {
        signal.throwIfAborted();
        const bytes = chunk.subarray(0, stop - position);
        if (!entry.closed) this.remember(entry.key, position, bytes, entry.sourcePlayhead);
        position += bytes.length;
        yield bytes;
      }
      if (position !== stop) throw new Error("HLS source range ended early");
    }
  }

  private pageBase(position: number): number {
    return Math.floor(position / PAGE_BYTES) * PAGE_BYTES;
  }

  private cachedPage(entry: SourceEntry, position: number): Page | undefined {
    if (entry.closed) return;
    const id = `${entry.key}\0${this.pageBase(position)}`;
    const page = this.pages.get(id);
    if (!page || position < page.start || position >= page.end) return;
    this.pages.delete(id);
    this.pages.set(id, page);
    return page;
  }

  private remember(key: string, start: number, bytes: Buffer, playhead?: number): void {
    const end = start + bytes.length;
    for (let position = start; position < end;) {
      const base = this.pageBase(position);
      const stop = Math.min(end, base + PAGE_BYTES);
      const id = `${key}\0${base}`;
      let page = this.pages.get(id);
      if (!page) {
        if (this.pages.size === MAX_PAGES) {
          // Keep the first few MiB of the requested segment when a worker reads far ahead.
          const victim = [...this.pages].find(([, candidate]) =>
            playhead === undefined || candidate.key !== key
            || candidate.end <= playhead || candidate.start >= playhead + PLAYHEAD_BYTES,
          );
          this.pages.delete(victim?.[0] ?? this.pages.keys().next().value!);
        }
        page = { key, start: position, end: stop, data: Buffer.allocUnsafe(PAGE_BYTES) };
      } else if (position > page.end || stop < page.start) {
        page.start = position;
        page.end = stop;
      } else {
        page.start = Math.min(page.start, position);
        page.end = Math.max(page.end, stop);
      }
      bytes.copy(page.data, position - base, position - start, stop - start);
      this.pages.delete(id);
      this.pages.set(id, page);
      position = stop;
    }
  }
}
