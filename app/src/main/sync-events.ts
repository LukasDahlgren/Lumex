export interface QueuedEdit { endpoint: string; payload: Record<string, unknown> }
export type SyncSink = (endpoint: string, payload: Record<string, unknown>, immediate?: boolean) => void;
/** Held in the outbox until the server reports the "track-names" feature. */
export const TRACK_NAMES_ENDPOINT = "/api/playback-settings/track-names";
let sink: SyncSink | null = null;
let batchSink: ((edits: QueuedEdit[]) => void) | null = null;
export function hasSyncSink(): boolean { return sink !== null; }
export function setSyncSink(next: SyncSink | null, nextBatch: ((edits: QueuedEdit[]) => void) | null = null): void {
  sink = next;
  batchSink = nextBatch;
}
export function isSharedPath(value: string): boolean { return Boolean(value) && !value.startsWith("@local/"); }
function isLocalEdit(payload: Record<string, unknown>): boolean {
  return ["path", "oldPath", "newPath", "Path"].some((key) => typeof payload[key] === "string" && !isSharedPath(payload[key] as string));
}
export function queueSync(endpoint: string, payload: Record<string, unknown>, immediate = false): void {
  if (!isLocalEdit(payload)) sink?.(endpoint, payload, immediate);
}
/** Queues many edits with one outbox write: all of them, or none if it throws. */
export function queueSyncBatch(edits: QueuedEdit[]): void {
  const shared = edits.filter((edit) => !isLocalEdit(edit.payload));
  if (!shared.length) return;
  if (batchSink) batchSink(shared);
  else for (const { endpoint, payload } of shared) sink?.(endpoint, payload);
}
