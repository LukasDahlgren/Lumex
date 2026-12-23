import type { RemotePlaybackConnection } from "../shared/types";

const POLL_MS = 1000;
/** A helper built before this feature rejects every push, so give up after a few in a row. */
const MAX_FAILURES = 5;

const bounded = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(max, Math.round(value)) : null;

/** The values as the native players accept them. The host name is untrusted; they clean it again. */
export function sanitizeRemoteConnection(value: RemotePlaybackConnection): RemotePlaybackConnection {
  const label = typeof value.hostLabel === "string" ? value.hostLabel : "";
  return {
    hostLabel: [...label.slice(0, 1000).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").trim()].slice(0, 80).join("") || "Remote host",
    status: value.status === "reconnecting" ? "reconnecting" : "connected",
    bitsPerSecond: bounded(value.bitsPerSecond, 1e12),
    latencyMs: bounded(value.latencyMs, 60_000),
  };
}

function moved(from: number | null, to: number | null, minimum: number): boolean {
  if (from === null || to === null) return from !== to;
  return Math.abs(to - from) >= Math.max(minimum, from * 0.05);
}

/** Whether the info popup would read differently enough to be worth another message. */
function changed(from: RemotePlaybackConnection, to: RemotePlaybackConnection): boolean {
  return from.hostLabel !== to.hostLabel || from.status !== to.status
    || moved(from.bitsPerSecond, to.bitsPerSecond, 50_000) || moved(from.latencyMs, to.latencyMs, 2);
}

/**
 * Keeps a player's info popup in step with the remote host while a movie is open: sends the state at
 * once and then when it changes. Without `connection` it clears what the previous movie left, once.
 * Failures only cost a retry and never reach playback. Returns a function that stops it.
 */
export function pushRemoteConnection(
  send: (state: RemotePlaybackConnection | null) => Promise<void>,
  connection?: () => RemotePlaybackConnection,
): () => void {
  let sent: RemotePlaybackConnection | undefined;
  let busy = false;
  let stopped = false;
  let failures = 0;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  const push = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const next = connection ? sanitizeRemoteConnection(connection()) : null;
      if (next && sent && !changed(sent, next)) return;
      await send(next);
      failures = 0;
      if (next) sent = next;
      else stop();
    } catch {
      sent = undefined;
      if (++failures >= MAX_FAILURES) stop();
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void push(), POLL_MS);
  timer.unref();
  void push();
  return stop;
}
