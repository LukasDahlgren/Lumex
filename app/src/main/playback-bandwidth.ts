import { setTimeout } from "node:timers/promises";

const bufferingPlayers = new Set<object>();

export function holdDownloadsForPlayback(player: object, hold: boolean): void {
  if (hold) bufferingPlayers.add(player);
  else bufferingPlayers.delete(player);
}

export function prioritizePlayback(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const canceled = new AbortController();
  const readSignal = AbortSignal.any([signal, canceled.signal]);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (bufferingPlayers.size > 0) {
          await setTimeout(200, undefined, { signal: readSignal });
        }
        readSignal.throwIfAborted();
        const { done, value } = await reader.read();
        if (canceled.signal.aborted) return;
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        if (canceled.signal.aborted) return;
        controller.error(error);
        await reader.cancel(error).catch(() => {});
      }
    },
    cancel(reason) {
      canceled.abort();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}
