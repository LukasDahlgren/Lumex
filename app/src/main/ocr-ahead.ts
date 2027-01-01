/**
 * Reads the pictures of one PGS track while the rest of it is still downloading: the service gets one part at a
 * time, and each finished part is proofread at once. The result stands in for the service when the whole track is
 * converted, and gives the same text. Whatever it does not have, such as after an error, is asked of the service.
 */
import { createHash } from "node:crypto";
import type { LlmProofreadRequest, LlmProofreadResult, MediaAiClient, OcrRequest, OcrResult } from "./media-ai-client";
import { PROOFREAD_MAX_FAILURES, proofreadRequests, sanitizeSrt } from "./pgs-ocr";

type OcrClient = Pick<MediaAiClient, "ocrPgs" | "detectTextLanguage"> & Partial<Pick<MediaAiClient, "proofreadSrt">>;

const PART_PICTURES = 40;
/** A part has few pictures, which must not make it look like a forced track. */
const MANY_CUES = 100_000;
const SEGMENT_HEADER = 13;
const COMPOSITION = 0x16;
const EPOCH_START = 0x80;

/** What one block of `.sup` segments does: start afresh, needing nothing from before it, and leave the screen empty. */
function screenState(segments: Buffer): { fresh: boolean; empty: boolean } {
  let fresh = false;
  let empty = false;
  for (let at = 0; at + SEGMENT_HEADER <= segments.length; at += SEGMENT_HEADER + segments.readUInt16BE(at + 11)) {
    if (segments[at + 10] !== COMPOSITION || at + SEGMENT_HEADER + 11 > segments.length) continue;
    if (at === 0) fresh = segments[at + SEGMENT_HEADER + 7] === EPOCH_START;
    empty = segments[at + SEGMENT_HEADER + 10] === 0;
  }
  return { fresh, empty };
}

export class OcrAhead implements OcrClient {
  readonly proofreadSrt?: MediaAiClient["proofreadSrt"];
  private readonly stopped = new AbortController();
  private readonly sent = createHash("sha256");
  private sentBytes = 0;
  private part: Buffer[] = [];
  private pictures = 0;
  private empty = false;
  private complete = false;
  private failed = false;
  private readonly results: OcrResult[] = [];
  private reading: Promise<void> = Promise.resolve();
  private readonly proofread = new Map<string, Promise<LlmProofreadResult>>();
  private proofreading: Promise<unknown> = Promise.resolve();
  private proofreadFailures = 0;

  constructor(private readonly client: OcrClient, private readonly language: string, private readonly durationSec?: number,
    private readonly partPictures = PART_PICTURES) {
    if (client.proofreadSrt) {
      this.proofreadSrt = (request, signal) => {
        const answer = this.proofread.get(JSON.stringify(request));
        return answer ? this.stopOnAbort(answer, signal) : client.proofreadSrt!(request, signal);
      };
    }
  }

  /** The next block, as `.sup` segments, in the order of the track. */
  push(segments: Buffer): void {
    if (!segments.length || this.failed || this.complete) return;
    const { fresh, empty } = screenState(segments);
    // Only here does neither side need the other: no shared pictures, and the last line has its end.
    if (this.pictures >= this.partPictures && this.empty && fresh) this.send(Buffer.concat(this.part));
    this.part.push(segments);
    if (!empty) this.pictures += 1;
    this.empty = empty;
  }

  /** The whole track has been read. */
  finish(sup: Buffer): void {
    this.part = [];
    // A short track is read in one go, and blocks that came in another order are read again.
    if (!this.sentBytes || !this.sent.digest().equals(createHash("sha256").update(sup.subarray(0, this.sentBytes)).digest())) {
      this.stop();
      return;
    }
    if (sup.length > this.sentBytes) this.send(sup.subarray(this.sentBytes), true);
    this.complete = true;
  }

  stop(): void {
    this.failed = true;
    this.part = [];
    this.stopped.abort();
  }

  async ocrPgs(request: OcrRequest, signal?: AbortSignal): Promise<OcrResult> {
    if (this.complete && !request.maxCues && request.langHint === this.language) {
      await this.stopOnAbort(this.reading, signal);
      signal?.throwIfAborted();
      if (!this.failed) {
        const lines = this.results.flatMap((result) => result.lines);
        const cueCount = this.results.reduce((sum, result) => sum + result.cueCount, 0);
        const detected = await this.client.detectTextLanguage(lines, { totalCues: cueCount, ...(this.durationSec ? { durationSec: this.durationSec } : {}) }, signal);
        // Every picture is marked forced.
        const allForced = cueCount > 0 && this.results.every((result) => !result.cueCount || result.detected.forced);
        return { srt: this.srt(), lines, cueCount, detected: { ...detected, forced: detected.forced || allForced } };
      }
    }
    return this.client.ocrPgs(request, signal);
  }

  detectTextLanguage(...args: Parameters<MediaAiClient["detectTextLanguage"]>): ReturnType<MediaAiClient["detectTextLanguage"]> {
    return this.client.detectTextLanguage(...args);
  }

  private async stopOnAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    const stop = () => this.stop();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      signal?.throwIfAborted();
      return await work;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  private srt(): string {
    return this.results.map((result) => result.srt).join("\n\n");
  }

  private send(sup: Buffer, last = false): void {
    if (!last) this.sent.update(sup);
    this.sentBytes += sup.length;
    this.part = [];
    this.pictures = 0;
    this.reading = this.reading.then(async () => {
      if (this.failed) return;
      this.results.push(await this.client.ocrPgs({
        sup, langHint: this.language, totalCues: MANY_CUES, ...(this.durationSec ? { durationSec: this.durationSec } : {}),
      }, this.stopped.signal));
      this.proofreadAhead();
    }).catch(() => this.stop());
  }

  /** The last request can still grow, so it waits. The others stay as they are whatever follows. */
  private proofreadAhead(): void {
    if (!this.client.proofreadSrt) return;
    const requests = proofreadRequests(sanitizeSrt(this.srt()) ?? "", this.language).slice(0, -1);
    for (const request of requests.slice(this.proofread.size)) {
      const answer = this.proofreading.then(() => this.askProofread(request));
      this.proofreading = answer.catch(() => {});
      this.proofread.set(JSON.stringify(request), answer);
    }
  }

  private async askProofread(request: LlmProofreadRequest): Promise<LlmProofreadResult> {
    if (this.proofreadFailures >= PROOFREAD_MAX_FAILURES) throw new Error("Proofreading is not available.");
    try {
      const result = await this.client.proofreadSrt!(request, this.stopped.signal);
      this.proofreadFailures = 0;
      return result;
    } catch (error) {
      this.proofreadFailures += 1;
      throw error;
    }
  }
}
