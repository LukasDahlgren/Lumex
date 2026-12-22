/**
 * Optional disk cache of a Web Share host (off by default). It keeps small parts of each Drive movie,
 * so a browser or TV starts from disk while Drive answers:
 *
 * - "meta": the file's prefix, its Cues and the other bytes the HLS index and subtitle index read
 * - "resume": a window from the saved position
 * - "start": a window from the end of the prefix
 * - "derived": small results Lumex computed from the movie (its ffprobe output and init segments),
 *   addressed by a hash of their name instead of a byte position
 *
 * Every file is one contiguous extent of one movie version, stored as AES-GCM records under a key
 * derived from the crypt remote (shared-cache.ts). Names hold only a keyed hash, so neither titles
 * nor media are readable on disk, and a changed movie never matches its old extents. A missing,
 * damaged or evicted extent is a cache miss: the read continues from Drive at the same byte.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable, pipeline } from "node:stream";
import { encryptedBytes, openRecord, RECORD, recordCount, recordKey, SALT, sealRecord, TAG } from "./shared-cache";

export type HostCacheKind = "meta" | "start" | "resume" | "derived";

const KIND_CODE: Record<HostCacheKind, string> = { meta: "m", start: "s", resume: "r", derived: "d" };
const CODE_KIND: Record<string, HostCacheKind> = { m: "meta", s: "start", r: "resume", d: "derived" };
const FILE_RE = /^([0-9a-f]{32})\.([msrd])\.(\d{1,15})\.(\d{1,10})\.lxc$/;
/** Free space the cache always leaves on its disk. */
export const MIN_FREE_BYTES = 10 * 1024 ** 3;
/** Persist an extent's last use at most this often (it only orders eviction). */
const TOUCH_MS = 60 * 60 * 1000;

interface Extent {
  file: string;
  version: string;
  kind: HostCacheKind;
  /** Byte range [start, end) of the movie. Derived results start at their name's hash instead. */
  start: number;
  end: number;
  /** Size on disk. */
  bytes: number;
  usedAt: number;
  touchedAt: number;
}

/** What eviction should spare: `${kind}:${version}` of everything the current plan wants. */
export type HostCacheKeep = ReadonlySet<string>;

export class HostCache {
  private readonly extents = new Map<string, Extent[]>();
  private used = 0;

  private constructor(
    private readonly dir: string,
    private readonly secret: Buffer,
    private limit: number,
    private readonly freeBytes: () => Promise<number>,
  ) {}

  static async open(
    dir: string,
    secret: Buffer,
    limitBytes: number,
    freeBytes = async () => {
      const stat = await fs.promises.statfs(dir);
      return stat.bavail * stat.bsize;
    },
  ): Promise<HostCache> {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const cache = new HostCache(dir, secret, limitBytes, freeBytes);
    for (const name of await fs.promises.readdir(dir)) {
      const file = path.join(dir, name);
      const match = FILE_RE.exec(name);
      if (!match) {
        // A fill that never finished.
        if (name.endsWith(".tmp")) await fs.promises.rm(file, { force: true }).catch(() => {});
        continue;
      }
      const stat = await fs.promises.stat(file).catch(() => null);
      const start = Number(match[3]);
      const length = Number(match[4]);
      if (!stat?.isFile()) continue;
      if (length <= 0 || stat.size !== encryptedBytes(length)) {
        await fs.promises.rm(file, { force: true }).catch(() => {});
        continue;
      }
      cache.add({
        file, version: match[1], kind: CODE_KIND[match[2]], start, end: start + length,
        bytes: stat.size, usedAt: stat.mtimeMs, touchedAt: stat.mtimeMs,
      });
    }
    return cache;
  }

  get usedBytes(): number { return this.used; }
  get limitBytes(): number { return this.limit; }
  setLimit(bytes: number): void { this.limit = bytes; }

  versionOf(relPath: string, size: number, modTime: string): string {
    return this.mac("version", relPath, String(size), modTime).toString("hex").slice(0, 32);
  }

  has(kind: HostCacheKind, version: string): boolean {
    return this.extents.get(version)?.some((e) => e.kind === kind) ?? false;
  }

  /** End of the cached bytes that run on without a gap from `position` (`position` itself on a miss). */
  coveredTo(version: string, position: number): number {
    let at = position;
    for (let hit = this.find(version, at); hit; hit = this.find(version, at)) at = hit.end;
    return at;
  }

  /** End of the last cached movie bytes; 0 when there are none. */
  lastEnd(version: string): number {
    return (this.extents.get(version) ?? []).reduce((end, e) => (e.kind === "derived" ? end : Math.max(end, e.end)), 0);
  }

  /** Cached bytes from `start` up to `end` or the first gap. A damaged extent is dropped and ends the read. */
  async *read(version: string, start: number, end: number): AsyncGenerator<Buffer> {
    let position = start;
    while (position < end) {
      const extent = this.find(version, position);
      if (!extent) return;
      const before = position;
      for await (const piece of this.readExtent(extent, position, end)) {
        position += piece.length;
        yield piece;
      }
      if (position < Math.min(end, extent.end) || position === before) return;
    }
  }

  /** One extent's bytes from `position`. Ends early, and drops the extent, when its file is damaged. */
  private async *readExtent(extent: Extent, position: number, end: number): AsyncGenerator<Buffer> {
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(extent.file, "r");
      const plain = extent.end - extent.start;
      const salt = await readExactly(handle, 0, SALT);
      const subkey = recordKey(this.extentKey(extent), salt);
      this.touch(extent);
      for (let i = Math.floor((position - extent.start) / RECORD); i < recordCount(plain) && position < end; i += 1) {
        const base = i * RECORD;
        const sealed = await readExactly(handle, SALT + i * (RECORD + TAG), Math.min(RECORD, plain - base) + TAG);
        const body = openRecord(subkey, plain, i, sealed);
        const from = position - extent.start - base;
        const piece = body.subarray(from, Math.min(body.length, from + end - position));
        position += piece.length;
        yield piece;
      }
    } catch {
      await this.remove(extent);
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /**
   * Stores exactly `length` bytes of `body` from `start`. False when there is no room for it.
   * Throws when the body fails or ends early; nothing partial is kept.
   */
  async write(
    version: string,
    kind: HostCacheKind,
    start: number,
    length: number,
    body: () => AsyncIterable<Buffer> | Promise<AsyncIterable<Buffer>>,
    keep: HostCacheKeep = new Set(),
  ): Promise<boolean> {
    const bytes = encryptedBytes(length);
    if (length <= 0 || !(await this.makeRoom(bytes, kind, keep))) return false;
    const file = path.join(this.dir, `${version}.${KIND_CODE[kind]}.${start}.${length}.lxc`);
    const tmp = path.join(this.dir, `${randomUUID()}.tmp`);
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(tmp, "wx", 0o600);
      const salt = randomBytes(SALT);
      const subkey = recordKey(this.extentKey({ version, kind, start }), salt);
      await handle.writeFile(salt);
      let index = 0;
      let received = 0;
      let parts: Buffer[] = [];
      let pending = 0;
      const flush = async () => {
        const data = parts.length === 1 ? parts[0] : Buffer.concat(parts, pending);
        parts = [];
        pending = 0;
        await handle!.writeFile(sealRecord(subkey, length, index++, data));
      };
      for await (let chunk of await body()) {
        chunk = chunk.subarray(0, length - received);
        received += chunk.length;
        while (chunk.length) {
          const take = chunk.subarray(0, RECORD - pending);
          parts.push(take);
          pending += take.length;
          chunk = chunk.subarray(take.length);
          if (pending === RECORD) await flush();
        }
        if (received === length) break;
      }
      if (received !== length) throw new Error("Source ended early");
      if (pending) await flush();
      await handle.close();
      handle = undefined;
      for (const old of this.extents.get(version)?.filter((e) => e.file === file) ?? []) this.drop(old);
      await fs.promises.rename(tmp, file);
    } catch (err) {
      await handle?.close().catch(() => {});
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
    const now = Date.now();
    this.add({ file, version, kind, start, end: start + length, bytes, usedAt: now, touchedAt: now });
    return true;
  }

  async readDerived(version: string, name: string): Promise<Buffer | undefined> {
    const start = this.derivedStart(version, name);
    const extent = this.extents.get(version)?.find((e) => e.kind === "derived" && e.start === start);
    if (!extent) return undefined;
    const parts: Buffer[] = [];
    for await (const chunk of this.readExtent(extent, start, extent.end)) parts.push(chunk);
    const data = Buffer.concat(parts);
    return data.length === extent.end - start ? data : undefined;
  }

  /** Stores a small result, replacing the one of that name. Never evicts anything to make room. */
  async writeDerived(version: string, name: string, data: Buffer): Promise<boolean> {
    const start = this.derivedStart(version, name);
    if (!(await this.write(version, "derived", start, data.length, async function* () { yield data; }))) return false;
    const list = this.extents.get(version)?.filter((e) => e.kind === "derived" && e.start === start) ?? [];
    for (const old of list.slice(0, -1)) await this.remove(old);
    return true;
  }

  private derivedStart(version: string, name: string): number {
    return this.mac("derived", version, name).readUIntBE(0, 6);
  }

  /** Drops everything of a movie version, for one that no longer matches the file on Drive. */
  async forget(version: string): Promise<void> {
    for (const extent of [...this.extents.get(version) ?? []]) await this.remove(extent);
  }

  /** Drops a movie's extents of one kind, except the one starting at `exceptStart`. */
  async removeKind(version: string, kind: HostCacheKind, exceptStart?: number): Promise<void> {
    for (const extent of [...this.extents.get(version) ?? []]) {
      if (extent.kind === kind && extent.start !== exceptStart) await this.remove(extent);
    }
  }

  /** Evicts down to the limit, which also shrinks when the disk itself runs low. */
  async trim(keep: HostCacheKeep): Promise<void> {
    await this.makeRoom(0, "meta", keep);
  }

  private async makeRoom(bytes: number, kind: HostCacheKind, keep: HostCacheKeep): Promise<boolean> {
    const free = await this.freeBytes().catch(() => null);
    // Without knowing the free space, store nothing new, but don't throw away what is there.
    if (free === null && bytes > 0) return false;
    const target = free === null ? this.limit : Math.min(this.limit, this.used + free - MIN_FREE_BYTES);
    const order = (e: Extent): number => {
      // Derived results are useless without the index and cost next to nothing, so they rank with it.
      const wanted = keep.has(`${e.kind === "derived" ? "meta" : e.kind}:${e.version}`);
      const rank = e.kind === "start" ? 0 : e.kind === "resume" ? 1 : 2;
      return wanted ? 3 + rank : rank;
    };
    // An opening never pushes out something the plan still wants. The rest may replace openings.
    const maxOrder = kind === "derived" ? -1 : bytes === 0 ? 5 : kind === "start" ? 2 : 3;
    const victims = [...this.extents.values()].flat()
      .filter((e) => order(e) <= maxOrder)
      .sort((a, b) => order(a) - order(b) || a.usedAt - b.usedAt);
    let need = this.used + bytes - target;
    if (bytes > 0 && victims.reduce((sum, e) => sum + e.bytes, 0) < need) return false;
    for (const victim of victims) {
      if (need <= 0) break;
      const before = this.used;
      await this.remove(victim);
      need -= before - this.used;
    }
    return need <= 0;
  }

  /** A movie's index parts are only useful together, so they always leave together. */
  private async remove(extent: Extent): Promise<void> {
    const gone = extent.kind === "meta"
      ? this.extents.get(extent.version)?.filter((e) => e.kind === "meta") ?? []
      : [extent];
    for (const e of gone) {
      this.drop(e);
      await fs.promises.rm(e.file, { force: true }).catch(() => {});
    }
  }

  private add(extent: Extent): void {
    const list = this.extents.get(extent.version);
    if (list) list.push(extent);
    else this.extents.set(extent.version, [extent]);
    this.used += extent.bytes;
  }

  private drop(extent: Extent): void {
    const list = this.extents.get(extent.version);
    const at = list?.indexOf(extent) ?? -1;
    if (!list || at < 0) return;
    list.splice(at, 1);
    if (!list.length) this.extents.delete(extent.version);
    this.used -= extent.bytes;
  }

  private find(version: string, position: number): Extent | undefined {
    let best: Extent | undefined;
    for (const e of this.extents.get(version) ?? []) {
      if (e.kind !== "derived" && e.start <= position && position < e.end && (!best || e.end > best.end)) best = e;
    }
    return best;
  }

  private touch(extent: Extent): void {
    extent.usedAt = Date.now();
    if (extent.usedAt - extent.touchedAt < TOUCH_MS) return;
    extent.touchedAt = extent.usedAt;
    const at = new Date(extent.usedAt);
    void fs.promises.utimes(extent.file, at, at).catch(() => {});
  }

  private extentKey(e: Pick<Extent, "version" | "kind" | "start">): Buffer {
    return this.mac("encryption", e.version, e.kind, String(e.start));
  }

  private mac(...parts: string[]): Buffer {
    return createHmac("sha256", this.secret).update(JSON.stringify(["lumex/host-cache/v1", ...parts])).digest();
  }
}

async function readExactly(handle: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await handle.read(buf, got, length - got, position + got);
    if (!bytesRead) throw new Error("Truncated cache file");
    got += bytesRead;
  }
  return buf;
}

/** Opens [start, end) of the movie from Drive. */
export type OpenUpstream = (start: number, end: number, signal: AbortSignal) => Promise<Readable>;

/**
 * [start, end) from the cache while it covers it, then from Drive without a gap. The Drive range is
 * requested at once, so its round trip overlaps the cached bytes instead of following them. Null
 * when the first byte is not cached: the caller then reads Drive exactly as it does without a cache.
 */
export function openCachedRange(
  cache: HostCache,
  version: string,
  start: number,
  end: number,
  openUpstream: OpenUpstream,
  signal?: AbortSignal,
): Readable | null {
  const covered = Math.min(end, cache.coveredTo(version, start));
  if (covered <= start) return null;
  return joinRanges(() => cache.read(version, start, covered), start, covered, end, openUpstream, signal);
}

/**
 * [start, end) from `read` up to `covered` and from upstream after it, which is requested at once.
 * When `read` stops early, upstream continues at the exact byte.
 */
export function joinRanges(
  read: () => AsyncIterable<Buffer>,
  start: number,
  covered: number,
  end: number,
  openUpstream: OpenUpstream,
  signal?: AbortSignal,
): Readable {
  const abort = new AbortController();
  const output = new PassThrough({ highWaterMark: RECORD });
  const onAbort = () => output.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
  output.once("close", () => {
    signal?.removeEventListener("abort", onAbort);
    abort.abort();
  });
  const open = async (position: number) => {
    const body = await openUpstream(position, end, abort.signal);
    // It may wait here behind the cached bytes: a failure meanwhile is handled when it is needed.
    body.on("error", () => {});
    if (abort.signal.aborted) body.destroy();
    return body;
  };
  const ahead = covered < end ? open(covered).catch(() => null) : null;

  async function* bytes(): AsyncGenerator<Buffer> {
    let position = start;
    for await (const chunk of read()) {
      position += chunk.length;
      yield chunk;
    }
    if (position >= end) return;
    let body = position === covered ? await ahead : null;
    if (!body || body.destroyed || body.errored) {
      if (position !== covered) void ahead?.then((unused) => unused?.destroy());
      abort.signal.throwIfAborted();
      body = await open(position);
    }
    yield* body as AsyncIterable<Buffer>;
  }

  pipeline(Readable.from(bytes(), { objectMode: false, highWaterMark: 0 }), output, () => {});
  if (signal?.aborted) queueMicrotask(onAbort);
  else signal?.addEventListener("abort", onAbort, { once: true });
  return output;
}
