// Starts the public and management listeners on loopback. Imported by main.mjs and tests.
import http from "node:http";
import { ConfigError } from "./config.mjs";
import { createGateway } from "./gateway.mjs";
import { createManagementHandler } from "./management.mjs";
import { argon2Available } from "./password.mjs";

// Must exceed Caddy's upstream keepalive (2 min by default) so Caddy never reuses a socket the gateway closed;
// Go does not retry non-idempotent requests such as POST /login on such a socket.
export const KEEP_ALIVE_TIMEOUT_MS = 150_000;

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server.address());
    });
  });
}

/** Start both loopback listeners. Returns { gateway, publicServer, managementServer, close() }. */
export async function startGateway(config, { logger = () => {}, now } = {}) {
  if (!argon2Available()) throw new ConfigError("this Node.js runtime lacks crypto.argon2; upgrade Node.js");
  if (config.listenHost !== "127.0.0.1" || config.backend.host !== "127.0.0.1") throw new ConfigError("loopback only");
  const L = config.limits;
  const gateway = createGateway({ config, logger, ...(now ? { now } : {}) });
  const publicServer = http.createServer({
    maxHeaderSize: L.maxHeaderBytes,
    headersTimeout: 10_000,
    requestTimeout: L.clientRequestTimeoutMs,
    keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
  }, gateway.handler);
  publicServer.maxConnections = L.maxConnections;
  publicServer.maxRequestsPerSocket = 1000;
  const managementServer = http.createServer({ maxHeaderSize: 8192, headersTimeout: 5_000, requestTimeout: 10_000 },
    createManagementHandler({ config, gateway }));
  managementServer.maxConnections = 16;
  const pub = await listen(publicServer, config.listenPort, config.listenHost);
  const mgmt = await listen(managementServer, config.managementPort, "127.0.0.1");
  gateway.start();
  logger({ event: "listening", port: pub.port, managementPort: mgmt.port, passwordConfigured: gateway.status().passwordConfigured });
  return {
    gateway,
    publicServer,
    managementServer,
    async close() {
      gateway.stop();
      publicServer.closeAllConnections();
      managementServer.closeAllConnections();
      await Promise.all([new Promise((r) => publicServer.close(r)), new Promise((r) => managementServer.close(r))]);
    },
  };
}
