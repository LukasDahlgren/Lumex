import type { BrowserAccessMode, WebShareManagementActionResult } from "../shared/types";

export const BROWSER_SHARE_ARG = "--browser-share";
export const SHOW_WINDOW_ARG = "--show-window";

export function hasBrowserShareArg(argv: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(argv)) return false;
  return argv.includes(BROWSER_SHARE_ARG);
}

export function hasShowWindowArg(argv: readonly string[] | null | undefined): boolean {
  if (!Array.isArray(argv)) return false;
  return argv.includes(SHOW_WINDOW_ARG);
}

/**
 * `Lumex.exe --quit` asks the running Lumex to quit without the close prompt (used by update:win).
 * It goes through the single-instance handoff, so it also reaches a Lumex that Task Scheduler
 * started at logon, which a normal shell's taskkill cannot close.
 */
export const QUIT_ARG = "--quit";

export function hasQuitArg(argv: readonly string[] | null | undefined): boolean {
  return Array.isArray(argv) && argv.includes(QUIT_ARG);
}

const ACCESS_ARG_PREFIX = "--browser-access=";

/**
 * `Lumex.exe --browser-access=tailscale|public` changes who can reach Browser access in the running Lumex
 * (used by Fleet). Like `--quit`, it does nothing when Lumex isn't running. Null when the value is unknown.
 */
export function browserAccessArg(argv: readonly string[] | null | undefined): BrowserAccessMode | null | undefined {
  const arg = Array.isArray(argv) ? argv.find((a) => typeof a === "string" && a.startsWith(ACCESS_ARG_PREFIX)) : undefined;
  if (arg === undefined) return undefined;
  const mode = arg.slice(ACCESS_ARG_PREFIX.length);
  return mode === "tailscale" || mode === "public" ? mode : null;
}

export interface QuitConfirmRequest {
  canBackground: boolean;
  hasTransfers: boolean;
  hasBrowserShare: boolean;
}

export interface QuitConfirmContent {
  title: string;
  message: string;
  backgroundHint: string;
  quitLabel: string;
  keepLabel: string;
  backgroundLabel: string;
}

export function buildQuitConfirmContent(req: QuitConfirmRequest): QuitConfirmContent {
  const keepLabel = req.canBackground ? "Keep open" : "Keep running";
  const backgroundLabel = "Run in background";

  if (req.hasTransfers && req.hasBrowserShare) {
    return {
      title: "Lumex is active",
      message:
        "Lumex has active transfers and browser access running. Quitting will cancel active transfers, stop browser access, and sign out active browser sessions.",
      backgroundHint: "Run in background to hide the window and keep transfers and browser access running from the tray.",
      quitLabel: "Quit and stop all",
      keepLabel,
      backgroundLabel,
    };
  }

  if (req.hasBrowserShare) {
    return {
      title: "Browser access is running",
      message:
        "Browser access is currently running. Quitting will stop browser access and sign out active browser sessions.",
      backgroundHint: "Run in background to hide the window and keep browser access running from the tray.",
      quitLabel: "Quit and stop browser access",
      keepLabel,
      backgroundLabel,
    };
  }

  return {
    title: "Lumex transfers in progress",
    message: "Lumex has active downloads or uploads. Quitting will cancel active and queued transfers.",
    backgroundHint: "Run in background to hide the window and keep transferring from the tray.",
    quitLabel: "Quit and cancel transfers",
    keepLabel,
    backgroundLabel,
  };
}

export interface BrowserShareRetryDeps {
  isViewerEnabled: () => boolean;
  enableViewer: () => Promise<WebShareManagementActionResult>;
  isStopped?: () => boolean;
  log?: (message: string) => void;
}

export interface BrowserShareRetryOptions {
  maxWaitMs?: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface BrowserShareRetryResult {
  ok: boolean;
  alreadyEnabled?: boolean;
  cancelled?: boolean;
  attempts: number;
  message?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * Enable Browser access on startup, retrying while the local gateway service finishes booting.
 * Stops early if the gateway is reachable but has no password configured yet.
 */
export async function enableBrowserShareWithRetry(
  deps: BrowserShareRetryDeps,
  options: BrowserShareRetryOptions = {},
): Promise<BrowserShareRetryResult> {
  if (deps.isViewerEnabled()) {
    return { ok: true, alreadyEnabled: true, attempts: 0 };
  }

  const maxWaitMs = Math.max(0, options.maxWaitMs ?? 30_000);
  const intervalMs = Math.max(50, options.intervalMs ?? 1_000);
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const deadline = now() + maxWaitMs;
  let attempts = 0;
  let lastMessage = "Could not start browser access.";

  while (!deps.isStopped?.()) {
    if (deps.isViewerEnabled()) {
      return { ok: true, alreadyEnabled: true, attempts };
    }
    attempts += 1;
    let res: WebShareManagementActionResult;
    try {
      res = await deps.enableViewer();
    } catch (err) {
      res = { ok: false, error: "unavailable", message: err instanceof Error ? err.message : String(err) };
    }
    if (res.ok) {
      deps.log?.(`[BrowserShare] Enabled automatically on attempt ${attempts}.`);
      return { ok: true, attempts };
    }
    lastMessage = res.message || lastMessage;

    const gateway = res.state?.gateway;
    if (gateway?.reachable === true && gateway.passwordConfigured === false) {
      deps.log?.(`[BrowserShare] Auto-start stopped: ${lastMessage}`);
      return { ok: false, attempts, message: lastMessage };
    }

    const remaining = deadline - now();
    if (remaining <= 0 || deps.isStopped?.()) {
      break;
    }
    await sleep(Math.min(intervalMs, remaining));
  }

  if (deps.isStopped?.()) {
    return { ok: false, cancelled: true, attempts, message: "Cancelled." };
  }
  deps.log?.(`[BrowserShare] Auto-start failed after ${attempts} attempt(s): ${lastMessage}`);
  return { ok: false, attempts, message: lastMessage };
}

export interface StopBrowserShareForQuitDeps {
  closeViewerNow: () => void;
  endAllSessions: () => Promise<boolean>;
  timeoutMs?: number;
}

/**
 * Closes the loopback browser viewer immediately and best-effort ends active gateway sessions
 * without letting an unreachable gateway block quitting.
 */
export async function stopBrowserShareForQuit(deps: StopBrowserShareForQuitDeps): Promise<boolean> {
  deps.closeViewerNow();
  const timeoutMs = Math.max(100, deps.timeoutMs ?? 2_500);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race<boolean>([
      deps.endAllSessions().catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
