// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
  ChannelType,
  Client,
  GatewayIntentBits,
  Partials,
  type GuildBasedChannel,
  type Message,
  type TextBasedChannel,
} from "discord.js";
import { HttpsProxyAgent } from "https-proxy-agent";
import { ProxyAgent } from "undici";
import { splitDiscordMessage } from "./formatting.js";
import type { StoredAttachment } from "./store.js";

export interface DiscordChannelInfo {
  channelId: string;
  guildId: string;
  name: string;
  type: "text" | "thread" | "other";
  parentId?: string;
}

export interface DiscordIncomingMessage {
  messageId: string;
  channelId: string;
  threadId?: string;
  authorId: string;
  authorName: string;
  authorIsBot: boolean;
  content: string;
  replyToId?: string;
  attachments: StoredAttachment[];
  mentionsSelf?: boolean;
  replyToSelf?: boolean;
  createdAt: number;
}

export const MAX_DISCORD_ATTACHMENTS = 10;
export const MAX_DISCORD_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export interface SentAttachmentInfo {
  filename: string;
  url: string;
  contentType?: string;
  size?: number;
}

export interface SendMessageParams {
  channelId: string;
  content: string;
  files?: string[];
  replyToMessageId?: string;
  threadName?: string;
}

export interface SendMessageResult {
  messageIds: string[];
  threadId?: string;
  attachments?: SentAttachmentInfo[];
}

export function validateAttachmentFiles(files: readonly string[]): void {
  if (files.length > MAX_DISCORD_ATTACHMENTS) {
    throw new Error(`Too many attachments: ${files.length} (Discord maximum is ${MAX_DISCORD_ATTACHMENTS} files per message)`);
  }
  for (const filePath of files) {
    if (!filePath || !existsSync(filePath)) {
      throw new Error(`Attachment file not found: ${filePath}`);
    }
    const st = statSync(filePath);
    if (!st.isFile()) {
      throw new Error(`Attachment path is not a regular file: ${filePath}`);
    }
    if (st.size > MAX_DISCORD_ATTACHMENT_BYTES) {
      throw new Error(
        `Attachment file too large (${st.size} bytes > ${MAX_DISCORD_ATTACHMENT_BYTES} bytes limit): ${filePath}`,
      );
    }
  }
}

export interface TransportHandlers {
  onMessage: (msg: DiscordIncomingMessage) => void;
  onChannelUpdate: (ch: DiscordChannelInfo) => void;
  onReady: (info: { botId: string; botTag: string }) => void;
  onWarn: (msg: string) => void;
}

export interface DiscordTransport {
  connect(handlers: TransportHandlers): Promise<void>;
  disconnect(): Promise<void>;
  getSelfBotId(): string | undefined;
  getSelfBotTag(): string | undefined;
  listGuildChannels(guildIds?: string[]): Promise<DiscordChannelInfo[]>;
  fetchChannelHistory(channelId: string, limit: number, beforeId?: string): Promise<DiscordIncomingMessage[]>;
  sendMessage(params: SendMessageParams): Promise<SendMessageResult>;
}

export interface DiscordJsTransportOptions {
  botToken: string;
  guildIds?: string[];
  proxyUrl?: string;
}

export class DiscordJsTransport implements DiscordTransport {
  private client?: Client;
  private selfBotId?: string;
  private selfBotTag?: string;
  private emptyContentWarned = false;

  constructor(private readonly options: DiscordJsTransportOptions) {}

  async connect(handlers: TransportHandlers): Promise<void> {
    if (this.client) return;

    const restOptions = this.options.proxyUrl
      ? { agent: new ProxyAgent(this.options.proxyUrl) }
      : undefined;
    const wsOptions = this.options.proxyUrl
      ? { agent: new HttpsProxyAgent(this.options.proxyUrl) }
      : undefined;

    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel, Partials.Message],
      ...(restOptions ? { rest: restOptions as any } : {}),
      ...(wsOptions ? { ws: wsOptions as any } : {}),
    });

    client.on("messageCreate", (message: Message) => {
      if (!message.guildId) return;
      if (this.options.guildIds?.length && !this.options.guildIds.includes(message.guildId)) return;

      const converted = convertMessage(message, this.selfBotId);
      if (
        !this.emptyContentWarned &&
        converted.authorId !== this.selfBotId &&
        !converted.content &&
        converted.attachments.length === 0
      ) {
        this.emptyContentWarned = true;
        handlers.onWarn(
          "Received a Discord message with empty content. Ensure 'Message Content Intent' is enabled in Discord Developer Portal -> Bot -> Privileged Gateway Intents.",
        );
      }

      if ("name" in message.channel && typeof message.channel.name === "string") {
        handlers.onChannelUpdate({
          channelId: message.channelId,
          guildId: message.guildId,
          name: message.channel.name,
          type: message.channel.isThread() ? "thread" : "text",
          parentId: message.channel.isThread() ? (message.channel.parentId ?? undefined) : undefined,
        });
      }
      handlers.onMessage(converted);
    });

    client.on("channelCreate", (ch) => {
      const info = convertGuildChannel(ch);
      if (info && this.isAllowedGuild(info.guildId)) handlers.onChannelUpdate(info);
    });
    client.on("channelUpdate", (_oldCh, newCh) => {
      if ("guildId" in newCh) {
        const info = convertGuildChannel(newCh);
        if (info && this.isAllowedGuild(info.guildId)) handlers.onChannelUpdate(info);
      }
    });
    client.on("threadCreate", (thread) => {
      if (this.isAllowedGuild(thread.guildId)) {
        handlers.onChannelUpdate({
          channelId: thread.id,
          guildId: thread.guildId,
          name: thread.name,
          type: "thread",
          parentId: thread.parentId ?? undefined,
        });
      }
    });
    client.on("error", (err) => {
      handlers.onWarn(`Discord client error: ${err.message}`);
    });

    const readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for Discord Gateway ready")), 30_000);
      client.once("clientReady", async (readyClient) => {
        clearTimeout(timer);
        this.selfBotId = readyClient.user.id;
        this.selfBotTag = readyClient.user.tag;
        try {
          const channels = await this.listGuildChannels(this.options.guildIds);
          for (const ch of channels) {
            handlers.onChannelUpdate(ch);
          }
        } catch (err) {
          handlers.onWarn(`Initial channel sync failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        handlers.onReady({ botId: readyClient.user.id, botTag: readyClient.user.tag });
        resolve();
      });
    });

    this.client = client;
    try {
      await client.login(this.options.botToken);
      await readyPromise;
    } catch (err) {
      await client.destroy().catch(() => undefined);
      this.client = undefined;
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client) {
      await client.destroy();
    }
  }

  getSelfBotId(): string | undefined {
    return this.selfBotId;
  }

  getSelfBotTag(): string | undefined {
    return this.selfBotTag;
  }

  async listGuildChannels(guildIds?: string[]): Promise<DiscordChannelInfo[]> {
    const client = this.requireClient();
    const out: DiscordChannelInfo[] = [];
    const targetGuildIds = guildIds?.length ? new Set(guildIds) : undefined;

    for (const guild of client.guilds.cache.values()) {
      if (targetGuildIds && !targetGuildIds.has(guild.id)) continue;
      const fetched = await guild.channels.fetch().catch(() => guild.channels.cache);
      for (const ch of fetched.values()) {
        if (!ch) continue;
        const info = convertGuildChannel(ch);
        if (info) out.push(info);
      }
      const activeThreads = await guild.channels.fetchActiveThreads().catch(() => undefined);
      if (activeThreads) {
        for (const th of activeThreads.threads.values()) {
          out.push({
            channelId: th.id,
            guildId: guild.id,
            name: th.name,
            type: "thread",
            parentId: th.parentId ?? undefined,
          });
        }
      }
    }
    return out;
  }

  async fetchChannelHistory(channelId: string, limit: number, beforeId?: string): Promise<DiscordIncomingMessage[]> {
    const client = this.requireClient();
    const ch = await client.channels.fetch(channelId);
    if (!ch || !ch.isTextBased()) {
      throw new Error(`Channel ${channelId} is not accessible or not text-based`);
    }
    const fetched = await (ch as TextBasedChannel).messages.fetch({
      limit: Math.max(1, Math.min(50, limit)),
      ...(beforeId ? { before: beforeId } : {}),
    });
    return [...fetched.values()].map((m) => convertMessage(m, this.selfBotId)).sort((a, b) => a.createdAt - b.createdAt);
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const client = this.requireClient();
    const ch = await client.channels.fetch(params.channelId);
    if (!ch || !ch.isTextBased() || !("send" in ch)) {
      throw new Error(`Channel ${params.channelId} is not sendable`);
    }

    const files = params.files ?? [];
    if (files.length > 0) {
      validateAttachmentFiles(files);
    }

    const chunks = params.content.trim() ? splitDiscordMessage(params.content, 2000) : files.length > 0 ? [""] : [];
    if (chunks.length === 0) {
      throw new Error("Refusing to send an empty Discord message (provide message text or files)");
    }

    const discordFiles = files.map((filePath) => ({
      attachment: filePath,
      name: basename(filePath),
    }));

    const buildPayload = (chunk: string, isFirst: boolean): Record<string, unknown> => {
      const payload: Record<string, unknown> = {};
      if (chunk.length > 0) payload.content = chunk;
      if (isFirst && discordFiles.length > 0) payload.files = discordFiles;
      if (isFirst && params.replyToMessageId) {
        payload.reply = { messageReference: params.replyToMessageId, failIfNotExists: false };
      }
      return payload;
    };

    let targetChannel: any = ch;
    let createdThreadId: string | undefined;
    const attachments: SentAttachmentInfo[] = [];

    const collectAttachments = (sent: any) => {
      if (!sent?.attachments) return;
      for (const a of sent.attachments.values()) {
        attachments.push({
          filename: a.name ?? "attachment",
          url: a.url,
          ...(a.contentType ? { contentType: a.contentType } : {}),
          ...(typeof a.size === "number" ? { size: a.size } : {}),
        });
      }
    };

    if (params.threadName && !ch.isThread() && "threads" in ch) {
      const starter = await (ch as any).send(buildPayload(chunks[0]!, true));
      collectAttachments(starter);
      const thread = await starter.startThread({ name: params.threadName.slice(0, 100) });
      createdThreadId = thread.id;
      targetChannel = thread;
      const ids: string[] = [starter.id];
      for (let i = 1; i < chunks.length; i += 1) {
        const sent = await targetChannel.send({ content: chunks[i] });
        ids.push(sent.id);
      }
      return {
        messageIds: ids,
        threadId: createdThreadId,
        ...(attachments.length > 0 ? { attachments } : {}),
      };
    }

    const ids: string[] = [];
    for (let i = 0; i < chunks.length; i += 1) {
      const sent = await targetChannel.send(buildPayload(chunks[i]!, i === 0));
      if (i === 0) collectAttachments(sent);
      ids.push(sent.id);
    }
    return {
      messageIds: ids,
      threadId: createdThreadId,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  private requireClient(): Client {
    if (!this.client) throw new Error("Discord transport is not connected");
    return this.client;
  }

  private isAllowedGuild(guildId: string): boolean {
    return !this.options.guildIds?.length || this.options.guildIds.includes(guildId);
  }
}

function convertGuildChannel(ch: GuildBasedChannel): DiscordChannelInfo | undefined {
  if (ch.isThread()) {
    return {
      channelId: ch.id,
      guildId: ch.guildId,
      name: ch.name,
      type: "thread",
      parentId: ch.parentId ?? undefined,
    };
  }
  if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) {
    return {
      channelId: ch.id,
      guildId: ch.guildId,
      name: ch.name,
      type: "text",
    };
  }
  return undefined;
}

function convertMessage(message: Message, selfBotId?: string): DiscordIncomingMessage {
  const authorName =
    message.member?.displayName || message.author.globalName || message.author.username || message.author.id;
  const attachments: StoredAttachment[] = [...message.attachments.values()].map((a) => ({
    filename: a.name ?? "attachment",
    url: a.url,
    contentType: a.contentType ?? undefined,
  }));
  const content = message.content ?? "";
  const mentionsSelf = Boolean(
    selfBotId &&
      (message.mentions?.users?.has(selfBotId) ||
        content.includes(`<@${selfBotId}>`) ||
        content.includes(`<@!${selfBotId}>`)),
  );
  return {
    messageId: message.id,
    channelId: message.channelId,
    threadId: message.channel.isThread() ? message.channelId : undefined,
    authorId: message.author.id,
    authorName,
    authorIsBot: Boolean(message.author.bot),
    content,
    replyToId: message.reference?.messageId ?? undefined,
    attachments,
    mentionsSelf,
    createdAt: message.createdTimestamp || Date.now(),
  };
}
