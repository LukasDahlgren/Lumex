// Custom-domain Web Sharing: point the domain's Cloudflare A record at this machine's LAN address
// when sharing starts (or the LAN address moves), so switching machines is just "turn sharing on here".
// Opt-in: runs only when web-share-settings.json names a Cloudflare API token file. The record is
// only ever updated, never created or deleted, and is left alone when sharing stops.

import fs from "node:fs";
import { isRfc1918Ipv4 } from "./lan-network";

const CF_API = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 15_000;

export type DnsSyncResult =
  | { status: "updated"; previous: string; address: string }
  | { status: "unchanged"; address: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

export interface DnsSyncOptions {
  domain: string;
  address: string;
  tokenFile: string;
  fetchImpl?: typeof fetch;
  readToken?: (file: string) => string;
}

interface CfEnvelope<T> {
  success: boolean;
  errors?: Array<{ message?: string }>;
  result: T;
}

function cfError(body: CfEnvelope<unknown> | null, status: number): string {
  const msg = body?.errors?.map((e) => e.message).filter(Boolean).join("; ");
  return msg ? `Cloudflare ${status}: ${msg}` : `Cloudflare HTTP ${status}`;
}

/** Point `domain`'s existing A record at `address`. Never throws. */
export async function syncCloudflareARecord(opts: DnsSyncOptions): Promise<DnsSyncResult> {
  const { domain, address } = opts;
  if (!isRfc1918Ipv4(address)) return { status: "skipped", reason: `not a private LAN address: ${address}` };

  let token: string;
  try {
    token = (opts.readToken ?? ((f) => fs.readFileSync(f, "utf8")))(opts.tokenFile).trim();
  } catch (err) {
    return { status: "failed", reason: `cannot read token file: ${(err as NodeJS.ErrnoException)?.code ?? "error"}` };
  }
  if (!token) return { status: "failed", reason: "token file is empty" };

  const doFetch = opts.fetchImpl ?? fetch;
  const call = async <T>(url: string, init: RequestInit = {}): Promise<T> => {
    const res = await doFetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as CfEnvelope<T> | null;
    if (!res.ok || !body?.success) throw new Error(cfError(body, res.status));
    return body.result;
  };

  try {
    // The zone is the longest suffix of the domain that the token can see.
    const labels = domain.split(".");
    let zoneId: string | null = null;
    for (let i = 0; i < labels.length - 1 && !zoneId; i++) {
      const zones = await call<Array<{ id: string }>>(`${CF_API}/zones?name=${encodeURIComponent(labels.slice(i).join("."))}`);
      zoneId = zones[0]?.id ?? null;
    }
    if (!zoneId) return { status: "failed", reason: "no Cloudflare zone for the domain" };

    const records = await call<Array<{ id: string; content: string }>>(
      `${CF_API}/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(domain)}`,
    );
    if (records.length !== 1) {
      return { status: "skipped", reason: `expected one A record, found ${records.length}` };
    }
    const record = records[0];
    if (record.content === address) return { status: "unchanged", address };

    await call(`${CF_API}/zones/${zoneId}/dns_records/${record.id}`, {
      method: "PATCH",
      body: JSON.stringify({ content: address }),
    });
    return { status: "updated", previous: record.content, address };
  } catch (err) {
    return { status: "failed", reason: (err as Error)?.message ?? String(err) };
  }
}

/** The direct-LAN address from a custom-domain Web Sharing state (its second URL), if any. */
export function lanAddressFromUrls(urls: readonly string[]): string | null {
  for (const url of urls) {
    try {
      const u = new URL(url);
      if (u.protocol === "http:" && isRfc1918Ipv4(u.hostname)) return u.hostname;
    } catch {
      // ignore malformed entries
    }
  }
  return null;
}
