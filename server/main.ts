// Start the single-user phone service. Herdr owns all terminal processes.
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_DIR, ALLOWED_IPS, BRIDGE_SOCK, HC_BIN, HOST, PORT, PUBLIC_HOSTS, SESSIONS_DIR, STATE_DIR } from "./config.ts";
import { log, setLogFile } from "./log.ts";
import { Service } from "./service.ts";
import { Api } from "./api.ts";

setLogFile(path.join(STATE_DIR, "service.log"));
log(`herdr-mobile starting (pid ${process.pid}, node ${process.version})`);
if (HOST === "0.0.0.0" || HOST === "::") {
  log("refusing to listen on all interfaces; use 127.0.0.1 behind an HTTPS proxy");
  process.exit(1);
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const svc = new Service({ stateDir: STATE_DIR, agentDir: AGENT_DIR, sessionsDir: SESSIONS_DIR, bridgeSock: BRIDGE_SOCK, hcBin: HC_BIN,
  agyDir: path.join(os.homedir(), ".gemini", "antigravity-cli") });
const api = new Api(svc, { publicHosts: PUBLIC_HOSTS, staticDir: path.join(root, "web", "dist"), allowedIps: ALLOWED_IPS });
const server = http.createServer((req, res) => api.handle(req, res));
server.keepAliveTimeout = 65_000;
server.requestTimeout = 0; // SSE streams stay open

async function main() {
  await svc.start();
  server.listen(PORT, HOST, () => log(`http listening on http://${HOST}:${PORT}; public hosts: ${PUBLIC_HOSTS.join(", ") || "(none)"}`));
}

function shutdown(sig: string) {
  log(`${sig}: shutting down`);
  svc.stop();
  server.close();
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("uncaughtException", (e) => log("uncaught:", String(e?.stack ?? e)));
process.on("unhandledRejection", (e) => log("unhandled rejection:", String((e as Error)?.stack ?? e)));

main().catch((e) => {
  log("startup failed:", String(e?.stack ?? e));
  process.exit(1);
});
