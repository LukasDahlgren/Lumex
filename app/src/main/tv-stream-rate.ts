import { setTimeout as sleep } from "node:timers/promises";

/**
 * Pace the complete MPEG-TS response, including audio, mux overhead and prewarmed bytes.
 * Allow at most 10 ms of timer jitter and one 10 ms write. Reserve those 20 ms from
 * each second's budget, so a slow reader cannot bank credit for a later burst.
 */
export async function* paceTvStream(
  source: AsyncIterable<Buffer>,
  maxMbps: number,
  signal: AbortSignal,
  now = () => performance.now(),
  wait = (ms: number) => sleep(ms, undefined, { signal }),
): AsyncGenerator<Buffer> {
  const bytesPerMs = maxMbps * 125 * 0.98;
  const sliceBytes = Math.max(1, Math.floor(bytesPerMs * 10));
  let next = now();
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; offset += sliceBytes) {
      signal.throwIfAborted();
      while (next > now()) await wait(Math.ceil(next - now()));
      const part = chunk.subarray(offset, offset + sliceBytes);
      next = Math.max(next, now() - 10) + part.length / bytesPerMs;
      yield part;
    }
  }
}
