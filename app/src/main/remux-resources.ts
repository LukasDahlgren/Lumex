import { statfs } from "node:fs/promises";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
export const MAX_TRANSFER_WORKERS = 2;
export const UNKNOWN_REMUX_INPUT_BYTES = GiB;
export const REMUX_STALL_MS = 3 * 60_000;
const MAX_REMUX_INPUT_BYTES = 256 * GiB;
const DISK_HEADROOM = 256n * BigInt(MiB);

export function remuxOutputLimit(inputBytes = UNKNOWN_REMUX_INPUT_BYTES): number {
  if (!Number.isSafeInteger(inputBytes) || inputBytes <= 0 || inputBytes > MAX_REMUX_INPUT_BYTES) {
    throw new Error("Remux input size must be between 1 byte and 256 GiB.");
  }
  return inputBytes + Math.max(512 * 1024, Math.ceil(inputBytes / 4));
}

export function deepCleanOutputLimit(inputBytes = UNKNOWN_REMUX_INPUT_BYTES): number {
  // Validate input size as for remuxing, but allow quality-based encoders to
  // expand an already highly compressed source. Keep a finite reservation and
  // the same absolute ceiling as the largest supported remux output (320 GiB).
  remuxOutputLimit(inputBytes);
  return Math.min(320 * GiB, Math.max(64 * MiB, inputBytes * 4));
}

export function remuxDeadlineMs(inputBytes = UNKNOWN_REMUX_INPUT_BYTES): number {
  return Math.min(12 * 60 * 60_000, 30 * 60_000 + Math.ceil(inputBytes / (8 * MiB) * 1000));
}

// Each worker reserves its full remaining growth on the destination volume.
// The volume identity and available-space snapshot must describe the same directory.
const reservations = new Map<number, Set<{ remaining: bigint }>>();

export async function reserveRemuxSpace(directory: string, device: number, limit: number, minimum = limit) {
  if (!Number.isSafeInteger(minimum) || minimum <= 0 || minimum > limit) throw new Error("Invalid minimum output size.");
  const pending = reservations.get(device) ?? new Set<{ remaining: bigint }>();
  const reservation = { remaining: BigInt(limit) };
  const checkSpace = async (initial = false) => {
    // Filesystem availability is sampled after the size observation, so writes
    // racing a sample may be counted twice but cannot free up phantom space.
    let required = DISK_HEADROOM;
    for (const other of pending) required += other.remaining;
    const stats = await statfs(directory, { bigint: true });
    const free = stats.bavail * stats.bsize;
    if (initial && free < required && minimum < limit) {
      // Only shrink our own initial reservation. Leave half the spare room
      // for fluctuations in free space so the next check doesn't immediately fail.
      required -= reservation.remaining - BigInt(minimum);
      if (free >= required) {
        reservation.remaining = BigInt(minimum) + (free - required) / 2n;
      }
    }
    if (free < required) {
      const need = (Math.ceil(Number(required) / GiB * 100) / 100).toFixed(2);
      const have = (Math.floor(Number(free) / GiB * 100) / 100).toFixed(2);
      throw new Error(`Not enough free disk space. Active transfers need ${need} GiB on the destination drive, with ${have} GiB available.`);
    }
  };
  // Register before awaiting statfs, so concurrent admissions see each other.
  pending.add(reservation);
  reservations.set(device, pending);
  const release = () => {
    pending.delete(reservation);
    if (!pending.size && reservations.get(device) === pending) reservations.delete(device);
  };
  try {
    await checkSpace(true);
  } catch (error) {
    release();
    throw error;
  }
  const limitBytes = reservation.remaining;
  return {
    limit: Number(limitBytes),
    release,
    async check(size: bigint) {
      if (size >= limitBytes) throw new Error("Remux output reached its size limit.");
      reservation.remaining = limitBytes - size;
      await checkSpace();
    },
  };
}
