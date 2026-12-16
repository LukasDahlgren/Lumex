import { setTimeout as sleep } from "node:timers/promises";

/**
 * Pace the complete MPEG-TS response, including audio, mux overhead and prewarmed bytes.
 * Allow at most one timer quantum of jitter and one quantum-sized write. Reserve those
 * two quanta from each second's budget, so a slow reader cannot bank credit for a later burst.
 * Windows defaults to a 15.625 ms timer tick (especially when minimized), so use a 16 ms
 * quantum there instead of 10 ms to avoid timer-quantization undershoot and double bursts.
 */
export async function* paceTvStream(
  source: AsyncIterable<Buffer>,
  maxMbps: number,
  signal: AbortSignal,
  now = () => performance.now(),
  wait = (ms: number) => sleep(ms, undefined, { signal }),
  quantumMs = process.platform === "win32" ? 16 : 10,
): AsyncGenerator<Buffer> {
  const q = Math.max(10, Math.min(50, quantumMs));
  const bytesPerMs = maxMbps * 125 * (1 - (q * 2) / 1000);
  const sliceBytes = Math.max(1, Math.floor(bytesPerMs * q));
  let next = now();
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; offset += sliceBytes) {
      signal.throwIfAborted();
      while (next > now()) await wait(Math.ceil(next - now()));
      const part = chunk.subarray(offset, offset + sliceBytes);
      next = Math.max(next, now() - q) + part.length / bytesPerMs;
      yield part;
    }
  }
}
