// Preserves single-module reload semantics when tests evict `main/rclone.js` from `require.cache`.
// In normal execution `main/rclone.js` is loaded once and cached, so this runs only on initial load.
if (typeof require !== "undefined" && require.cache) {
  for (const mod of [
    "./reset",
    "./process",
    "./state",
    "./prefetch",
    "./proxy",
    "./stream-server",
    "./rc-stats",
    "./remote",
  ]) {
    try {
      delete require.cache[require.resolve(mod)];
    } catch {
      // Ignore modules not yet resolved
    }
  }
}
