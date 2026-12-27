/**
 * Points Browser access's web address where the access mode needs it: this computer's Tailscale address, or
 * the home's public one. The gateway decides who gets in; this only makes the address reachable.
 * Runs only when web-share-settings.json names a Cloudflare API token file. The one existing A record is
 * updated, never created or deleted.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import type { BrowserAccessMode } from "../shared/types";
import { parseIpv4Octets } from "./lan-network";
import { isPublicIpv4 } from "./url-pipe";

const CF_API = "https://api.cloudflare.com/client/v4";
const PUBLIC_IP_URL = "https://api.ipify.org";
const REQUEST_TIMEOUT_MS = 15_000;

export type AddressSyncResult =
  | { status: "updated" | "unchanged"; address: string }
  | { status: "skipped" | "failed"; reason: string };

export interface AddressSyncOptions {
  mode: BrowserAccessMode;
  domain?: string;
  tokenFile?: string;
  fetchImpl?: typeof fetch;
  readToken?: (file: string) => string;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

/** This computer's Tailscale IPv4. Its interface also has a Tailscale IPv6, which tells it from an ISP's shared range. */
export function tailscaleIpv4(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string | null {
  for (const addresses of Object.values(interfaces)) {
    if (!addresses?.some((a) => a.address.toLowerCase().startsWith("fd7a:115c:a1e0:"))) continue;
    for (const { address } of addresses) {
      const octets = parseIpv4Octets(address);
      if (octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) return address;
    }
  }
  return null;
}

/** Never throws, and never puts the token in a reason. */
export async function syncBrowserAccessAddress(opts: AddressSyncOptions): Promise<AddressSyncResult> {
  const { mode, domain, tokenFile } = opts;
  if (!domain || !tokenFile) return { status: "skipped", reason: "automatic address changes are not set up" };
  const doFetch = opts.fetchImpl ?? fetch;

  let token: string;
  try {
    token = (opts.readToken ?? ((file) => fs.readFileSync(file, "utf8")))(tokenFile).replace(/^\uFEFF/, "").trim();
  } catch (err) {
    return { status: "failed", reason: `the Cloudflare token file can't be read (${(err as NodeJS.ErrnoException)?.code ?? "error"})` };
  }
  if (!token) return { status: "failed", reason: "the Cloudflare token file is empty" };

  const call = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const res = await doFetch(`${CF_API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null) as { success?: boolean; errors?: Array<{ message?: string }>; result: T } | null;
    if (!res.ok || !body?.success) {
      const detail = body?.errors?.map((e) => e.message).filter(Boolean).join("; ");
      throw new Error(`Cloudflare answered ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    return body.result;
  };

  try {
    let address: string | null;
    if (mode === "tailscale") {
      address = tailscaleIpv4(opts.interfaces);
      if (!address) return { status: "failed", reason: "Tailscale isn't connected on this computer" };
    } else {
      const res = await doFetch(PUBLIC_IP_URL, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      address = res.ok ? (await res.text()).trim() : "";
      if (!isPublicIpv4(address)) return { status: "failed", reason: "this home's public address could not be found" };
    }

    // The zone is the longest suffix of the domain that the token can see.
    const labels = domain.split(".");
    let zoneId: string | undefined;
    for (let i = 1; i < labels.length - 1 && !zoneId; i++) {
      zoneId = (await call<Array<{ id: string }>>(`/zones?name=${encodeURIComponent(labels.slice(i).join("."))}`))[0]?.id;
    }
    if (!zoneId) return { status: "failed", reason: "the token has no access to the domain" };
    const records = await call<Array<{ id: string; content: string; proxied?: boolean }>>(
      `/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(domain)}`,
    );
    if (records.length !== 1) return { status: "failed", reason: `expected one A record, found ${records.length}` };
    const [record] = records;
    if (record.content === address && !record.proxied) return { status: "unchanged", address };
    await call(`/zones/${zoneId}/dns_records/${record.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: address, proxied: false }),
    });
    return { status: "updated", address };
  } catch (err) {
    return { status: "failed", reason: (err as Error)?.message || "the request failed" };
  }
}
