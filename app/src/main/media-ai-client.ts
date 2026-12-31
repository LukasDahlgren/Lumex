/**
 * Client for the local `media-ai` service: spoken language of short PCM clips, language of subtitle
 * text, and OCR of Blu-ray subtitles. The service only ever gets decoded samples and text, never a
 * movie file. It is optional: every caller treats an error here as "keep the track".
 */
import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { getMediaAiSettingsPath } from "./config";
import { readJsonFile, writeJsonAtomicOrThrow } from "./json-file";
import { isLabEnabled, labDisabledError } from "./labs";
import { normalizeLanguageCode } from "./track-policy";

export const DEFAULT_MEDIA_AI_URL = "http://127.0.0.1:8788";

const MIB = 1024 * 1024;
const LIMITS = {
  health: { timeoutMs: 3_000, requestBytes: 0, responseBytes: 64 * 1024 },
  // Whisper loads in about 5 s on the GPU and falls back to the CPU.
  audio: { timeoutMs: 45_000, requestBytes: 32 * MIB, responseBytes: MIB },
  text: { timeoutMs: 15_000, requestBytes: 8 * MIB, responseBytes: MIB },
  // A long track takes a minute or two on a desktop CPU.
  ocr: { timeoutMs: 600_000, requestBytes: 128 * MIB, responseBytes: 32 * MIB },
  // Local text LLM (e.g. Qwen3-4B/8B) may take several seconds to load into VRAM on first call.
  llm: { timeoutMs: 60_000, requestBytes: 2 * MIB, responseBytes: 2 * MIB },
} as const;
export type MediaAiTimeouts = Partial<Record<keyof typeof LIMITS, number>>;

// ---------- address ----------

const allowedAddresses = new BlockList();
allowedAddresses.addSubnet("127.0.0.0", 8);
allowedAddresses.addSubnet("10.0.0.0", 8);
allowedAddresses.addSubnet("172.16.0.0", 12);
allowedAddresses.addSubnet("192.168.0.0", 16);
allowedAddresses.addSubnet("100.64.0.0", 10); // Tailscale
allowedAddresses.addAddress("::1", "ipv6");
allowedAddresses.addSubnet("fc00::", 7, "ipv6"); // Private, including Tailscale's fd7a:115c:a1e0::/48

function isAllowedAddress(address: string): boolean {
  const version = isIP(address);
  return version !== 0 && allowedAddresses.check(address, version === 4 ? "ipv4" : "ipv6");
}

/** The origin of a service on this computer, the home network or Tailscale. Throws for anything else. */
export function normalizeMediaAiUrl(raw: unknown): string {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error("Enter an address such as http://127.0.0.1:8788.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("The address must start with http:// or https://.");
  if (url.username || url.password) throw new Error("The address cannot contain a user name or password.");
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("Enter only the address and port, without a path.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host !== "localhost" && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(host) && !isAllowedAddress(host)) {
    throw new Error("Use an address on this computer, your home network or Tailscale.");
  }
  return url.origin;
}

/** Names can point anywhere, so the addresses they resolve to are checked on every connection. */
const privateLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (!error && (!addresses.length || addresses.some(({ address }) => !isAllowedAddress(address)))) {
      error = new Error("The address does not resolve to a private network.");
    }
    if (error) callback(error, []);
    else if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

export interface MediaAiAddress { url: string; source: "environment" | "setting" | "default"; error?: string }

/** A rejected environment value is reported instead of silently using another address. */
export function getMediaAiAddress(): MediaAiAddress {
  const inherited = process.env.LUMEX_MEDIA_AI_URL?.trim();
  const saved = inherited ? undefined : readJsonFile<{ url?: unknown }>(getMediaAiSettingsPath())?.url;
  const source = inherited ? "environment" : saved ? "setting" : "default";
  const url = inherited || saved || DEFAULT_MEDIA_AI_URL;
  try {
    return { url: normalizeMediaAiUrl(url), source };
  } catch (error) {
    return { url: String(url).slice(0, 200), source, error: (error as Error).message };
  }
}

/** An empty address goes back to the default. */
export function setMediaAiUrl(raw: unknown): void {
  if (!isLabEnabled("localAi")) throw new Error(labDisabledError("localAi"));
  if (process.env.LUMEX_MEDIA_AI_URL?.trim()) throw new Error("LUMEX_MEDIA_AI_URL sets this address.");
  const url = typeof raw === "string" && !raw.trim() ? undefined : normalizeMediaAiUrl(raw);
  writeJsonAtomicOrThrow(getMediaAiSettingsPath(), url && url !== DEFAULT_MEDIA_AI_URL ? { url } : {}, { mode: 0o600 });
}

// ---------- results ----------

export interface LanguageGuess { lang: string; prob: number }
export interface MediaAiHealth {
  whisperModel: string;
  whisperDevice: string;
  whisperLoaded: boolean;
  ocrReady: boolean;
  textReady: boolean;
  llmReady: boolean;
  llmModel: string;
}
export interface PcmClip { positionSec: number; /** Signed 16-bit little-endian mono at 16 kHz. */ pcm: Buffer }

export interface LlmTitleCandidate {
  tmdbId: number;
  kind: "movie" | "tv";
  title: string;
  originalTitle?: string;
  year?: string;
  runtimeMin?: number;
}

export interface LlmTitleParseRequest {
  filename: string;
  parentFolders?: readonly string[];
  containerTitle?: string;
  runtimeSec?: number;
  audioLanguages?: readonly string[];
  candidates?: readonly LlmTitleCandidate[];
  /** Enable deeper reasoning for ambiguous matches. */
  thinking?: boolean;
}

export interface LlmTitleParseResult {
  kind: "movie" | "tv";
  title: string;
  year?: string;
  edition?: string;
  season?: number;
  episode?: number;
  tmdbId?: number;
  confidence: number;
  confident: boolean;
  reason?: string;
}

export interface LlmProofreadCue {
  index: number;
  text: string;
}

export interface LlmProofreadRequest {
  cues: readonly LlmProofreadCue[];
  language?: string;
}

export interface LlmProofreadResult {
  cues: LlmProofreadCue[];
  changedCount: number;
}

export interface LlmFranchiseMovieInput {
  tmdbId: number;
  title: string;
  year?: string;
  collectionName?: string;
}

export interface LlmFranchiseGroup {
  name: string;
  tmdbIds: number[];
  order?: "release" | "chronological";
  reason?: string;
}

export interface LlmFranchiseGroupRequest {
  movies: readonly LlmFranchiseMovieInput[];
  /** Enable deeper reasoning for cross-collection universes and watch orders. */
  thinking?: boolean;
}

export interface LlmFranchiseGroupResult {
  groups: LlmFranchiseGroup[];
}

interface LanguageResult {
  /** A normalized code ("nb" for the service's "no"), or undefined when nothing was recognised. */
  lang?: string;
  confidence: number;
  confident: boolean;
  topCandidates: LanguageGuess[];
}
export interface AudioLanguageResult extends LanguageResult {
  speechSeconds: number;
  perClip: Array<{ positionSec: number; lang?: string; prob: number; speechSeconds: number }>;
}
export interface TextLanguageResult extends LanguageResult { forced: boolean; sdh: boolean }
export interface OcrResult { srt: string; lines: string[]; cueCount: number; detected: TextLanguageResult }
export type OcrRequest = { langHint?: string; maxCues?: number; totalCues?: number; durationSec?: number } &
  ({ cues: Array<{ startMs: number; endMs: number; png: Buffer }> } | { sup: Buffer });

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown, max = 100): string => typeof value === "string" ? value.slice(0, max) : "";
const cleanText = (value: unknown, max = 200): string =>
  typeof value === "string" ? value.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
const positiveInt = (value: unknown, max = 10_000_000): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max ? value : undefined;
const yearString = (value: unknown): string | undefined => {
  const raw = typeof value === "number" && Number.isInteger(value) ? String(value)
    : typeof value === "string" ? value.trim() : "";
  return /^(?:19|20)\d{2}$/.test(raw) ? raw : undefined;
};
const amount = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const probability = (value: unknown): number => Math.min(1, amount(value));
const code = (value: unknown): string | undefined => normalizeLanguageCode(typeof value === "string" ? value : undefined);

function languageResult(raw: unknown): LanguageResult {
  const data = object(raw);
  const guesses = new Map<string, number>();
  for (const entry of list(data.topCandidates).slice(0, 10).map(object)) {
    const lang = code(entry.lang);
    if (lang) guesses.set(lang, Math.min(1, (guesses.get(lang) ?? 0) + probability(entry.prob)));
  }
  const lang = code(data.lang);
  return {
    ...(lang ? { lang } : {}),
    confidence: probability(data.confidence),
    // A language Lumex cannot name is not an answer.
    confident: data.confident === true && lang !== undefined,
    topCandidates: [...guesses].map(([guess, prob]) => ({ lang: guess, prob })).sort((a, b) => b.prob - a.prob),
  };
}

function textResult(raw: unknown): TextLanguageResult {
  const data = object(raw);
  return { ...languageResult(raw), forced: data.forced === true, sdh: data.sdh === true };
}

/** The service writes Norwegian as "no". */
const serviceCode = (lang: string): string | undefined => {
  const normalized = normalizeLanguageCode(lang);
  return normalized === "nb" ? "no" : normalized;
};

// ---------- client ----------

export class MediaAiError extends Error {
  /** "offline" covers everything that means the service cannot be used now. */
  constructor(message: string, readonly kind: "offline" | "timeout" | "rejected" | "invalid", options?: ErrorOptions) {
    super(message, options);
    this.name = "MediaAiError";
  }
}

export class MediaAiClient {
  private readonly origin: string;

  constructor(
    url: string = DEFAULT_MEDIA_AI_URL,
    private readonly timeouts: MediaAiTimeouts = {},
    private readonly requireLab = false,
  ) {
    this.origin = normalizeMediaAiUrl(url);
  }

  async health(signal?: AbortSignal): Promise<MediaAiHealth> {
    const data = object(await this.request("health", "/health", undefined, signal));
    if (data.ok !== true) throw new MediaAiError("The track AI service is not ready.", "offline");
    const whisper = object(data.whisper);
    const llm = object(data.llm);
    return {
      whisperModel: text(whisper.model), whisperDevice: text(whisper.device), whisperLoaded: whisper.loaded === true,
      ocrReady: object(data.ocr).ready === true, textReady: object(data.textLang).ready === true,
      llmReady: llm.ready === true, llmModel: cleanText(llm.model, 100),
    };
  }

  async detectAudioLanguage(clips: readonly PcmClip[], hintLanguages: readonly string[] = [], signal?: AbortSignal): Promise<AudioLanguageResult> {
    const hints = [...new Set(hintLanguages.flatMap((lang) => serviceCode(lang) ?? []))];
    const raw = object(await this.request("audio", "/detect-audio-language", {
      clips: clips.map(({ positionSec, pcm }) => ({ positionSec, pcm16kBase64: pcm.subarray(0, pcm.length & ~1).toString("base64") })),
      ...(hints.length ? { hintLanguages: hints } : {}),
    }, signal));
    return {
      ...languageResult(raw),
      speechSeconds: amount(raw.speechSeconds),
      perClip: list(raw.perClip).slice(0, clips.length).map(object).map((clip) => {
        const lang = code(clip.lang);
        return { positionSec: amount(clip.positionSec), ...(lang ? { lang } : {}), prob: probability(clip.prob), speechSeconds: amount(clip.speechSeconds) };
      }),
    };
  }

  /** `totalCues` is the size of the whole track, not of the sample. Leave it out when unknown: it decides `forced`. */
  async detectTextLanguage(lines: readonly string[], track: { totalCues?: number; durationSec?: number } = {}, signal?: AbortSignal): Promise<TextLanguageResult> {
    return textResult(await this.request("text", "/detect-text-language", { lines, ...track }, signal));
  }

  /** Reads Blu-ray subtitles from a `.sup` stream or from PNG cues. */
  async ocrPgs(request: OcrRequest, signal?: AbortSignal): Promise<OcrResult> {
    const { langHint, maxCues, totalCues, durationSec } = request;
    const hint = langHint && serviceCode(langHint);
    const raw = object(await this.request("ocr", "/ocr-pgs", {
      ...("sup" in request ? { supBase64: request.sup.toString("base64") }
        : { cues: request.cues.map(({ startMs, endMs, png }) => ({ startMs, endMs, pngBase64: png.toString("base64") })) }),
      ...(hint ? { langHint: hint } : {}), maxCues, totalCues, durationSec,
    }, signal));
    if (typeof raw.srt !== "string") throw new MediaAiError("The track AI service sent an unexpected answer.", "invalid");
    return {
      srt: raw.srt,
      lines: list(raw.lines).filter((line): line is string => typeof line === "string"),
      cueCount: Math.floor(amount(raw.cueCount)),
      detected: textResult(raw.detected),
    };
  }

  /** Asks the local text LLM to parse a raw/messy filename and pick or propose a clean title/TMDB match. */
  async parseTitleWithLlm(request: LlmTitleParseRequest, signal?: AbortSignal): Promise<LlmTitleParseResult> {
    const payload: Record<string, unknown> = {
      filename: cleanText(request.filename, 400),
      ...(request.parentFolders?.length ? { parentFolders: request.parentFolders.slice(0, 6).map((f) => cleanText(f, 200)).filter(Boolean) } : {}),
      ...(request.containerTitle ? { containerTitle: cleanText(request.containerTitle, 300) } : {}),
      ...(typeof request.runtimeSec === "number" && Number.isFinite(request.runtimeSec) && request.runtimeSec > 0
        ? { runtimeSec: Math.round(request.runtimeSec) } : {}),
      ...(request.audioLanguages?.length
        ? { audioLanguages: [...new Set(request.audioLanguages.flatMap((lang) => serviceCode(lang) ?? []))].slice(0, 10) } : {}),
      ...(request.candidates?.length
        ? {
          candidates: request.candidates.slice(0, 12).map((cand) => ({
            tmdbId: cand.tmdbId,
            kind: cand.kind,
            title: cleanText(cand.title, 200),
            ...(cand.originalTitle ? { originalTitle: cleanText(cand.originalTitle, 200) } : {}),
            ...(cand.year ? { year: cand.year } : {}),
            ...(cand.runtimeMin ? { runtimeMin: Math.round(cand.runtimeMin) } : {}),
          })),
        } : {}),
      ...(request.thinking ? { thinking: true } : {}),
    };
    const raw = object(await this.request("llm", "/parse-title", payload, signal));
    const title = cleanText(raw.title, 240);
    const kind: "movie" | "tv" = raw.kind === "tv" ? "tv" : "movie";
    const year = yearString(raw.year);
    const edition = cleanText(raw.edition, 80) || undefined;
    const season = kind === "tv" ? positiveInt(raw.season, 999) : undefined;
    const episode = kind === "tv" ? positiveInt(raw.episode, 9999) : undefined;
    const tmdbId = positiveInt(raw.tmdbId);
    const confidence = probability(raw.confidence);
    const reason = cleanText(raw.reason, 240) || undefined;
    return {
      kind,
      title,
      ...(year ? { year } : {}),
      ...(edition ? { edition } : {}),
      ...(season !== undefined ? { season } : {}),
      ...(episode !== undefined ? { episode } : {}),
      ...(tmdbId !== undefined ? { tmdbId } : {}),
      confidence,
      confident: raw.confident === true && title.length > 0,
      ...(reason ? { reason } : {}),
    };
  }

  /** Asks the local text LLM to proofread OCR'd subtitle cues without touching timestamps. */
  async proofreadSrt(request: LlmProofreadRequest, signal?: AbortSignal): Promise<LlmProofreadResult> {
    const lang = request.language ? serviceCode(request.language) : undefined;
    const cues = request.cues.slice(0, 120).map(({ index, text: cueText }) => ({
      index,
      text: String(cueText ?? "").slice(0, 2000),
    }));
    const raw = object(await this.request("llm", "/proofread-srt", {
      cues,
      ...(lang ? { language: lang } : {}),
    }, signal));
    const validIndices = new Set(cues.map((c) => c.index));
    const out: LlmProofreadCue[] = [];
    const seen = new Set<number>();
    for (const entry of list(raw.cues).slice(0, cues.length).map(object)) {
      const idx = typeof entry.index === "number" && Number.isSafeInteger(entry.index) ? entry.index : -1;
      if (!validIndices.has(idx) || seen.has(idx) || typeof entry.text !== "string") continue;
      seen.add(idx);
      const cleaned = entry.text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.replace(/\p{Cc}/gu, "").replace(/-->/g, "->").trim())
        .filter(Boolean)
        .join("\n")
        .slice(0, 2000);
      if (cleaned) out.push({ index: idx, text: cleaned });
    }
    const origByIndex = new Map(cues.map((c) => [c.index, c.text]));
    const changedCount = out.reduce((acc, c) => acc + (origByIndex.get(c.index) !== c.text ? 1 : 0), 0);
    return { cues: out, changedCount };
  }

  /** Asks the local text LLM to group owned movies into franchises/universes and clean up names. */
  async groupFranchisesWithLlm(request: LlmFranchiseGroupRequest, signal?: AbortSignal): Promise<LlmFranchiseGroupResult> {
    const movies = request.movies.slice(0, 600).map((m) => ({
      tmdbId: m.tmdbId,
      title: cleanText(m.title, 200),
      ...(m.year && yearString(m.year) ? { year: m.year } : {}),
      ...(m.collectionName ? { collectionName: cleanText(m.collectionName, 200) } : {}),
    })).filter((m) => Number.isSafeInteger(m.tmdbId) && m.tmdbId > 0 && m.title.length > 0);
    if (movies.length < 2) return { groups: [] };

    const validIds = new Set(movies.map((m) => m.tmdbId));
    const raw = object(await this.request("llm", "/group-franchises", {
      movies,
      ...(request.thinking ? { thinking: true } : {}),
    }, signal));

    const groups: LlmFranchiseGroup[] = [];
    const seenNames = new Set<string>();
    for (const entry of list(raw.groups).slice(0, 200).map(object)) {
      const name = cleanText(entry.name, 100);
      if (!name) continue;
      const nameKey = name.toLowerCase();
      if (seenNames.has(nameKey)) continue;
      const ids: number[] = [];
      const seenIds = new Set<number>();
      for (const rawId of list(entry.tmdbIds).slice(0, 200)) {
        const id = positiveInt(rawId);
        if (id && validIds.has(id) && !seenIds.has(id)) {
          seenIds.add(id);
          ids.push(id);
        }
      }
      if (ids.length < 2) continue;
      seenNames.add(nameKey);
      const order = entry.order === "chronological" ? "chronological" : entry.order === "release" ? "release" : undefined;
      const reason = cleanText(entry.reason, 200) || undefined;
      groups.push({
        name,
        tmdbIds: ids,
        ...(order ? { order } : {}),
        ...(reason ? { reason } : {}),
      });
    }
    return { groups };
  }

  private async request(kind: keyof typeof LIMITS, path: string, body: object | undefined, signal?: AbortSignal): Promise<unknown> {
    if (this.requireLab && !isLabEnabled("localAi")) {
      throw new MediaAiError(labDisabledError("localAi"), "offline");
    }
    signal?.throwIfAborted();
    const limits = LIMITS[kind];
    const payload = body && Buffer.from(JSON.stringify(body));
    if (payload && payload.length > limits.requestBytes) throw new MediaAiError("This track is too large for the track AI service.", "rejected");
    const timeout = AbortSignal.timeout(this.timeouts[kind] ?? limits.timeoutMs);
    try {
      const { status, data } = await this.send(path, payload, limits.responseBytes, signal ? AbortSignal.any([signal, timeout]) : timeout);
      // Redirects are answers like any other here: they are never followed.
      if (status !== 200) {
        throw new MediaAiError(`The track AI service answered with HTTP ${status}.`, status >= 500 ? "offline" : "rejected");
      }
      try {
        return JSON.parse(data.toString("utf8"));
      } catch {
        throw new MediaAiError("The track AI service sent an unexpected answer.", "invalid");
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof MediaAiError) throw error;
      if (timeout.aborted) throw new MediaAiError("The track AI service did not answer in time.", "timeout", { cause: error });
      throw new MediaAiError("The track AI service is not reachable.", "offline", { cause: error });
    }
  }

  private send(path: string, payload: Buffer | undefined, maxBytes: number, signal: AbortSignal): Promise<{ status: number; data: Buffer }> {
    const url = new URL(path, this.origin);
    return new Promise((resolve, reject) => {
      const request = (url.protocol === "https:" ? https : http).request(url, {
        method: payload ? "POST" : "GET", agent: false, lookup: privateLookup, signal,
        headers: { Accept: "application/json", "X-Client-Name": "Lumex", ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}) },
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) request.destroy(new MediaAiError("The track AI service sent too much data.", "invalid"));
          else chunks.push(chunk);
        });
        response.once("end", () => resolve({ status: response.statusCode ?? 0, data: Buffer.concat(chunks) }));
        response.once("error", reject);
      });
      request.once("error", reject);
      request.end(payload);
    });
  }
}

/** A client for the configured address. Throws when Local AI is disabled or the address is not allowed. */
export function createMediaAiClient(): MediaAiClient {
  if (!isLabEnabled("localAi")) {
    throw new MediaAiError(labDisabledError("localAi"), "offline");
  }
  return new MediaAiClient(getMediaAiAddress().url, {}, true);
}
