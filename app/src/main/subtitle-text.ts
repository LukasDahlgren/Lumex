/**
 * Text helpers for subtitle files, which are untrusted and parsed in the main process. Everything
 * here runs in linear time: an unclosed "{" or "<" must not make a regex rescan the rest of the line.
 */

/** Replaces each {open}...{close} span. Text after the last close cannot match, so it is never scanned. */
export function replaceSpans(text: string, close: ">" | "}", pattern: RegExp, replace: (span: string) => string): string {
  const end = text.lastIndexOf(close) + 1;
  return end ? text.slice(0, end).replace(pattern, (span) => replace(span)) + text.slice(end) : text;
}

/** Removes trailing NUL padding. */
export function trimTrailingNuls(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

/** True when an override block turns on vector drawing (\p1 and up): shapes, not text. */
function hasDrawing(dialogue: string): boolean {
  let inBlock = false;
  for (const [token] of dialogue.matchAll(/[{}]|\\p[1-9]/g)) {
    if (token === "{") inBlock = true;
    else if (token === "}") inBlock = false;
    else if (inBlock) return true;
  }
  return false;
}

/** The trimmed, non-empty lines of an ASS/SSA dialogue, with overrides reduced to b/i/u tags. */
export function assDialogueLines(dialogue: string): string[] {
  if (hasDrawing(dialogue)) return [];
  const open = { i: false, b: false, u: false };
  const closeAll = () => {
    let html = "";
    for (const tag of ["u", "b", "i"] as const) {
      if (open[tag]) html += `</${tag}>`;
      open[tag] = false;
    }
    return html;
  };
  const styled = replaceSpans(dialogue, "}", /\{[^}]*\}/g, (tags) => {
    let html = "";
    for (const m of tags.matchAll(/\\([ibu])(\d)/g)) {
      const tag = m[1] as "i" | "b" | "u";
      const on = m[2] !== "0";
      if (on && !open[tag]) html += `<${tag}>`;
      if (!on && open[tag]) html += `</${tag}>`;
      open[tag] = on;
    }
    return /\\r(?![a-z])/.test(tags) ? html + closeAll() : html;
  }).replace(/\\N|\\n/g, "\n").replace(/\\h/g, " ");
  return (styled + closeAll()).split("\n").map((l) => l.trim()).filter(Boolean);
}
