export type SyncSink = (endpoint: string, payload: Record<string, unknown>, immediate?: boolean) => void;
/** Held in the outbox until the server reports the "track-names" feature. */
export const TRACK_NAMES_ENDPOINT = "/api/playback-settings/track-names";
let sink: SyncSink | null = null;
export function hasSyncSink(): boolean { return sink !== null; }
export function setSyncSink(next: SyncSink | null): void { sink = next; }
export function isSharedPath(value: string): boolean { return Boolean(value) && !value.startsWith("@local/"); }
export function queueSync(endpoint: string, payload: Record<string, unknown>, immediate = false): void {
  for (const key of ["path", "oldPath", "newPath", "Path"]) {
    if (typeof payload[key] === "string" && !isSharedPath(payload[key] as string)) return;
  }
  sink?.(endpoint, payload, immediate);
}
