import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  LumexOverlayBridge,
  OverlayCommand,
  OverlayPlaybackState,
  OverlayUiEvent,
} from "../shared/types";

const api: LumexOverlayBridge = {
  onState: (cb) => {
    const handler = (_event: IpcRendererEvent, state: OverlayPlaybackState) => {
      try {
        cb(state);
      } catch {
        // Ignore renderer callback errors
      }
    };
    ipcRenderer.on("lumex-overlay:state", handler);
    return () => ipcRenderer.removeListener("lumex-overlay:state", handler);
  },
  onEvent: (cb) => {
    const handler = (_event: IpcRendererEvent, payload: OverlayUiEvent) => {
      try {
        cb(payload);
      } catch {
        // Ignore renderer callback errors
      }
    };
    ipcRenderer.on("lumex-overlay:event", handler);
    return () => ipcRenderer.removeListener("lumex-overlay:event", handler);
  },
  command: (cmd: OverlayCommand) => ipcRenderer.invoke("lumex-overlay:command", cmd),
  setInteractive: (interactive: boolean) => ipcRenderer.send("lumex-overlay:interactive", Boolean(interactive)),
  getStats: () => ipcRenderer.invoke("lumex-overlay:getStats"),
  getSpriteUrl: () => ipcRenderer.invoke("lumex-overlay:getSpriteUrl"),
  dragWindow: (dx: number, dy: number) => ipcRenderer.send("lumex-overlay:drag", dx, dy),
};

contextBridge.exposeInMainWorld("lumexOverlay", api);
