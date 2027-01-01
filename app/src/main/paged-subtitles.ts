/**
 * Serves a remote host's embedded text subtitle track to the macOS player while it plays a converted
 * quality, which carries no subtitles.
 *
 * Reading a whole track from Drive takes hundreds of small reads, and a movie can have 50 tracks. So
 * each track is a seekable Matroska file with a fixed layout: one cluster of CLUSTER_BYTES for every
 * page of the movie, filled up with blank lines. A page is fetched from the host only when the player
 * gets to its cluster. Once a track is selected the player reads on without stopping, so the clusters
 * are sent a little faster than the movie plays.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export const CLUSTER_BYTES = 1024 * 1024;
/** A blank cluster before the first page: the player reads it to list a track. More than the sockets buffer. */
const LEAD_IN_BYTES = 4 * 1024 * 1024;
/**
 * The player handles a seek only between two lines, so while a cluster is sent slowly there has to
 * be a next line soon.
 */
const FILLER_BYTES = 32 * 1024;
/** Pages are sent this much faster than the movie plays, which also covers faster playback. */
const SEND_SPEED = 2;
/** A page that takes longer is shown without subtitles: the picture waits for it. */
const PAGE_WAIT_MS = 6_000;
const ZEROS = Buffer.alloc(64 * 1024);
const MAX_CUE_BYTES = 8 * 1024;
const MAX_PAGES = 4096;

export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

export interface PagedSubtitleFile {
  size: number;
  /** The start of the file. Zeros follow it up to the first page. */
  header: Buffer;
  firstPage: number;
  pages: number;
}

function vint(size: number): Buffer {
  // Always 8 bytes, so sizes never change the layout.
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE((1n << 56n) | BigInt(size));
  return out;
}

function element(id: number, ...body: Buffer[]): Buffer {
  const hex = id.toString(16);
  const data = Buffer.concat(body);
  return Buffer.concat([Buffer.from(hex, "hex"), vint(data.length), data]);
}

function uint(id: number, value: number): Buffer {
  const data = Buffer.alloc(8);
  data.writeBigUInt64BE(BigInt(value));
  return element(id, data);
}

const text = (id: number, value: string): Buffer => element(id, Buffer.from(value, "utf8"));

function float(id: number, value: number): Buffer {
  const data = Buffer.alloc(8);
  data.writeDoubleBE(value);
  return element(id, data);
}

export function pagedSubtitleFile(opts: { durationSec: number; pageSec: number; language?: string; forced?: boolean }): PagedSubtitleFile {
  const pages = Math.min(MAX_PAGES, Math.max(1, Math.ceil(opts.durationSec / opts.pageSec)));
  const ebml = element(0x1a45dfa3, uint(0x4286, 1), uint(0x42f7, 1), uint(0x42f2, 4), uint(0x42f3, 8),
    text(0x4282, "matroska"), uint(0x4287, 4), uint(0x4285, 2));
  const info = element(0x1549a966, uint(0x2ad7b1, 1_000_000), float(0x4489, pages * opts.pageSec * 1000),
    text(0x4d80, "Lumex"), text(0x5741, "Lumex"));
  const tracks = element(0x1654ae6b, element(0xae, uint(0xd7, 1), uint(0x73c5, 1), uint(0x83, 0x11), uint(0x9c, 0),
    uint(0x88, 0), uint(0x55aa, opts.forced ? 1 : 0), text(0x86, "S_TEXT/UTF8"), text(0x22b59c, opts.language ?? "und")));
  const cues = (firstCluster: number) => element(0x1c53bb6b, ...Array.from({ length: pages }, (_, page) =>
    element(0xbb, uint(0xb3, page * opts.pageSec * 1000), element(0xb7, uint(0xf7, 1), uint(0xf1, firstCluster + page * CLUSTER_BYTES)))));
  const leadInStart = [uint(0xe7, 0), block(0, 1, " ")];
  const leadInBytes = Buffer.concat(leadInStart);
  const leadIn = Buffer.concat([Buffer.from("1f43b675", "hex"), vint(leadInBytes.length + 9 + LEAD_IN_BYTES), leadInBytes,
    Buffer.from("ec", "hex"), vint(LEAD_IN_BYTES)]);
  const firstCluster = info.length + tracks.length + cues(0).length + leadIn.length + LEAD_IN_BYTES;
  const segment = Buffer.concat([Buffer.from("18538067", "hex"), vint(firstCluster + pages * CLUSTER_BYTES)]);
  const header = Buffer.concat([ebml, segment, info, tracks, cues(firstCluster), leadIn]);
  const firstPage = header.length + LEAD_IN_BYTES;
  return { header, firstPage, pages, size: firstPage + pages * CLUSTER_BYTES };
}

function block(offsetMs: number, durationMs: number, value: string, padding = 0): Buffer {
  const head = Buffer.alloc(4);
  head[0] = 0x81; // Track 1.
  head.writeInt16BE(offsetMs, 1);
  return element(0xa0, element(0xa1, head, Buffer.from(value, "utf8")), uint(0x9b, durationMs),
    ...(padding ? [element(0xec, Buffer.alloc(padding))] : []));
}

/** One page's cluster. A cue belongs to the page it starts in, so none is shown twice. */
export function pagedSubtitleCluster(page: number, pageSec: number, cues: readonly SubtitleCue[]): Buffer {
  const from = page * pageSec * 1000;
  const to = from + pageSec * 1000;
  // mpv holds the picture until it has read the subtitles up to it. Blank lines at the end of the page
  // tell it a quiet page is done, instead of making it wait for the next line somewhere later. It skips
  // lines without any text, so these hold a space.
  const blank = (padding: number) => block(to - from - 1, 1, " ", padding);
  const overhead = blank(1).length - 1;
  const parts = [uint(0xe7, from)];
  let left = CLUSTER_BYTES - 12 - parts[0].length;
  for (const cue of cues.filter((c) => c.startMs >= from && c.startMs < to).sort((a, b) => a.startMs - b.startMs)) {
    if (Buffer.byteLength(cue.text) > MAX_CUE_BYTES) continue;
    const next = block(cue.startMs - from, Math.max(1, cue.endMs - cue.startMs), cue.text);
    if (next.length > left - FILLER_BYTES) break;
    left -= next.length;
    parts.push(next);
  }
  while (left > 0) {
    const size = left < 2 * FILLER_BYTES ? left : FILLER_BYTES;
    parts.push(blank(size - overhead));
    left -= size;
  }
  const cluster = element(0x1f43b675, ...parts);
  if (cluster.length !== CLUSTER_BYTES) throw new Error("Subtitle cluster has the wrong size");
  return cluster;
}

const VTT_TIMES = /^(\d{2,3}):(\d{2}):(\d{2})\.(\d{3})\s*-->\s*(\d{2,3}):(\d{2}):(\d{2})\.(\d{3})/;

/** Cues of the host's WebVTT, with its escaping undone for the SRT-style text the player expects. */
export function parseHostVtt(vtt: string): SubtitleCue[] {
  const out: SubtitleCue[] = [];
  for (const part of vtt.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = part.split("\n");
    const at = lines.findIndex((line) => VTT_TIMES.test(line));
    if (at < 0) continue;
    const t = VTT_TIMES.exec(lines[at])!.slice(1).map(Number);
    const ms = (i: number) => ((t[i] * 60 + t[i + 1]) * 60 + t[i + 2]) * 1000 + t[i + 3];
    const body = lines.slice(at + 1).join("\n").trim()
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&lrm;|&rlm;/g, "").replace(/&amp;/g, "&");
    if (body && ms(4) > ms(0)) out.push({ startMs: ms(0), endMs: ms(4), text: body });
  }
  return out;
}

export class PagedSubtitleTrack {
  /** Made when the player first asks: most movies are never opened in a converted quality. */
  private file: PagedSubtitleFile | undefined;
  private readonly cues = new Map<number, Promise<SubtitleCue[]>>();
  /** The pages being sent in order, and when that started. */
  private run = { first: Infinity, next: 0, startedAt: 0 };

  constructor(
    private readonly opts: { durationSec: number; pageSec: number; language?: string; forced?: boolean },
    /** Cues of one page; they may reach outside it. */
    private readonly fetchPage: (page: number) => Promise<SubtitleCue[]>,
  ) {}

  private async page(page: number): Promise<SubtitleCue[]> {
    let job = this.cues.get(page);
    if (!job) {
      job = this.fetchPage(page);
      this.cues.set(page, job);
      job.catch(() => { this.cues.delete(page); });
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<SubtitleCue[]>((resolve) => { timer = setTimeout(() => resolve([]), PAGE_WAIT_MS); });
    try {
      return await Promise.race([job.catch(() => []), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** When the byte at `offset` of this page may be sent. The first page after a seek and the start of the next go out at once. */
  private dueAt(page: number, offset: number): number {
    const ahead = page - this.run.first - 1 + offset / CLUSTER_BYTES;
    return this.run.startedAt + Math.max(0, ahead) * this.opts.pageSec * 1000 / SEND_SPEED;
  }

  async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { header, firstPage, size } = this.file ??= pagedSubtitleFile(this.opts);
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(size, Number(range[2]) + 1) : size;
    if (start >= end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    res.writeHead(range ? 206 : 200, {
      "Content-Type": "video/x-matroska",
      "Accept-Ranges": "bytes",
      "Content-Length": end - start,
      ...(range ? { "Content-Range": `bytes ${start}-${end - 1}/${size}` } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    let wake = () => {};
    const notify = () => wake();
    res.on("close", notify).on("drain", notify);
    const pause = (ms?: number) => new Promise<void>((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
      wake = () => { clearTimeout(timer); resolve(); };
    });
    let at = start;
    const send = async (data: Buffer) => {
      at += data.length;
      if (!res.write(data) && !res.destroyed) await pause();
    };
    if (at < header.length) await send(header.subarray(at, Math.min(end, header.length)));
    while (at < Math.min(end, firstPage) && !res.destroyed) await send(ZEROS.subarray(0, Math.min(end, firstPage) - at));
    for (let first = true; at < end && !res.destroyed; first = false) {
      const page = Math.floor((at - firstPage) / CLUSTER_BYTES);
      // A request for something not due yet is a seek: it starts a new run instead of waiting.
      if (page < this.run.first || page > this.run.next || (first && this.dueAt(page, at - firstPage - page * CLUSTER_BYTES) > Date.now())) this.run = { first: page, next: page, startedAt: Date.now() };
      const clusterStart = firstPage + page * CLUSTER_BYTES;
      const cluster = pagedSubtitleCluster(page, this.opts.pageSec, await this.page(page));
      this.run.next = Math.max(this.run.next, page + 1);
      const stop = Math.min(end, clusterStart + CLUSTER_BYTES);
      while (at < stop && !res.destroyed) {
        const offset = at - clusterStart;
        const wait = this.dueAt(page, offset) - Date.now();
        if (wait > 0) await pause(wait);
        else await send(cluster.subarray(offset, Math.min(stop - clusterStart, offset + FILLER_BYTES)));
      }
    }
    if (!res.destroyed) res.end();
  }
}
