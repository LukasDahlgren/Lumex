/**
 * Lets Fleet, the owner's dashboard, show and control sharing on this computer. Fleet's agent runs here and
 * asks over loopback; it reaches nothing but the actions in HostAction, checked like those of any other remote.
 *
 * The port and a key made at every start are in a file only this user can read (the data folder is private).
 * Nothing is saved from here: the actions change the same settings as the app itself.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { SharingPanelActionResult } from "../shared/sharing-panel";
import { getDataDir } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { writeJsonAtomicOrThrow } from "./json-file";
import { isLabEnabled, onLabsChanged } from "./labs";
import type { RemoteControlHost } from "./remote-control";
import { isHostAction, parseSharingPanelAction } from "./sharing-panel-state";

export const LOCAL_CONTROL_KEY_HEADER = "x-lumex-control-key";
const MAX_BODY_BYTES = 4096;

const controlFile = () => path.join(getDataDir(), "local-control.json");
const digest = (value: string) => createHash("sha256").update(value).digest();

let server: http.Server | null = null;
let openFile: string | null = null;
let unsubscribeLabs: (() => void) | null = null;

function reply(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw new Error("Too long.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function runAction(host: RemoteControlHost, raw: unknown): Promise<SharingPanelActionResult> {
  const action = parseSharingPanelAction(raw);
  if (!isHostAction(action)) return { ok: false, message: "Lumex doesn't know that action. It may need an update." };
  try {
    return await host.act(action);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "That did not work." };
  }
}

/** Resolves once Fleet can connect. A failure is only logged: Lumex works without it. */
export async function startLocalControl(host: RemoteControlHost, file = controlFile()): Promise<void> {
  if (!isLabEnabled("localControl")) {
    stopLocalControl();
    return;
  }
  stopLocalControl();
  unsubscribeLabs = onLabsChanged((next, prev) => {
    if (prev.localControl && !next.localControl) {
      stopLocalControl();
    }
  });
  const key = randomBytes(32).toString("base64url");
  const expected = digest(key);
  const own = http.createServer({ maxHeaderSize: 8192, requestTimeout: 10_000 }, (req, res) => {
    void (async () => {
      const { port } = own.address() as AddressInfo;
      const given = req.headers[LOCAL_CONTROL_KEY_HEADER];
      // A browser always names its page in Origin on a request like this, and no page has business here.
      const allowed = typeof given === "string" && timingSafeEqual(digest(given), expected)
        && req.headers.host === `127.0.0.1:${port}` && req.headers.origin === undefined;
      if (!allowed) return reply(res, 403, { error: "forbidden" });
      if (req.method === "GET" && req.url === "/sharing") return reply(res, 200, host.getSharing());
      if (req.method === "POST" && req.url === "/action") {
        const raw = await readBody(req).catch(() => null);
        const result = await runAction(host, raw);
        return reply(res, 200, { ...result, state: host.getSharing() });
      }
      return reply(res, 404, { error: "not_found" });
    })().catch((err) => {
      diagnosticLog("app", `[LocalControl] ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) reply(res, 500, { error: "failed" });
      else res.destroy();
    });
  });
  server = own;
  openFile = file;
  try {
    await new Promise<void>((resolve, reject) => {
      own.once("error", reject);
      own.listen(0, "127.0.0.1", resolve);
    });
    if (server !== own) return; // Quit while it was starting.
    const { port } = own.address() as AddressInfo;
    writeJsonAtomicOrThrow(file, { port, key, pid: process.pid }, { mode: 0o600 });
  } catch (err) {
    diagnosticLog("app", `[LocalControl] Could not start: ${err instanceof Error ? err.message : String(err)}`);
    if (server === own) stopLocalControl();
  }
}

export function stopLocalControl(): void {
  unsubscribeLabs?.();
  unsubscribeLabs = null;
  server?.close();
  server?.closeAllConnections();
  server = null;
  if (openFile) fs.rmSync(openFile, { force: true });
  openFile = null;
}
