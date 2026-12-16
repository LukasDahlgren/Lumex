/**
 * Live Sharing activity for the host dashboard: which DLNA / Web Sharing clients are connected,
 * what they stream, and how many bytes they pull. Pure bookkeeping (no Electron, no I/O) so the
 * rate math can be unit-tested with an injected clock. Totals live until that source stops.
 */
import type { SharingActivityClient, SharingDelivery, SharingSource } from "../shared/types";

/** Throughput is averaged over this window; TVs buffer in bursts, so per-second deltas jump around. */
export const RATE_WINDOW_MS = 5_000;
// Keep the maximum overhang of the oldest bucket below 1% of the rate window.
const BUCKET_MS = 40;
/** Clients with no request for this long and no open stream are forgotten. */
export const CLIENT_TTL_MS = 30 * 60_000;
/**
 * DLNA TVs fetch the file header/index of every title you highlight while browsing (a few short
 * range GETs, sometimes a transcode request they drop right away). A DLNA stream only counts as
 * playback, and only names the title on the dashboard, once it has stayed open this long.
 * Its bytes still count toward totals and throughput from the first byte.
 */
export const DLNA_STREAM_CONFIRM_MS = 4_000;

export interface SharingStreamInfo {
  source: SharingSource;
  /** DLNA: client IP. Web: paired device id. */
  clientKey: string;
  ip?: string;
  userAgent?: string;
  relPath?: string;
  movieId?: string;
  delivery?: SharingDelivery;
}

export interface SharingStreamHandle {
  addBytes(n: number): void;
  end(): void;
}

interface StreamRecord {
  startedAt: number;
  info: SharingStreamInfo;
  confirmed: boolean;
}

interface ClientRecord {
  source: SharingSource;
  key: string;
  ip?: string;
  userAgent?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  bytesSent: number;
  /** [bucket start ms, bytes] for the rate window, oldest first. */
  buckets: Array<[number, number]>;
  streams: Set<StreamRecord>;
  last?: { relPath?: string; movieId?: string; delivery?: SharingDelivery; at: number };
}

export interface TrackerClientSnapshot
  extends Omit<SharingActivityClient, "online" | "name" | "role" | "player" | "deliveredCodec"> {
  movieId?: string;
}

function clientId(source: SharingSource, key: string): string {
  return `${source}:${key}`;
}

export class SharingActivityTracker {
  private readonly clients = new Map<string, ClientRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Record a request from a client (keeps it listed and refreshes its address). */
  touch(source: SharingSource, key: string, info: { ip?: string; userAgent?: string } = {}): void {
    this.client(source, key, info);
  }

  startStream(info: SharingStreamInfo): SharingStreamHandle {
    const client = this.client(info.source, info.clientKey, info);
    const record: StreamRecord = { startedAt: this.now(), info, confirmed: false };
    client.streams.add(record);
    this.confirm(client, record, record.startedAt);
    let ended = false;
    return {
      addBytes: (n: number) => {
        if (ended || !Number.isFinite(n) || n <= 0) return;
        const t = this.now();
        client.bytesSent += n;
        client.lastSeenAt = t;
        const bucket = t - (t % BUCKET_MS);
        const tail = client.buckets[client.buckets.length - 1];
        if (tail && tail[0] === bucket) tail[1] += n;
        else client.buckets.push([bucket, n]);
        this.pruneBuckets(client, t);
      },
      end: () => {
        if (ended) return;
        ended = true;
        const t = this.now();
        this.confirm(client, record, t);
        client.streams.delete(record);
        client.lastSeenAt = t;
      },
    };
  }

  /** Forget everything for a source (it stopped). */
  clearSource(source: SharingSource): void {
    for (const [id, c] of this.clients) if (c.source === source) this.clients.delete(id);
  }

  /** True if any tracked client currently has at least one confirmed active stream. */
  hasActiveStreams(): boolean {
    const t = this.now();
    for (const c of this.clients.values()) {
      for (const s of c.streams) {
        if (this.confirm(c, s, t)) return true;
      }
    }
    return false;
  }

  snapshot(): TrackerClientSnapshot[] {
    const t = this.now();
    const out: TrackerClientSnapshot[] = [];
    for (const [id, c] of this.clients) {
      if (!c.streams.size && t - c.lastSeenAt > CLIENT_TTL_MS) {
        this.clients.delete(id);
        continue;
      }
      this.pruneBuckets(c, t);
      const windowBytes = c.buckets.reduce((sum, [, n]) => sum + n, 0);
      let current: StreamRecord | null = null;
      let since: number | undefined;
      let active = 0;
      for (const s of c.streams) {
        if (!this.confirm(c, s, t)) continue;
        active += 1;
        if (!current || s.startedAt >= current.startedAt) current = s;
        if (since === undefined || s.startedAt < since) since = s.startedAt;
      }
      const shown = current ? current.info : c.last;
      out.push({
        source: c.source,
        key: c.key,
        ...(c.ip ? { ip: c.ip } : {}),
        ...(c.userAgent ? { userAgent: c.userAgent } : {}),
        firstSeenAt: c.firstSeenAt,
        lastSeenAt: c.lastSeenAt,
        activeStreams: active,
        ...(since !== undefined ? { streamingSince: since } : {}),
        bytesSent: c.bytesSent,
        bitsPerSecond: Math.round((windowBytes * 8 * 1000) / RATE_WINDOW_MS),
        ...(shown?.relPath ? { relPath: shown.relPath } : {}),
        ...(shown?.movieId ? { movieId: shown.movieId } : {}),
        ...(shown?.delivery ? { delivery: shown.delivery } : {}),
      });
    }
    return out;
  }

  private client(source: SharingSource, key: string, info: { ip?: string; userAgent?: string }): ClientRecord {
    const id = clientId(source, key);
    const t = this.now();
    let c = this.clients.get(id);
    if (!c) {
      c = { source, key, firstSeenAt: t, lastSeenAt: t, bytesSent: 0, buckets: [], streams: new Set() };
      this.clients.set(id, c);
    }
    c.lastSeenAt = t;
    if (info.ip) c.ip = info.ip;
    if (info.userAgent) c.userAgent = info.userAgent.slice(0, 200);
    return c;
  }

  /** Promotes a stream to playback once it has lived long enough; returns whether it counts. */
  private confirm(c: ClientRecord, s: StreamRecord, t: number): boolean {
    if (s.confirmed) return true;
    const minMs = s.info.source === "dlna" ? DLNA_STREAM_CONFIRM_MS : 0;
    if (t - s.startedAt < minMs) return false;
    s.confirmed = true;
    if (!c.last || s.startedAt >= c.last.at) {
      c.last = { relPath: s.info.relPath, movieId: s.info.movieId, delivery: s.info.delivery, at: s.startedAt };
    }
    return true;
  }

  private pruneBuckets(c: ClientRecord, t: number): void {
    const cutoff = t - RATE_WINDOW_MS;
    while (c.buckets.length && c.buckets[0][0] + BUCKET_MS <= cutoff) c.buckets.shift();
  }
}

/** Process-wide tracker shared by the DLNA proxy and the Web Sharing server. */
export const sharingActivity = new SharingActivityTracker();
