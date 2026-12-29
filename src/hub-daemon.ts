// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { ensurePrivateDir, loadConfig, resolveProxyUrl, type DiscordConfig } from "./config.js";
import { hubPidPath, hubSocketPath, type HubRpcRequest, type HubRpcResponse, type HubStatusResult } from "./hub-protocol.js";
import { DiscordJsTransport, validateAttachmentFiles, type DiscordTransport } from "./hub-transport.js";
import { DiscordStore } from "./store.js";

const MAX_RPC_BUFFER_BYTES = 1_024 * 1024;

export interface DiscordHubServerOptions {
  baseDir: string;
  transport?: DiscordTransport;
  config?: DiscordConfig;
}

export class DiscordHubServer {
  private readonly baseDir: string;
  private readonly store: DiscordStore;
  private readonly transport: DiscordTransport;
  private readonly config?: DiscordConfig;
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private readonly sendQueues = new Map<string, Promise<unknown>>();
  private readonly warnings: string[] = [];
  private connected = false;
  private botId?: string;
  private botTag?: string;
  private readonly startedAt = Date.now();
  private pruneTimer?: NodeJS.Timeout;

  constructor(options: DiscordHubServerOptions) {
    this.baseDir = options.baseDir;
    ensurePrivateDir(this.baseDir);
    this.config = options.config ?? loadConfig(this.baseDir);
    this.store = new DiscordStore(this.baseDir);

    if (options.transport) {
      this.transport = options.transport;
    } else {
      if (!this.config) {
        this.store.close();
        throw new Error(`Missing pi-discord config in ${this.baseDir}. Run /discord setup first.`);
      }
      this.transport = new DiscordJsTransport({
        botToken: this.config.botToken,
        guildIds: this.config.guildIds,
        proxyUrl: resolveProxyUrl(this.config),
      });
    }
  }

  async start(): Promise<void> {
    if (this.server) return;

    await this.transport.connect({
      onReady: ({ botId, botTag }) => {
        this.connected = true;
        this.botId = botId;
        this.botTag = botTag;
      },
      onChannelUpdate: (ch) => {
        if (this.isAllowedChannel(ch.channelId, ch.parentId)) {
          this.store.upsertChannel({ ...ch, updatedAt: Date.now() });
        }
      },
      onMessage: (msg) => {
        const selfId = this.botId ?? this.transport.getSelfBotId();
        // Critical A2A rule: filter ONLY our own bot to prevent self-echo, while accepting all other bots & humans.
        if (selfId && msg.authorId === selfId) return;
        const ch = this.store.getChannel(msg.channelId);
        if (!this.isAllowedChannel(msg.channelId, ch?.parentId)) return;
        const mentionsSelf = Boolean(
          msg.mentionsSelf ||
            (selfId && (msg.content.includes(`<@${selfId}>`) || msg.content.includes(`<@!${selfId}>`))),
        );
        const replyToSelf = Boolean(msg.replyToSelf || (msg.replyToId && this.store.isSelfSentMessage(msg.replyToId)));
        this.store.insertMessage({ ...msg, mentionsSelf, replyToSelf });
      },
      onWarn: (warning) => {
        this.warnings.push(warning);
        if (this.warnings.length > 20) this.warnings.shift();
      },
    });

    const sockPath = hubSocketPath(this.baseDir);
    if (existsSync(sockPath)) {
      rmSync(sockPath, { force: true });
    }

    const server = createServer((socket) => this.handleSocket(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sockPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.getuid) {
      chmodSync(sockPath, 0o600);
    }
    writeFileSync(hubPidPath(this.baseDir), `${process.pid}\n`, { mode: 0o600, encoding: "utf8" });

    this.server = server;
    const retention = this.config?.retentionDays ?? 14;
    this.store.pruneOldMessages(retention);
    this.pruneTimer = setInterval(() => {
      try {
        this.store.pruneOldMessages(retention);
      } catch {
        // Ignore periodic prune failure.
      }
    }, 3_600_000);
    this.pruneTimer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.pruneTimer);
    this.pruneTimer = undefined;

    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    await this.transport.disconnect().catch(() => undefined);
    this.connected = false;
    rmSync(hubSocketPath(this.baseDir), { force: true });
    rmSync(hubPidPath(this.baseDir), { force: true });
    this.store.close();
  }

  private isAllowedChannel(channelId: string, parentId?: string): boolean {
    const allow = this.config?.allowedChannelIds;
    if (!allow || allow.length === 0) return true;
    return allow.includes(channelId) || (parentId !== undefined && allow.includes(parentId));
  }

  private handleSocket(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_RPC_BUFFER_BYTES) {
        socket.destroy();
        return;
      }
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line) continue;

        let req: HubRpcRequest;
        try {
          req = JSON.parse(line) as HubRpcRequest;
        } catch {
          socket.destroy();
          return;
        }

        void this.dispatch(req)
          .then((res) => {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify(res)}\n`);
            }
          })
          .catch((err) => {
            if (!socket.destroyed) {
              const res: HubRpcResponse = {
                id: req.id ?? "",
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
              socket.write(`${JSON.stringify(res)}\n`);
            }
          });
      }
    });

    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => this.sockets.delete(socket));
  }

  private async dispatch(req: HubRpcRequest): Promise<HubRpcResponse> {
    try {
      const result = await this.execute(req.method, req.params ?? {});
      return { id: req.id, ok: true, result };
    } catch (err) {
      return { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async execute(method: HubRpcRequest["method"], params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "ping":
        return { pong: true, pid: process.pid };
      case "status": {
        const status: HubStatusResult = {
          connected: this.connected,
          pid: process.pid,
          botId: this.botId ?? this.transport.getSelfBotId(),
          botTag: this.botTag ?? this.transport.getSelfBotTag(),
          warnings: [...this.warnings],
          startedAt: this.startedAt,
        };
        return status;
      }
      case "channels": {
        const channels = await this.transport.listGuildChannels(this.config?.guildIds);
        for (const ch of channels) {
          if (this.isAllowedChannel(ch.channelId, ch.parentId)) {
            this.store.upsertChannel({ ...ch, updatedAt: Date.now() });
          }
        }
        return { channels: this.store.listChannels(this.config?.allowedChannelIds) };
      }
      case "sync_history": {
        const channelId = String(params.channelId ?? "").trim();
        if (!channelId) throw new Error("channelId is required");
        const limit = typeof params.limit === "number" ? Math.max(1, Math.min(50, params.limit)) : 20;
        const beforeId = typeof params.beforeId === "string" ? params.beforeId : undefined;
        const msgs = await this.transport.fetchChannelHistory(channelId, limit, beforeId);
        const selfId = this.botId ?? this.transport.getSelfBotId();
        let inserted = 0;
        for (const msg of msgs) {
          if (selfId && msg.authorId === selfId) continue;
          const mentionsSelf = Boolean(
            msg.mentionsSelf ||
              (selfId && (msg.content.includes(`<@${selfId}>`) || msg.content.includes(`<@!${selfId}>`))),
          );
          const replyToSelf = Boolean(msg.replyToSelf || (msg.replyToId && this.store.isSelfSentMessage(msg.replyToId)));
          if (this.store.insertMessage({ ...msg, mentionsSelf, replyToSelf })) inserted += 1;
        }
        return { fetched: msgs.length, inserted };
      }
      case "send": {
        const channelId = String(params.channelId ?? "").trim();
        const content = typeof params.content === "string" ? params.content : "";
        const rawFiles = Array.isArray(params.files) ? params.files : [];
        const files: string[] = [];
        for (const item of rawFiles) {
          if (typeof item !== "string" || !item.trim()) {
            throw new Error("files must be an array of non-empty file path strings");
          }
          files.push(item.trim());
        }
        const replyToMessageId =
          typeof params.replyToMessageId === "string" && params.replyToMessageId.trim()
            ? params.replyToMessageId.trim()
            : undefined;
        const threadName =
          typeof params.threadName === "string" && params.threadName.trim() ? params.threadName.trim() : undefined;
        if (!channelId) throw new Error("channelId is required");
        if (!content.trim() && files.length === 0) {
          throw new Error("Either content or files must be non-empty");
        }
        if (files.length > 0) {
          validateAttachmentFiles(files);
        }
        return this.enqueueSend(channelId, async () => {
          const result = await this.transport.sendMessage({
            channelId,
            content,
            ...(files.length > 0 ? { files } : {}),
            replyToMessageId,
            threadName,
          });
          const targetCh = result.threadId ?? channelId;
          for (const id of result.messageIds) {
            this.store.recordSelfSentMessage(id, targetCh);
          }
          return result;
        });
      }
      case "shutdown": {
        setTimeout(() => {
          void this.stop();
        }, 20);
        return { stopping: true };
      }
      default:
        throw new Error(`Unknown hub method: ${String(method)}`);
    }
  }

  private enqueueSend<T>(channelId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sendQueues.get(channelId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const cleanup = next.finally(() => {
      if (this.sendQueues.get(channelId) === cleanup) {
        this.sendQueues.delete(channelId);
      }
    });
    this.sendQueues.set(channelId, cleanup);
    return next;
  }
}
