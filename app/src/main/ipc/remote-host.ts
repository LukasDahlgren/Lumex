import { powerMonitor } from "electron";
import type { RemoteHostActionResponse, RemoteHostConnectRequest, RemoteHostState } from "../../shared/types";
import {
  connectRemoteHost,
  connectSavedRemoteHost,
  disconnectRemoteHost,
  forgetRemoteHost,
  getRemoteHostState,
  handleRemoteHostWake,
  onRemoteHostStateChange,
  testRemoteHost,
} from "../remote-host";
import { errorMessage, type IpcContext } from "./shared";

export function registerRemoteHostIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow } = ctx;

  onRemoteHostStateChange?.((state) => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("lumex:remoteHostState", state);
  });
  powerMonitor?.on?.("resume", () => handleRemoteHostWake?.());

  handleTrusted("lumex:getRemoteHostState", (): RemoteHostState => getRemoteHostState());

  handleTrusted(
    "lumex:connectRemoteHost",
    async (_event, req: RemoteHostConnectRequest): Promise<RemoteHostActionResponse> => {
      try {
        const url = typeof req?.url === "string" ? req.url : "";
        const password = typeof req?.password === "string" ? req.password : "";
        return await connectRemoteHost(url, password);
      } catch (err) {
        return { ok: false, state: getRemoteHostState(), error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:disconnectRemoteHost",
    async (): Promise<RemoteHostActionResponse> => {
      try {
        return await disconnectRemoteHost();
      } catch (err) {
        return { ok: false, state: getRemoteHostState(), error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:testRemoteHost",
    async (): Promise<RemoteHostActionResponse> => {
      try {
        return await testRemoteHost();
      } catch (err) {
        return { ok: false, state: getRemoteHostState(), error: errorMessage(err) };
      }
    },
  );

  const savedHostAction = (channel: string, run: (url: string) => Promise<RemoteHostActionResponse>) =>
    handleTrusted(channel, async (_event, url: unknown): Promise<RemoteHostActionResponse> => {
      try {
        return await run(typeof url === "string" ? url : "");
      } catch (err) {
        return { ok: false, state: getRemoteHostState(), error: errorMessage(err) };
      }
    });
  savedHostAction("lumex:connectSavedRemoteHost", (url) => connectSavedRemoteHost(url));
  savedHostAction("lumex:forgetRemoteHost", (url) => forgetRemoteHost(url));
}
