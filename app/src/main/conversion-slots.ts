// One limit on video conversions for everything that shares this computer's encoder: browsers, the
// TV app and DLNA. A lease is held per playback, not per worker, so a seek or quality switch that
// briefly runs two workers still counts once.
//
// A lease is firm while somebody watches. A preload and a parked pipeline are spare: real playback takes
// their slot when no other is free. A stream whose viewer just disconnected stays reserved for that
// viewer for a moment, because a seek looks the same.

/** Clients with a limit of their own inside the shared one. */
export type ConversionClient = "browser" | "dlna";

export interface ConversionRequest {
  /** Real playback. Only a firm request may take a spare slot from somebody else. */
  firm: boolean;
  /** Counts toward this client's own limit too. */
  client?: ConversionClient;
  /** Who may take this lease over while it is spare or reserved. */
  owner?: string;
  /** Take over this owner's spare or reserved lease when no slot is free. */
  takesOver?: string;
  /** The lease is gone: stop its conversion, unless its own viewer took it over to continue it. */
  onTaken?(by: "owner" | "other"): void;
}

export interface ConversionLease {
  setFirm(): void;
  /** Reserve the slot for the same owner for a moment (a TV seeks by opening a new connection), then free it. */
  yield(ms: number): void;
  release(): void;
}

interface Holder {
  firm: boolean;
  client?: ConversionClient;
  owner?: string;
  onTaken?: ConversionRequest["onTaken"];
  /** Set while the slot is reserved for its owner. */
  timer?: NodeJS.Timeout;
}

export class ConversionSlots {
  private readonly holders = new Set<Holder>();
  private readonly waiting = new Set<() => void>();

  constructor(private readonly readLimit: () => number, private readonly readClientLimit: (client: ConversionClient) => number = readLimit) {}

  get limit(): number { return this.readLimit(); }

  /** How many of the slots this kind of client may use. */
  clientLimit(client: ConversionClient): number { return Math.min(this.limit, this.readClientLimit(client)); }

  /** Conversions somebody is watching. */
  get active(): number {
    let count = 0;
    for (const holder of this.holders) if (holder.firm) count += 1;
    return count;
  }

  /** No slot for real playback right now, but one is only reserved: it is free or continued within seconds. */
  isSettling(client: ConversionClient): boolean {
    const firm = [...this.holders].filter((holder) => holder.firm);
    return [...this.holders].some((holder) => holder.timer) && firm.length < this.limit
      && firm.filter((holder) => holder.client === client).length < this.clientLimit(client);
  }

  /** Synchronous, so two requests cannot both get the last slot. Null when there is no room. */
  acquire(request: ConversionRequest): ConversionLease | null {
    const taken = this.makeRoom(request);
    if (!taken) return null;
    const holder: Holder = { firm: request.firm, client: request.client, owner: request.owner, onTaken: request.onTaken };
    for (const other of taken.holders) {
      clearTimeout(other.timer);
      this.holders.delete(other);
    }
    this.holders.add(holder); // Before the callbacks: they may free or ask for slots themselves.
    for (const other of taken.holders) other.onTaken?.(taken.by);
    return {
      setFirm: () => {
        clearTimeout(holder.timer);
        holder.timer = undefined;
        holder.firm = true;
      },
      yield: (ms) => {
        if (!this.holders.has(holder) || holder.timer) return;
        if (!holder.firm) return this.remove(holder); // Nobody watched it, so nobody comes back to it.
        holder.firm = false;
        holder.timer = setTimeout(() => this.remove(holder), ms);
        holder.timer.unref();
        this.changed();
      },
      release: () => this.remove(holder),
    };
  }

  /** Like acquire, but waits up to `ms` for a slot. */
  acquireWithin(request: ConversionRequest, ms: number, signal: AbortSignal): Promise<ConversionLease | null> {
    if (signal.aborted) return Promise.resolve(null);
    const now = this.acquire(request);
    if (now) return Promise.resolve(now);
    return new Promise((resolve) => {
      const finish = (lease: ConversionLease | null) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", giveUp);
        this.waiting.delete(retry);
        resolve(lease);
      };
      const retry = () => {
        const lease = this.acquire(request);
        if (lease) finish(lease);
      };
      const giveUp = () => finish(null);
      const timer = setTimeout(giveUp, ms);
      signal.addEventListener("abort", giveUp, { once: true });
      this.waiting.add(retry);
    });
  }

  /** Call after the limit went up. Going down changes nothing for what is running. */
  changed(): void {
    for (const retry of [...this.waiting]) if (this.waiting.has(retry)) retry();
  }

  /** The leases to take for this request, or null when there is no room. */
  private makeRoom({ firm, client, takesOver }: ConversionRequest): { holders: Holder[]; by: "owner" | "other" } | null {
    const all = [...this.holders];
    const over = all.length + 1 - this.limit;
    const clientOver = client ? all.filter((holder) => holder.client === client).length + 1 - this.clientLimit(client) : 0;
    if (over <= 0 && clientOver <= 0) return { holders: [], by: "other" };
    // Taking over the owner's own lease never adds a conversion, so it works above a lowered limit too.
    const own = takesOver === undefined ? undefined : all.find((holder) => !holder.firm && holder.owner === takesOver);
    if (own) return { holders: [own], by: "owner" };
    if (!firm) return null;
    // Above a lowered limit it can take several, or none if even all of them would not be enough.
    const spare = all.filter((holder) => !holder.firm && !holder.timer);
    const same = clientOver > 0 ? spare.filter((holder) => holder.client === client).slice(0, clientOver) : [];
    if (same.length < clientOver) return null;
    const rest = spare.filter((holder) => !same.includes(holder)).slice(0, Math.max(0, over - same.length));
    return same.length + rest.length < over ? null : { holders: [...same, ...rest], by: "other" };
  }

  private remove(holder: Holder): void {
    clearTimeout(holder.timer);
    if (this.holders.delete(holder)) this.changed();
  }
}
