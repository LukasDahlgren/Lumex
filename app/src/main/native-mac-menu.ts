/**
 * Loader for the macOS-only native SwiftUI Liquid Glass menu bar popover addon
 * (`assets/mac-menu/lumex-mac-menu.node`). Returns null on non-macOS platforms or when the
 * addon has not been built, so `sharing-panel.ts` cleanly falls back to its BrowserWindow panel.
 */
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import type { SharingPanelActionResult, SharingPanelState } from "../shared/sharing-panel";

export type NativeMacMenuEvent =
  | { type: "opened" }
  | { type: "closed" }
  | { type: "right-click" }
  | { type: "action"; requestId: string; computer: string; action: unknown };

interface RawNativeMacMenuAddon {
  init(iconPath: string, tooltip: string, onEvent: (eventJson: string) => void): boolean;
  setState(stateJson: string): void;
  resolveAction(requestId: string, resultJson: string): void;
  setTooltip(tooltip: string): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
  destroy(): void;
}

export interface NativeMacMenuHandle {
  setState(state: SharingPanelState): void;
  resolveAction(requestId: string, result: SharingPanelActionResult): void;
  setTooltip(tooltip: string): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
  destroy(): void;
}

function resolveAddonPath(): string | null {
  if (process.platform !== "darwin") return null;
  const candidates = [
    ...(process.resourcesPath
      ? [
          path.join(process.resourcesPath, "app.asar.unpacked", "assets", "mac-menu", "lumex-mac-menu.node"),
          path.join(process.resourcesPath, "assets", "mac-menu", "lumex-mac-menu.node"),
        ]
      : []),
    ...(app && typeof app.getAppPath === "function"
      ? [path.join(app.getAppPath(), "assets", "mac-menu", "lumex-mac-menu.node")]
      : []),
    path.resolve(__dirname, "..", "..", "assets", "mac-menu", "lumex-mac-menu.node"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Try next location.
    }
  }
  return null;
}

function parseEvent(raw: string): NativeMacMenuEvent | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.type === "opened" || parsed.type === "closed" || parsed.type === "right-click") {
      return { type: parsed.type };
    }
    if (parsed.type === "action" && typeof parsed.requestId === "string") {
      return {
        type: "action",
        requestId: parsed.requestId,
        computer: typeof parsed.computer === "string" ? parsed.computer : "",
        action: parsed.action,
      };
    }
  } catch {
    // Ignore malformed event strings.
  }
  return null;
}

export function createNativeMacMenu(
  iconPath: string,
  tooltip: string,
  onEvent: (event: NativeMacMenuEvent) => void,
): NativeMacMenuHandle | null {
  const addonPath = resolveAddonPath();
  if (!addonPath) return null;

  let addon: RawNativeMacMenuAddon;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    addon = require(addonPath) as RawNativeMacMenuAddon;
  } catch (err) {
    console.warn("[mac-menu] Could not load native menu addon; using fallback panel:", err);
    return null;
  }

  try {
    const ok = addon.init(iconPath, tooltip, (rawJson) => {
      const event = parseEvent(rawJson);
      if (event) onEvent(event);
    });
    if (!ok) return null;
  } catch (err) {
    console.warn("[mac-menu] Native menu init failed; using fallback panel:", err);
    return null;
  }

  let destroyed = false;
  return {
    setState(state) {
      if (destroyed) return;
      try {
        addon.setState(JSON.stringify(state));
      } catch {
        // Ignore serialization/bridge errors during teardown.
      }
    },
    resolveAction(requestId, result) {
      if (destroyed) return;
      try {
        addon.resolveAction(requestId, JSON.stringify(result));
      } catch {
        // Ignore teardown errors.
      }
    },
    setTooltip(nextTooltip) {
      if (destroyed) return;
      try {
        addon.setTooltip(nextTooltip);
      } catch {
        // Ignore teardown errors.
      }
    },
    open() {
      if (!destroyed) addon.open();
    },
    close() {
      if (!destroyed) addon.close();
    },
    isOpen() {
      return !destroyed && Boolean(addon.isOpen());
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      try {
        addon.destroy();
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}
