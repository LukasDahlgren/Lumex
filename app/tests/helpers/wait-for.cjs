/** Polls until `ready()` is truthy, so tests don't guess how long background work takes. */
async function waitFor(ready, message = "condition", timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

module.exports = { waitFor };
