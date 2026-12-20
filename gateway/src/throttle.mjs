// Login throttle. Every check runs before any password hashing, so rejected attempts cost no Argon2 work.
// Sliding one-minute windows per source and globally, plus a cap on simultaneous password checks.
import net from "node:net";

/** Group IPv6 clients by /64 so one host cannot rotate addresses to evade the per-source limit. */
export function sourceKey(ip) {
  if (net.isIPv4(ip)) return ip;
  if (net.isIPv6(ip)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return mapped[1];
    const [head] = ip.toLowerCase().split("::");
    const groups = ip.includes("::") ? head.split(":").filter(Boolean) : ip.toLowerCase().split(":");
    while (groups.length < 4) groups.push("0");
    return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
  }
  return "invalid";
}

export class LoginThrottle {
  constructor({ perSource, global, windowMs, maxConcurrent, maxSources, now }) {
    Object.assign(this, { perSource, global, windowMs, maxConcurrent, maxSources, now });
    this.sources = new Map(); // key -> ascending attempt times
    this.globalTimes = [];
    this.active = 0;
  }

  prune(times, t) {
    while (times.length && times[0] <= t - this.windowMs) times.shift();
  }

  retryAfter(times, t) {
    return Math.max(1, Math.ceil((times[0] + this.windowMs - t) / 1000));
  }

  /** Returns { ok: true, release } or { ok: false, retryAfterSec }. A successful acquire counts as one attempt. */
  tryAcquire(ip) {
    const t = this.now();
    const key = sourceKey(ip);
    let times = this.sources.get(key);
    if (times) {
      this.prune(times, t);
      if (!times.length) {
        this.sources.delete(key);
        times = undefined;
      }
    }
    if (times && times.length >= this.perSource) return { ok: false, retryAfterSec: this.retryAfter(times, t) };
    this.prune(this.globalTimes, t);
    if (this.globalTimes.length >= this.global) return { ok: false, retryAfterSec: this.retryAfter(this.globalTimes, t) };
    if (this.active >= this.maxConcurrent) return { ok: false, retryAfterSec: 1 };
    if (!times && this.sources.size >= this.maxSources) {
      for (const [k, v] of this.sources) {
        this.prune(v, t);
        if (!v.length) this.sources.delete(k);
      }
      if (this.sources.size >= this.maxSources) return { ok: false, retryAfterSec: Math.ceil(this.windowMs / 1000) };
    }
    if (!times) {
      times = [];
      this.sources.set(key, times);
    }
    times.push(t);
    this.globalTimes.push(t);
    this.active += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.active -= 1;
      },
    };
  }
}
