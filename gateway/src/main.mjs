#!/usr/bin/env node
// Service entry point. Exits non-zero (fail closed) on any configuration problem.
import { ConfigError, loadConfig } from "./config.mjs";
import { createLogFile } from "./log-file.mjs";
import { startGateway } from "./server.mjs";

// The service manager usually collects stderr (WinSW on Windows). Where it can't limit the size, name a file.
const logLine = process.env.LUMEX_GATEWAY_LOG_FILE
  ? createLogFile(process.env.LUMEX_GATEWAY_LOG_FILE)
  : (line) => process.stderr.write(`${line}\n`);

function jsonLogger(event) {
  logLine(JSON.stringify({ t: new Date().toISOString(), ...event }));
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
