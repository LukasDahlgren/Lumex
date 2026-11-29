import { ipcMain, type BrowserWindow, type IpcMainEvent, type WebContents } from "electron";
import { randomUUID } from "node:crypto";
import type { HdrPromptOptions } from "../shared/types";

const pending = new WeakMap<WebContents, () => void>();

/** Ask the app's renderer and cancel safely if its window closes or reloads. */
export function showHdrPrompt(window: BrowserWindow | null, options: HdrPromptOptions): Promise<number> {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()
    || window.webContents.isLoadingMainFrame()) return Promise.resolve(options.cancelId);
  const contents = window.webContents;
  pending.get(contents)?.();
  return new Promise((resolve) => {
    const id = randomUUID();
    const finish = (choice: number) => {
      ipcMain.removeListener("gwatch:hdr-prompt-response", respond);
      contents.removeListener("destroyed", cancel);
      contents.removeListener("render-process-gone", cancel);
      contents.removeListener("did-start-navigation", navigate);
      pending.delete(contents);
      resolve(choice);
    };
    const cancel = () => finish(options.cancelId);
    const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace) cancel();
    };
    const respond = (event: IpcMainEvent, responseId: unknown, choice: unknown) => {
      if (event.sender !== contents || event.senderFrame !== contents.mainFrame || responseId !== id
        || typeof choice !== "number" || !Number.isInteger(choice) || choice < 0 || choice >= options.buttons.length) return;
      finish(choice);
    };
    pending.set(contents, cancel);
    ipcMain.on("gwatch:hdr-prompt-response", respond);
    contents.once("destroyed", cancel);
    contents.once("render-process-gone", cancel);
    contents.on("did-start-navigation", navigate);
    try { contents.send("gwatch:hdr-prompt", { ...options, id }); }
    catch { cancel(); }
  });
}
