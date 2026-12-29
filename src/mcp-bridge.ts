// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { ExtensionAPI } from "./pi-types.js";
import { DISCORD_TOOL_DEFINITIONS, type DiscordSessionController } from "./session-bridge.js";

export const DISCORD_MCP_SERVER_NAME = "pi-discord";
const SOCKET_RE = /^dmcp-[a-f0-9]{16}\.sock$/u;
const MAX_LINE_BUFFER_BYTES = 1_024 * 1024;

/**
 * Self-contained stdio-to-Unix-socket MCP proxy executed via `node -e`.
 * Mirrors pi-agent-swarm's proven bridge pattern so both native Pi and pi-agy-acp
 * talk directly to the live session's authorization state without restarting MCP.
 */
const STDIO_PROXY_SCRIPT = `
const net = require("node:net");
const sockPath = process.argv[1];
const token = process.env.PI_DISCORD_MCP_TOKEN || "";
const client = net.createConnection(sockPath);
let connected = false;
let stdinEnded = false;
const queued = [];
client.on("connect", () => {
  client.write(JSON.stringify({ authToken: token }) + "\\n");
  connected = true;
  while (queued.length > 0) client.write(queued.shift() + "\\n");
  if (stdinEnded) client.end();
});
let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let nl;
  while ((nl = stdinBuf.indexOf("\\n")) >= 0) {
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    if (connected) client.write(line + "\\n");
    else queued.push(line);
  }
});
let sockBuf = "";
client.setEncoding("utf8");
client.on("data", (chunk) => {
  sockBuf += chunk;
  let nl;
  while ((nl = sockBuf.indexOf("\\n")) >= 0) {
    const line = sockBuf.slice(0, nl);
    sockBuf = sockBuf.slice(nl + 1);
    if (line.trim()) process.stdout.write(line + "\\n");
  }
});
client.on("error", (err) => {
  process.stderr.write("pi-discord MCP proxy error: " + err.message + "\\n");
  process.exit(1);
});
client.on("close", () => process.exit(0));
process.stdin.on("end", () => {
  stdinEnded = true;
  if (connected) client.end();
});
`.trim();

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export class DiscordMcpBridge {
  private server?: Server;
  private socketPath?: string;
  private token?: string;
  private readonly sockets = new Set<Socket>();
  private registered = false;
  private startPromise?: Promise<void>;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly controller: DiscordSessionController,
    private readonly baseDir: string,
  ) {}

  /**
   * Synchronously registers the MCP server descriptor so pi-agy-acp sees it immediately
   * at initial session/new snapshot, while binding the Unix socket in the background.
   */
  registerAndStart(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    const sockDir = join(this.baseDir, "mcp-sockets");
    const token = randomBytes(32).toString("hex");
    const socketPath = join(sockDir, `dmcp-${randomBytes(8).toString("hex")}.sock`);
    this.token = token;
    this.socketPath = socketPath;

    if (!this.registered && typeof this.pi.registerMcpServer === "function") {
      this.pi.registerMcpServer(DISCORD_MCP_SERVER_NAME, {
        command: process.execPath,
        args: ["-e", STDIO_PROXY_SCRIPT, socketPath],
        env: { PI_DISCORD_MCP_TOKEN: token },
        description:
          "Session-scoped Discord A2A bridge (discord_status, discord_channels, discord_inbox, discord_history, discord_send). Disabled by default until authorized via /discord on.",
      });
      this.registered = true;
    }

    this.startPromise = this.listenSocket(sockDir, socketPath, token);
    return this.startPromise;
  }

  async start(): Promise<void> {
    await this.registerAndStart();
  }

  private async listenSocket(sockDir: string, socketPath: string, token: string): Promise<void> {
    if (this.server) return;
    await mkdir(sockDir, { recursive: true, mode: 0o700 });
    await chmod(sockDir, 0o700).catch(() => undefined);
    await cleanupStaleSockets(sockDir).catch(() => undefined);

    const server = createServer((socket) => this.handleConnection(socket, token));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o600).catch(() => undefined);
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    const socketPath = this.socketPath;
    this.server = undefined;
    this.socketPath = undefined;
    this.token = undefined;
    this.startPromise = undefined;

    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (socketPath) {
      await rm(socketPath, { force: true }).catch(() => undefined);
    }
    if (this.registered && typeof this.pi.unregisterMcpServer === "function") {
      try {
        this.pi.unregisterMcpServer(DISCORD_MCP_SERVER_NAME);
      } catch {
        // Best-effort unregister.
      }
      this.registered = false;
    }
  }

  private handleConnection(socket: Socket, expectedToken: string): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let authenticated = false;
    let buffer = "";

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_LINE_BUFFER_BYTES) {
        socket.destroy();
        return;
      }
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line) continue;

        let parsed: Record<string, unknown>;
        try {
          const raw = JSON.parse(line);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            socket.destroy();
            return;
          }
          parsed = raw as Record<string, unknown>;
        } catch {
          socket.destroy();
          return;
        }

        if (!authenticated) {
          const candidate = typeof parsed.authToken === "string" ? parsed.authToken : "";
          const expectedBuf = Buffer.from(expectedToken, "utf8");
          const actualBuf = Buffer.from(candidate, "utf8");
          if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
            socket.destroy();
            return;
          }
          authenticated = true;
          continue;
        }

        void this.dispatchRpc(parsed as JsonRpcRequest)
          .then((response) => {
            if (response && !socket.destroyed) {
              socket.write(`${JSON.stringify(response)}\n`);
            }
          })
          .catch(() => {
            if (!socket.destroyed) socket.destroy();
          });
      }
    });

    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => this.sockets.delete(socket));
  }

  private async dispatchRpc(req: JsonRpcRequest): Promise<Record<string, unknown> | undefined> {
    const hasId = Object.hasOwn(req, "id") && req.id !== undefined;
    const id = req.id ?? null;
    const method = req.method;
    if (!method || !hasId || method.startsWith("notifications/")) return undefined;

    if (method === "ping") return rpcResult(id, {});
    if (method === "initialize") {
      return rpcResult(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: DISCORD_MCP_SERVER_NAME, version: "0.1.0" },
      });
    }
    if (method === "tools/list") {
      return rpcResult(id, { tools: DISCORD_TOOL_DEFINITIONS });
    }
    if (method === "tools/call") {
      const params = req.params ?? {};
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await this.controller.executeTool(name, args);
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        });
      } catch (err) {
        return rpcResult(id, {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        });
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
}

function rpcResult(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

async function cleanupStaleSockets(dir: string): Promise<void> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    if (!SOCKET_RE.test(name)) continue;
    const candidate = join(dir, name);
    const info = await lstat(candidate).catch(() => undefined);
    if (!info?.isSocket()) continue;
    const alive = await new Promise<boolean>((resolve) => {
      let settled = false;
      const sock = createConnection(candidate);
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        sock.destroy();
        resolve(ok);
      };
      const t = setTimeout(() => done(true), 200);
      sock.once("connect", () => done(true));
      sock.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "ECONNREFUSED" || err.code === "ENOENT") done(false);
        else done(true);
      });
    });
    if (!alive) {
      await rm(candidate, { force: true }).catch(() => undefined);
    }
  }
}
