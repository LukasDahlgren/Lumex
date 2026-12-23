/**
 * Which FFmpeg build a binary is, for naming results it computed (stored ffprobe output and init
 * segments). It must not change when packaging re-signs or copies the same build, and must change
 * for any other build: the version and configure line are not enough, because the build scripts
 * patch the source and link codec libraries statically. So it comes from the file itself:
 *
 * - Mach-O (macOS): the linker's LC_UUID of every slice. The linker derives it from the linked
 *   output, and code signing leaves it alone.
 * - PE (Windows): a SHA-256 of the file without what Authenticode signing changes (the CheckSum,
 *   the certificate table entry and the certificate table), the same parts the Authenticode
 *   digest leaves out.
 *
 * Nothing is executed. Undefined means unknown: then no result may be stored or reused.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";

const MAX_LOAD_COMMANDS_BYTES = 1024 * 1024;
const MAX_FAT_SLICES = 16;
const LC_UUID = 0x1b;

interface Known {
  state: string;
  id: Promise<string | undefined>;
}

const known = new Map<string, Known>();

function fileState(file: string): string | undefined {
  try {
    const s = fs.statSync(file);
    return s.isFile() ? `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** Build identity of an FFmpeg binary, computed once per file state; undefined when unknown. */
export function toolBuildIdentity(file: string): Promise<string | undefined> {
  const state = fileState(file);
  if (!state) {
    known.delete(file);
    return Promise.resolve(undefined);
  }
  const hit = known.get(file);
  if (hit && hit.state === state) return hit.id;
  const id = readBuildIdentity(file)
    // A file replaced while it was read gives no answer; the next call reads the new one.
    .then((value) => (value && fileState(file) === state ? value : undefined), () => undefined);
  known.set(file, { state, id });
  return id;
}

async function readBuildIdentity(file: string): Promise<string | undefined> {
  const fd = await fs.promises.open(file, "r");
  try {
    const size = (await fd.stat()).size;
    const head = await readAt(fd, 0, Math.min(size, 4096));
    if (head.length < 64) return undefined;
    if (head[0] === 0x4d && head[1] === 0x5a) return await peIdentity(fd, file, size, head);
    return await machOIdentity(fd, size, head);
  } finally {
    await fd.close();
  }
}

async function readAt(fd: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const { bytesRead } = await fd.read(buf, got, length - got, position + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

// ---------- Mach-O ----------

async function machOIdentity(fd: fs.promises.FileHandle, size: number, head: Buffer): Promise<string | undefined> {
  const magicBE = head.readUInt32BE(0);
  if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
    const wide = magicBE === 0xcafebabf;
    const count = head.readUInt32BE(4);
    const entry = wide ? 32 : 20;
    if (count < 1 || count > MAX_FAT_SLICES || 8 + count * entry > head.length) return undefined;
    const slices: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const at = 8 + i * entry;
      const offset = wide ? Number(head.readBigUInt64BE(at + 8)) : head.readUInt32BE(at + 8);
      const length = wide ? Number(head.readBigUInt64BE(at + 16)) : head.readUInt32BE(at + 12);
      if (offset + length > size) return undefined;
      const slice = await machOSlice(fd, offset, length);
      if (!slice) return undefined;
      slices.push(slice);
    }
    return `macho:${slices.join(",")}`;
  }
  const slice = await machOSlice(fd, 0, size, head);
  return slice && `macho:${slice}`;
}

/** `cputype.cpusubtype:uuid` of one thin Mach-O image, or undefined unless it has exactly one LC_UUID. */
async function machOSlice(fd: fs.promises.FileHandle, offset: number, length: number, head?: Buffer): Promise<string | undefined> {
  const header = head ?? await readAt(fd, offset, Math.min(length, 32));
  if (header.length < 28) return undefined;
  const magicLE = header.readUInt32LE(0);
  const little = magicLE === 0xfeedface || magicLE === 0xfeedfacf;
  const big = magicLE === 0xcefaedfe || magicLE === 0xcffaedfe;
  if (!little && !big) return undefined;
  const u32 = (buf: Buffer, at: number) => (little ? buf.readUInt32LE(at) : buf.readUInt32BE(at));
  const headerSize = magicLE === 0xfeedfacf || magicLE === 0xcffaedfe ? 32 : 28;
  const ncmds = u32(header, 16);
  const sizeofcmds = u32(header, 20);
  if (sizeofcmds > MAX_LOAD_COMMANDS_BYTES || headerSize + sizeofcmds > length) return undefined;
  const cmds = await readAt(fd, offset + headerSize, sizeofcmds);
  if (cmds.length !== sizeofcmds) return undefined;
  let uuid: string | undefined;
  let at = 0;
  for (let i = 0; i < ncmds; i += 1) {
    if (at + 8 > cmds.length) return undefined;
    const cmd = u32(cmds, at);
    const cmdsize = u32(cmds, at + 4);
    if (cmdsize < 8 || cmdsize % 4 !== 0 || at + cmdsize > cmds.length) return undefined;
    if (cmd === LC_UUID) {
      if (uuid || cmdsize < 24) return undefined;
      uuid = cmds.subarray(at + 8, at + 24).toString("hex");
    }
    at += cmdsize;
  }
  if (!uuid || /^0+$/.test(uuid)) return undefined;
  return `${u32(header, 4)}.${u32(header, 8)}:${uuid}`;
}

// ---------- PE ----------

async function peIdentity(fd: fs.promises.FileHandle, file: string, size: number, head: Buffer): Promise<string | undefined> {
  const pe = head.readUInt32LE(0x3c);
  if (pe + 24 + 2 > head.length || head.readUInt32BE(pe) !== 0x50450000) return undefined;
  const machine = head.readUInt16LE(pe + 4);
  const optionalSize = head.readUInt16LE(pe + 20);
  const optional = pe + 24;
  if (optional + optionalSize > head.length) return undefined;
  const magic = head.readUInt16LE(optional);
  if (magic !== 0x10b && magic !== 0x20b) return undefined;
  const dirs = optional + (magic === 0x20b ? 112 : 96);
  if (dirs > optional + optionalSize) return undefined;
  const dirCount = head.readUInt32LE(dirs - 4);
  const checksum = optional + 64;
  const skip: [number, number][] = [[checksum, checksum + 4]];
  if (dirCount > 4) {
    const certEntry = dirs + 4 * 8;
    if (certEntry + 8 > optional + optionalSize) return undefined;
    const certStart = head.readUInt32LE(certEntry);
    const certSize = head.readUInt32LE(certEntry + 4);
    skip.push([certEntry, certEntry + 8]);
    if (certSize > 0) {
      if (certStart < optional + optionalSize || certStart + certSize > size) return undefined;
      skip.push([certStart, certStart + certSize]);
    }
  }
  return `pe:${machine.toString(16)}:${await hashWithout(file, skip.sort((a, b) => a[0] - b[0]))}`;
}

/** SHA-256 of a file without the given [start, end) byte ranges (sorted, not overlapping). */
async function hashWithout(file: string, skip: [number, number][]): Promise<string> {
  const hash = createHash("sha256");
  let position = 0;
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    const end = position + chunk.length;
    let from = position;
    for (const [s, e] of skip) {
      if (e <= from || s >= end) continue;
      if (s > from) hash.update(chunk.subarray(from - position, s - position));
      from = Math.max(from, Math.min(e, end));
    }
    if (from < end) hash.update(chunk.subarray(from - position));
    position = end;
  }
  return hash.digest("hex");
}
