// Tizen 3.0 TVs (2017) run Chromium 47, which has no CSS custom properties (Chromium 49).
// tv/tizen/css/tv.css keeps its :root tokens; the packaged copy gets every var(--x) replaced
// with the token's value. Only plain :root tokens are supported, which is all tv.css uses.
export function flattenCssVars(css) {
  const root = /:root\s*\{([^}]*)\}/.exec(css);
  if (!root) return css;
  const tokens = {};
  for (const m of root[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+)(?:;|$)/g)) tokens[m[1]] = m[2].trim();

  const resolve = (value, depth = 0) =>
    value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/g, (whole, name, fallback) => {
      if (depth > 10) throw new Error(`tv.css: ${name} refers back to itself`);
      if (name in tokens) return resolve(tokens[name], depth + 1);
      if (fallback !== undefined) return resolve(fallback.trim(), depth + 1);
      throw new Error(`tv.css uses ${name}, which :root does not define`);
    });

  return resolve(css.replace(root[0], "")).replace(/^\s*\n/, "");
}
