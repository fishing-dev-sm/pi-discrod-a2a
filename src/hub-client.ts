// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, openSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensurePrivateDir } from "./config.js";
import {
  hubLogPath,
  hubSocketPath,
  type HubRpcRequest,
  type HubRpcResponse,
  type HubStatusResult,
} from "./hub-protocol.js";
import type { SendMessageResult } from "./hub-transport.js";
import type { StoredChannel } from "./store.js";

export interface HubClientOptions {
  baseDir: string;
  autoSpawn?: boolean;
  timeoutMs?: number;
}

export class HubClient {
  private readonly baseDir: string;
  private readonly autoSpawn: boolean;
  private readonly timeoutMs: number;

  constructor(options: HubClientOptions) {
    this.baseDir = options.baseDir;
    this.autoSpawn = options.autoSpawn ?? true;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  async isAlive(): Promise<boolean> {
    try {
      await this.rawCall("ping", {}, 800);
      return true;
    } catch {
      return false;
    }
  }

  async ensureRunning(): Promise<void> {
    if (await this.isAlive()) return;
    if (!this.autoSpawn) {
      throw new Error("pi-discord hub daemon is not running");
    }

    ensurePrivateDir(this.baseDir);
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const entryJs = resolveHubEntryScript(currentDir);
    if (!entryJs) {
      throw new Error(`Hub entry script not found near: ${currentDir}`);
    }

    const logFd = openSync(hubLogPath(this.baseDir), "a", 0o600);
    const child = spawn(process.execPath, [entryJs, this.baseDir], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
    child.unref();

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      if (await this.isAlive()) return;
    }
    throw new Error(`Timed out starting pi-discord hub daemon. Inspect logs at ${hubLogPath(this.baseDir)}`);
  }

  async status(): Promise<HubStatusResult> {
    return (await this.call("status", {})) as HubStatusResult;
  }

  async listChannels(): Promise<StoredChannel[]> {
    const res = (await this.call("channels", {})) as { channels?: StoredChannel[] };
    return res.channels ?? [];
  }

  async syncHistory(channelId: string, limit = 20, beforeId?: string): Promise<{ fetched: number; inserted: number }> {
    return (await this.call("sync_history", { channelId, limit, beforeId })) as { fetched: number; inserted: number };
  }

  async send(params: {
    channelId: string;
    content: string;
    files?: string[];
    replyToMessageId?: string;
    threadName?: string;
  }): Promise<SendMessageResult> {
    const timeoutMs = params.files && params.files.length > 0 ? Math.max(this.timeoutMs, 60_000) : this.timeoutMs;
    return (await this.call("send", params, timeoutMs)) as SendMessageResult;
  }

  async shutdown(): Promise<void> {
    if (!(await this.isAlive())) return;
    await this.rawCall("shutdown", {}, 3000).catch(() => undefined);
  }

  private async call(
    method: HubRpcRequest["method"],
    params: Record<string, unknown>,
    timeoutOverrideMs?: number,
  ): Promise<unknown> {
    const timeoutMs = timeoutOverrideMs ?? this.timeoutMs;
    try {
      return await this.rawCall(method, params, timeoutMs);
    } catch (err) {
      if (!this.autoSpawn || method === "shutdown") throw err;
      await this.ensureRunning();
      return this.rawCall(method, params, timeoutMs);
    }
  }

  private rawCall(method: HubRpcRequest["method"], params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const sockPath = hubSocketPath(this.baseDir);
    const id = randomUUID();
    const payload: HubRpcRequest = { id, method, params };

    return new Promise((resolve, reject) => {
      let settled = false;
      const socket = createConnection(sockPath);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`Hub RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const finish = (err: Error | undefined, val?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(val);
      };

      let buf = "";
      socket.setEncoding("utf8");
      socket.once("connect", () => {
        socket.write(`${JSON.stringify(payload)}\n`);
      });
      socket.on("data", (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl).trim();
        try {
          const res = JSON.parse(line) as HubRpcResponse;
          if (res.ok) finish(undefined, res.result);
          else finish(new Error(res.error || `Hub RPC '${method}' failed`));
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
      socket.once("error", (err) => finish(err));
      socket.once("close", () => {
        if (!settled) finish(new Error(`Hub socket closed before responding to '${method}'`));
      });
    });
  }
}

export function resolveHubEntryScript(currentDir: string): string | undefined {
  const candidates = [
    join(currentDir, "hub-entry.js"),
    join(currentDir, "..", "dist", "src", "hub-entry.js"),
    join(currentDir, "hub-entry.ts"),
  ];
  return candidates.find((p) => existsSync(p));
}
