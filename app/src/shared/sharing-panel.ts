/** What the macOS menu bar sharing panel shows, and the few things it may ask the main process to do. */
import type { SharingDelivery } from "./types";

export type SharingPanelSwitch = "browser" | "tv" | "dlna";

export interface SharingPanelStream {
  id: string;
  source: SharingPanelSwitch;
  title: string;
  device: string;
  status: string;
  delivery: SharingDelivery;
  /** What the original file is, e.g. "4K" and "HDR10". Absent when the movie was never probed. */
  resolution?: string;
  hdr?: string;
  /** What a converted stream was asked for, e.g. "1080p" or "20 Mbps". */
  target?: string;
  bitsPerSecond: number;
  positionSec?: number;
  durationSec?: number;
  /** Set for browser streams, which can be stopped one at a time. */
  playbackId?: string;
}

export interface SharingPanelState {
  switches: Record<SharingPanelSwitch, { on: boolean; busy: boolean; error?: string }>;
  pairingCode?: string;
  /** TVs waiting for approval. */
  pending: Array<{ ip: string; name: string }>;
  streams: SharingPanelStream[];
  bitsPerSecond: number;
}

export type SharingPanelAction =
  | { type: "switch"; name: SharingPanelSwitch; on: boolean }
  | { type: "stop-stream"; playbackId: string }
  | { type: "answer-tv"; ip: string; decision: "allow-once" | "remember" | "block" }
  | { type: "open-sharing" }
  | { type: "open-lumex" }
  | { type: "quit" };

export interface SharingPanelActionResult {
  ok: boolean;
  message?: string;
}

export interface SharingPanelBridge {
  getState: () => Promise<SharingPanelState>;
  act: (action: SharingPanelAction) => Promise<SharingPanelActionResult>;
  setHeight: (height: number) => void;
  onState: (cb: (state: SharingPanelState) => void) => void;
}
