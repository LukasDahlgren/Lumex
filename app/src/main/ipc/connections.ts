import { getSyncStatus, startCloudSync } from "../cloud-sync";
import { chooseCloudRemote, listCloudRemotes } from "../cloud-remote";
import { getSyncConnectionStatus, removeSyncConnection, saveSyncConnection, testSyncConnection } from "../sync-connection";
import { getTmdbKeyStatus, removeTmdbKey, saveTmdbKey } from "../tmdb-key";
import type { SyncConnectionResult, TmdbKeyResult } from "../../shared/types";
import type { IpcContext } from "./shared";

/** TMDB key, sync server and cloud storage. Keys and tokens only go in; the renderer gets their status. */
export function registerConnectionIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow } = ctx;

  /** Changes run one at a time, so a slow check cannot undo a later choice. */
  let last: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(change: () => T | Promise<T>): Promise<T> => {
    const run = last.then(change);
    last = run.catch(() => undefined);
    return run;
  };
  const send = (channel: string, payload: unknown): void => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };

  const tmdbChanged = (result: TmdbKeyResult): TmdbKeyResult => {
    if (result.ok) {
      send("lumex:tmdb-key-changed", result.status);
      send("lumex:cloud-state", { reload: true }); // Asks for the missing posters again.
    }
    return result;
  };
  handleTrusted("lumex:getTmdbKeyStatus", () => getTmdbKeyStatus());
  handleTrusted("lumex:saveTmdbKey", (_event, key: unknown) => inOrder(async () => tmdbChanged(await saveTmdbKey(key))));
  handleTrusted("lumex:removeTmdbKey", () => inOrder(() => tmdbChanged(removeTmdbKey())));

  const syncChanged = (result: SyncConnectionResult): SyncConnectionResult => {
    if (!result.ok) return result;
    startCloudSync(); // Replaces the running connection everywhere it is used.
    send("lumex:cloud-state", { reload: true });
    const problem = getSyncStatus().error;
    return problem ? { ...result, status: { ...result.status, problem } } : result;
  };
  handleTrusted("lumex:getSyncConnection", () => getSyncConnectionStatus());
  handleTrusted("lumex:testSyncConnection", (_event, connection: unknown) => testSyncConnection(connection));
  handleTrusted("lumex:saveSyncConnection", (_event, connection: unknown) => inOrder(async () => syncChanged(await saveSyncConnection(connection))));
  handleTrusted("lumex:removeSyncConnection", () => inOrder(() => syncChanged(removeSyncConnection())));

  handleTrusted("lumex:listCloudRemotes", () => listCloudRemotes());
  handleTrusted("lumex:chooseCloudRemote", (_event, name: unknown) => inOrder(() => chooseCloudRemote(name)));
}
