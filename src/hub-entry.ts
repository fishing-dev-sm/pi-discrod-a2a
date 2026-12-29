// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { appendFileSync } from "node:fs";
import { resolveBaseDir } from "./config.js";
import { DiscordHubServer } from "./hub-daemon.js";
import { hubLogPath } from "./hub-protocol.js";

const baseDir = resolveBaseDir(process.argv[2]);
const logFile = hubLogPath(baseDir);

function log(line: string): void {
  try {
    appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`, { mode: 0o600, encoding: "utf8" });
  } catch {
    // Ignore log errors.
  }
}

const server = new DiscordHubServer({ baseDir });

async function main(): Promise<void> {
  log(`Starting pi-discord hub daemon (pid=${process.pid}, baseDir=${baseDir})`);
  await server.start();
  log("pi-discord hub daemon ready");
}

const shutdown = async (signal: string) => {
  log(`Received ${signal}, shutting down hub daemon`);
  await server.stop().catch((err) => log(`Shutdown error: ${String(err)}`));
  process.exit(0);
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("uncaughtException", (err) => {
  log(`Uncaught exception: ${err.stack ?? err.message}`);
});
process.on("unhandledRejection", (reason) => {
  log(`Unhandled rejection: ${String(reason)}`);
});

main().catch((err) => {
  log(`Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
