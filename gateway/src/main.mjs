#!/usr/bin/env node
// Service entry point. Exits non-zero (fail closed) on any configuration problem.
import { ConfigError, loadConfig } from "./config.mjs";
import { startGateway } from "./server.mjs";

function jsonLogger(event) {
  process.stderr.write(`${JSON.stringify({ t: new Date().toISOString(), ...event })}\n`);
}

try {
  const running = await startGateway(loadConfig(process.env), { logger: jsonLogger });
  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} catch (err) {
  jsonLogger({ event: "startup_failed", error: err instanceof ConfigError ? err.message : "unexpected error" });
  process.exit(1);
}
