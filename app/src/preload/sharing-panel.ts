import { contextBridge, ipcRenderer } from "electron";
import type { SharingPanelBridge, SharingPanelState } from "../shared/sharing-panel";

// The menu bar panel gets only these calls, not the library window's bridge.
const api: SharingPanelBridge = {
  getState: () => ipcRenderer.invoke("lumex-panel:get-state"),
  act: (action, computer) => ipcRenderer.invoke("lumex-panel:act", action, computer),
  setHeight: (height) => ipcRenderer.send("lumex-panel:height", height),
  onState: (cb) => {
    ipcRenderer.on("lumex-panel:state", (_event, state: SharingPanelState) => cb(state));
  },
};

contextBridge.exposeInMainWorld("lumexPanel", api);
