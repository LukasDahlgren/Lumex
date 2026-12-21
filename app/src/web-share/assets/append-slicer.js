/**
 * Slice large MSE appends into small pieces.
 *
 * Why: Chrome checks quota per appendBuffer() call. For a SourceBuffer that holds both audio and
 * video (our muxed fMP4 is one "audiovideo" buffer), it guesses each stream's share of the new
 * bytes from the ratio currently buffered (media/filters/source_buffer_state.cc:
 * `estimated_new_size = newDataSize * curr_size / total_buffered_size`). After a quiet scene the
 * buffer is mostly lossless audio, so a 20 MiB video segment is "estimated" as mostly audio, which
 * is over Chrome's audio limit. The append is refused with QuotaExceededError even though the
 * buffer is nearly empty. A slice of a few MiB cannot exceed that limit, and once the first slices
 * land the ratio is right again.
 *
 * MSE accepts a segment split at any byte offset, so plain byte slices are valid. hls.js sees one
 * updatestart/updateend pair per append: the events of intermediate slices are swallowed here.
 *
 * Pure ES module: verified headlessly with a fake SourceBuffer.
 */

export const APPEND_SLICE_BYTES = 2 * 1024 * 1024;

const PATCHED = Symbol.for("lumex.appendSlicer");

const counters = { sliced: 0, slices: 0, continuationErrors: 0 };

/** Totals since page load, for the stream log: appends sliced, slices appended, later-slice refusals. */
export function getAppendSliceStats() {
  return { ...counters };
}

function toBytes(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function makeEvent(type) {
  if (typeof Event === "function") return new Event(type);
  return { type };
}

/**
 * Patch one SourceBuffer in place. Call it before anyone else adds listeners, so this module's
 * listeners run first and can stop intermediate events from reaching them.
 */
export function sliceSourceBufferAppends(sb, { sliceBytes = APPEND_SLICE_BYTES, onSliced } = {}) {
  if (!sb || sb[PATCHED] || typeof sb.appendBuffer !== "function") return sb;
  sb[PATCHED] = true;
  const nativeAppend = sb.appendBuffer.bind(sb);
  const nativeAbort = typeof sb.abort === "function" ? sb.abort.bind(sb) : null;
  let queue = null; // remaining slices of the current append
  let continuing = false; // true while a slice after the first is being appended

  const failContinuation = () => {
    // A later slice was refused synchronously. The first slice already fired updatestart, so end the
    // append the way a failed one ends: "error", then "updateend". hls.js treats it as an append error.
    queue = null;
    continuing = false;
    counters.continuationErrors += 1;
    // The parser holds a half-appended box. Abort resets it, so hls.js can set timestampOffset and
    // re-append the whole segment; frames already appended stay and are overwritten.
    if (nativeAbort) {
      try { nativeAbort(); } catch { /* not open or already reset */ }
    }
    sb.dispatchEvent(makeEvent("error"));
    sb.dispatchEvent(makeEvent("updateend"));
  };

  sb.addEventListener("updatestart", (ev) => {
    if (continuing) ev.stopImmediatePropagation();
  });
  sb.addEventListener("update", (ev) => {
    if (queue && queue.length) ev.stopImmediatePropagation();
  });
  sb.addEventListener("error", () => {
    // An async parse error ends the whole append: let this error and the next updateend through.
    queue = null;
    continuing = false;
  });
  sb.addEventListener("updateend", (ev) => {
    if (!queue || !queue.length) {
      queue = null;
      continuing = false;
      return;
    }
    ev.stopImmediatePropagation();
    const next = queue.shift();
    continuing = true;
    try {
      nativeAppend(next);
    } catch {
      failContinuation();
    }
  });

  sb.appendBuffer = function appendBuffer(data) {
    const bytes = toBytes(data);
    if (!bytes || bytes.byteLength <= sliceBytes) {
      queue = null;
      continuing = false;
      return nativeAppend(data);
    }
    const slices = [];
    for (let off = 0; off < bytes.byteLength; off += sliceBytes) {
      slices.push(bytes.subarray(off, Math.min(bytes.byteLength, off + sliceBytes)));
    }
    const first = slices.shift();
    continuing = false;
    queue = slices;
    try {
      nativeAppend(first);
    } catch (err) {
      // Refused before anything started: throw to the caller exactly like an unsliced append.
      queue = null;
      throw err;
    }
    counters.sliced += 1;
    counters.slices += slices.length + 1;
    if (typeof onSliced === "function") onSliced(bytes.byteLength, slices.length + 1);
    return undefined;
  };

  if (nativeAbort) {
    sb.abort = function abort() {
      queue = null;
      continuing = false;
      return nativeAbort();
    };
  }
  return sb;
}

/**
 * Patch addSourceBuffer on the MediaSource classes found on `win` (MediaSource and, on Safari,
 * ManagedMediaSource) so every SourceBuffer created afterwards slices its large appends.
 * Idempotent. Returns true if at least one class was patched.
 */
export function installAppendSlicer(win = globalThis, options = {}) {
  let patched = false;
  for (const name of ["MediaSource", "ManagedMediaSource"]) {
    const Ctor = win && win[name];
    const proto = Ctor && Ctor.prototype;
    if (!proto || typeof proto.addSourceBuffer !== "function") continue;
    if (proto[PATCHED]) {
      patched = true;
      continue;
    }
    const nativeAdd = proto.addSourceBuffer;
    proto.addSourceBuffer = function addSourceBuffer(type) {
      const sb = nativeAdd.call(this, type);
      return sliceSourceBufferAppends(sb, options);
    };
    proto[PATCHED] = true;
    patched = true;
  }
  return patched;
}
