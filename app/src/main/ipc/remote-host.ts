import path from "node:path";
import { app, powerMonitor } from "electron";
import type { RemoteHostActionResponse, RemoteHostConnectRequest, RemoteHostState } from "../../shared/types";
import { getDataDir } from "../config";
import { diagnosticLog } from "../diagnostic-log";
import { isLabEnabled, labDisabledError } from "../labs";
import { isPlayerBusy } from "../player";
import { getRemoteHosts, refreshRemoteHosts, sendRemoteAction } from "../remote-control";
import {
  checkRemoteHost,
  connectRemoteHost,
  connectSavedRemoteHost,
  disconnectRemoteHost,
  forgetRemoteHost,
  getRemoteHostState,
  handleRemoteHostWake,
  isRemoteHostStreaming,
  onRemoteHostStateChange,
  setRemoteHostAuto,
  testRemoteHost,
} from "../remote-host";
import { RemoteHostPicker } from "../remote-host-auto";
import { sendMagicPackets } from "../wake-on-lan";
import { errorMessage, type IpcContext } from "./shared";

/** The owner's other computers that allow control and say where they share, each with its web address. */
async function findSharingComputers() {
  if (!isLabEnabled("remoteHost")) return [];
  await refreshRemoteHosts({ watch: false });
  return getRemoteHosts().map(({ deviceId, publicUrl, macs = [] }) => {
    const url = publicUrl && URL.canParse(publicUrl) ? new URL(publicUrl).origin : "";
    return { deviceId, url, macs };
  });
}

/**
 * Wake-on-LAN only works from the sleeping computer's own network. This computer may be elsewhere, so it
 * sends the packet itself and also asks every other computer that is on.
 */
async function wakeComputer(macs: string[]): Promise<boolean> {
  if (!isLabEnabled("remoteHost")) return false;
  const here = sendMagicPackets(macs).catch(() => false);
  const others = await findSharingComputers().catch(() => []);
  const helpers = others.filter((computer) => !computer.macs.some((mac) => macs.includes(mac)));
  const answers = await Promise.all(helpers.map(({ deviceId }) => sendRemoteAction(deviceId, { type: "wake", macs })
    .catch((err: unknown) => ({ ok: false, message: errorMessage(err) }))));
  diagnosticLog("app", `[RemoteHost] Wake-up for the first choice: sent here=${await here}, asked ${answers.length} other computers, ` +
    `${answers.filter((a) => a.ok).length} sent it${answers.flatMap((a) => (a.ok || !a.message ? [] : [` (${a.message})`])).join("")}`);
  return answers.some((a) => a.ok);
}

let picker: RemoteHostPicker | null = null;
let pickerListenersAttached = false;
let storedGetMainWindow: IpcContext["getMainWindow"] | null = null;

/** Starts choosing the computer to stream from. Call once the IPC handlers are registered. */
export function startRemoteHostPicker(getMainWindow?: IpcContext["getMainWindow"]): void {
  if (getMainWindow) storedGetMainWindow = getMainWindow;
  if (!isLabEnabled("remoteHost")) return;
  const resolveWindow = storedGetMainWindow ?? (() => null);
  if (picker) {
    picker.start();
    return;
  }
  const auto = picker = new RemoteHostPicker({
    file: () => path.join(getDataDir(), "remote-host-auto.json"),
    getState: getRemoteHostState,
    check: checkRemoteHost,
    connect: connectSavedRemoteHost,
    disconnect: disconnectRemoteHost,
    isBusy: () => isPlayerBusy() || isRemoteHostStreaming(),
    isInUse: () => {
      const win = resolveWindow();
      return Boolean(win && !win.isDestroyed() && win.isFocused());
    },
    findMacs: findSharingComputers,
    wake: wakeComputer,
    onChange: setRemoteHostAuto,
  });
  if (!pickerListenersAttached) {
    pickerListenersAttached = true;
    powerMonitor.on("resume", () => { if (isLabEnabled("remoteHost")) picker?.noteResume(); });
    // Only the library window counts: the menu bar panel is not a reason to wake another computer.
    app.on("browser-window-focus", (_event, win) => {
      if (isLabEnabled("remoteHost") && win === (storedGetMainWindow?.() ?? null)) picker?.noteUse();
    });
  }
  auto.start();
}

export function stopRemoteHostPicker(): void {
  picker?.stop();
}

function remoteHostDisabledResponse(): RemoteHostActionResponse {
  return { ok: false, state: getRemoteHostState(), error: labDisabledError("remoteHost") };
}

export function registerRemoteHostIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow } = ctx;

  onRemoteHostStateChange((state) => {
    if (isLabEnabled("remoteHost")) picker?.noteState(state);
    const win = getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send("lumex:remoteHostState", getRemoteHostState());
  });
  powerMonitor?.on?.("resume", () => { if (isLabEnabled("remoteHost")) handleRemoteHostWake(); });

  handleTrusted("lumex:setRemoteHostAuto", (_event, change: unknown): RemoteHostState => {
    if (!isLabEnabled("remoteHost")) {
      return { ...getRemoteHostState(), error: labDisabledError("remoteHost") };
    }
    picker?.set(change && typeof change === "object" ? change : {});
    return getRemoteHostState();
  });

  handleTrusted("lumex:getRemoteHostState", (): RemoteHostState => getRemoteHostState());

  handleTrusted(
    "lumex:connectRemoteHost",
    async (_event, req: RemoteHostConnectRequest): Promise<RemoteHostActionResponse> => {
      if (!isLabEnabled("remoteHost")) return remoteHostDisabledResponse();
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
      if (!isLabEnabled("remoteHost")) return remoteHostDisabledResponse();
      try {
        picker?.chooseByHand();
        return await disconnectRemoteHost();
      } catch (err) {
        return { ok: false, state: getRemoteHostState(), error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:testRemoteHost",
    async (): Promise<RemoteHostActionResponse> => {
      if (!isLabEnabled("remoteHost")) return remoteHostDisabledResponse();
      try {
        const state = getRemoteHostState();
        if (picker && !state.enabled && state.auto.enabled && state.savedHosts.length) {
          const woke = await picker.checkNow();
          const found = getRemoteHostState();
          if (found.connected) return { ok: true, state: found };
          return { ok: false, state: found, error: woke
            ? "None of your computers answered yet. Lumex is waking your first choice and switches to it when it is up."
            : "None of your computers answered." };
        }
        return await testRemoteHost();
      } catch (err) {
        return { ok: false, state: getRemoteHostState(), error: errorMessage(err) };
      }
    },
  );

  const savedHostAction = (channel: string, run: (url: string) => Promise<RemoteHostActionResponse>) =>
    handleTrusted(channel, async (_event, url: unknown): Promise<RemoteHostActionResponse> => {
      if (!isLabEnabled("remoteHost")) return remoteHostDisabledResponse();
      try {
        return await run(typeof url === "string" ? url : "");
      } catch (err) {
        return { ok: false, state: getRemoteHostState(), error: errorMessage(err) };
      }
    });
  savedHostAction("lumex:connectSavedRemoteHost", (url) => {
    picker?.chooseByHand();
    return connectSavedRemoteHost(url);
  });
  savedHostAction("lumex:forgetRemoteHost", (url) => forgetRemoteHost(url));
}
