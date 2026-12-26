/** Limits how many async tasks run at once; extra callers wait in FIFO order. */
export class AsyncSemaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      // The finishing task hands over its slot, so `active` already counts this one.
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    } else {
      this.active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}
