/**
 * Points browser streaming's web address where the access mode needs it: this computer's Tailscale address, or
 * the home's public one. The gateway decides who gets in; this only makes the address reachable.
 * Runs only when web-share-settings.json names a Cloudflare API token file. The one existing A record is
 * updated, never created or deleted. Only setting up a domain on a Mac creates it, when the address is unused.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import type { BrowserAccessMode } from "../shared/types";
import { tailscaleClientIp } from "./lan-network";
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
      if (tailscaleClientIp(address)) return address;
    }
  }
  return null;
}

type CloudflareCall = <T>(path: string, init?: RequestInit) => Promise<T>;

function cloudflareClient(token: string, doFetch: typeof fetch): CloudflareCall {
  return async <T>(path: string, init: RequestInit = {}): Promise<T> => {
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
}

/** The zone is the longest suffix of the domain that the token can see. */
async function findZone(call: CloudflareCall, domain: string): Promise<string | undefined> {
  const labels = domain.split(".");
  let zoneId: string | undefined;
  for (let i = 1; i < labels.length - 1 && !zoneId; i++) {
    zoneId = (await call<Array<{ id: string }>>(`/zones?name=${encodeURIComponent(labels.slice(i).join("."))}`))[0]?.id;
  }
  return zoneId;
}

async function publicIpv4(doFetch: typeof fetch): Promise<string | null> {
  const res = await doFetch(PUBLIC_IP_URL, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const address = res.ok ? (await res.text()).trim() : "";
  return isPublicIpv4(address) ? address : null;
}

/**
 * Checks that the token can see the domain and that the address is free or already an A record. Changes nothing.
 * `create` adds the missing record. An existing one is left alone: another computer may be using it, and turning
 * sharing on is what moves it. Throws a message for the user.
 */
export async function checkDomainRecord(opts: {
  domain: string;
  token: string;
  fetchImpl?: typeof fetch;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}): Promise<{ create: (() => Promise<void>) | null }> {
  const doFetch = opts.fetchImpl ?? fetch;
  const call = cloudflareClient(opts.token, doFetch);
  const zoneId = await findZone(call, opts.domain);
  if (!zoneId) throw new Error("The token has no access to this domain at Cloudflare.");
  const records = await call<Array<{ type: string }>>(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(opts.domain)}`);
  const used = records.filter((record) => ["A", "AAAA", "CNAME"].includes(record.type));
  if (used.length === 1 && used[0].type === "A") return { create: null };
  if (used.length) throw new Error("This address is already used for something else at Cloudflare. Choose another one.");
  return {
    create: async () => {
      const content = tailscaleIpv4(opts.interfaces) ?? await publicIpv4(doFetch);
      if (!content) throw new Error("this home's public address could not be found");
      await call(`/zones/${zoneId}/dns_records`, {
        method: "POST",
        // The comment is the one Update-CloudflareDns.ps1 looks for.
        body: JSON.stringify({ type: "A", name: opts.domain, content, ttl: 120, proxied: false, comment: "Lumex Web Share DNS-only A record (IPv4 only)" }),
      });
    },
  };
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

  const call = cloudflareClient(token, doFetch);

  try {
    let address: string | null;
    if (mode === "tailscale") {
      address = tailscaleIpv4(opts.interfaces);
      if (!address) return { status: "failed", reason: "Tailscale isn't connected on this computer" };
    } else {
      address = await publicIpv4(doFetch);
      if (!address) return { status: "failed", reason: "this home's public address could not be found" };
    }

    const zoneId = await findZone(call, domain);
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
