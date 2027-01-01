/** What the macOS menu bar sharing panel shows, and the few things it may ask the main process to do. */
import type { BrowserAccessMode, SharingDelivery } from "./types";

/** "tv" was the removed TV app. Older versions of Lumex still send and read it. */
export type SharingPanelSwitch = "browser" | "tv" | "dlna" | "home" | "away";

/** One sharing switch as the panel and remotes see it. */
export interface SharingSwitchState {
  on: boolean;
  busy: boolean;
  error?: string;
}

/** Away from home is the owner's domain once that is set up, and Tailscale otherwise. */
export type SharingAwayKind = "tailscale" | "domain";

export interface SharingPanelStream {
  id: string;
  source: "browser" | "tv" | "dlna";
  title: string;
  device: string;
  status: string;
  delivery: SharingDelivery;
  /** What the original file is, e.g. "4K" and "HDR10". Absent when the movie was never probed. */
  resolution?: string;
  hdr?: string;
  /** Public https address of the movie's poster, as the host reports it. */
  posterUrl?: string;
  /** The poster as a small data: image, which this Mac adds for its own panel. */
  poster?: string;
  /** What a converted stream was asked for, e.g. "1080p" or "20 Mbps". */
  target?: string;
  bitsPerSecond: number;
  positionSec?: number;
  durationSec?: number;
  /** Set for browser streams, which can be stopped one at a time. */
  playbackId?: string;
}

/** The quality limit a host puts on converted streams: DLNA. 0 is no limit. */
export interface SharingLimit {
  maxBitrateMbps: number;
  maxResolution: 0 | 720 | 1080;
}

/** What one computer is sharing. The same shape describes this computer and a remote one. */
export interface HostSharing {
  switches: Record<"browser" | "tv" | "dlna", SharingSwitchState>;
  streams: SharingPanelStream[];
  bitsPerSecond: number;
  /** TVs waiting for approval. */
  pending: Array<{ ip: string; name: string }>;
  /** Absent when the host runs an older Lumex, like the fields below. */
  limit?: SharingLimit;
  health?: { driveBitsPerSecond: number; conversions: number; maxConversions: number };
  /** Who can reach browser streaming ("tailscale" or "public"), when the host's gateway reports it. */
  accessMode?: BrowserAccessMode;
  /** The https address of browser streaming, while it is on. */
  publicUrl?: string;
  /** Network hardware addresses, so another computer at home can wake this one. */
  macs?: string[];
  /** At home, matching the Sharing page. Absent on a host with an older Lumex. */
  home?: SharingSwitchState;
  /** Away from home, matching the Sharing page. Absent on a host with an older Lumex. */
  away?: SharingSwitchState;
  /** What Away from home turns on. Absent on a host with an older Lumex. */
  awayKind?: SharingAwayKind;
}

/** Another computer that allows control, as it last reported itself. */
export interface RemoteHostSharing extends HostSharing {
  deviceId: string;
  deviceName: string;
  /** How its latest commands went. */
  results: Array<{ id: string; ok: boolean; message?: string }>;
}

export interface SharingPanelComputer {
  /** Remote device ID, or "" for this Mac. */
  id: string;
  name: string;
  /** Set for remote computers; omitted for this Mac. */
  online?: boolean;
}

export interface SharingPanelTransfer {
  id: string;
  title: string;
  kind: string;
  status: "queued" | "running" | "paused";
  /** 0..100 when known. */
  percent?: number;
  bytesPerSecond?: number;
  etaSec?: number;
  /** Set when the transfer runs on another synced computer. */
  deviceName?: string;
}

export interface SharingPanelState extends HostSharing {
  /** The computers to pick between (including this Mac when a remote host is known). Empty when only this Mac exists. */
  computers: SharingPanelComputer[];
  /** The computer shown; "" is this Mac. */
  computer: string;
  /** Set when `computer` is a remote host. While it is offline the sharing fields are empty and off. */
  host?: { name: string; online: boolean; lastSeenAt?: number };
  /** Active local and synced transfers (queued, running, paused). */
  transfers: SharingPanelTransfer[];
}

/** What the panel may ask of the computer it shows. A remote computer accepts only these. */
export type HostAction =
  | { type: "switch"; name: SharingPanelSwitch; on: boolean }
  | { type: "stop-stream"; playbackId: string }
  | { type: "answer-tv"; ip: string; decision: "allow-once" | "remember" | "block" }
  | ({ type: "set-limit" } & SharingLimit)
  | { type: "set-access-mode"; mode: BrowserAccessMode }
  /** Wake a sleeping computer on the host's network. */
  | { type: "wake"; macs: string[] };

export type SharingPanelAction =
  | HostAction
  | { type: "choose-computer"; id: string }
  /** Stop showing a host that is gone, and show this Mac until a host appears again. */
  | { type: "forget-host" }
  | { type: "copy-link" }
  | { type: "open-sharing" }
  | { type: "open-lumex" }
  | { type: "quit" };

export interface SharingPanelActionResult {
  ok: boolean;
  message?: string;
}

export interface SharingPanelBridge {
  getState: () => Promise<SharingPanelState>;
  /** `computer` is the one the panel showed when it was clicked. */
  act: (action: SharingPanelAction, computer: string) => Promise<SharingPanelActionResult>;
  setHeight: (height: number) => void;
  onState: (cb: (state: SharingPanelState) => void) => void;
}
