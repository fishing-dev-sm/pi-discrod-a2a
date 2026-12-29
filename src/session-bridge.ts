// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { resolve } from "node:path";
import {
  DEFAULT_LOOKBACK_MINUTES,
  DEFAULT_MAX_INJECT_BYTES,
  DEFAULT_MAX_INJECT_MESSAGES,
  loadConfig,
  saveConfig,
  type DiscordConfig,
} from "./config.js";
import { formatAwarenessBlock, UNTRUSTED_AWARENESS_HEADER } from "./formatting.js";
import { HubClient } from "./hub-client.js";
import { validateAttachmentFiles } from "./hub-transport.js";
import type { ExtensionContext } from "./pi-types.js";
import { formatDiscordStatusBadge } from "./status-badge.js";
import { DiscordStore, type CursorWatermark, type SessionBinding, type StoredChannel } from "./store.js";

export const DISCORD_AWARENESS_CUSTOM_TYPE = "pi-discord:awareness:v1";

export interface DiscordToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const DISCORD_TOOL_DEFINITIONS: readonly DiscordToolDefinition[] = [
  {
    name: "discord_status",
    description:
      "Check pi-discord authorization status (ON/OFF), bound Discord channels, unread count, and Hub connection state for this SOLO/LEADER session.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "discord_channels",
    description:
      "List available Discord channels/threads within configured allowlist and show which ones are bound to this session. Requires /discord on.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "discord_inbox",
    description:
      "Fetch unread messages from bound Discord channels/threads as untrusted external awareness context and advance the session read cursor. Requires /discord on.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "discord_history",
    description:
      "Fetch recent historical messages from a bound Discord channel or its child thread. Requires /discord on.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string", description: "Bound channel or child thread ID (defaults to session default channel)" },
        limit: { type: "integer", description: "Number of messages to fetch (1-50, default 20)" },
        beforeMessageId: { type: "string", description: "Optional message ID to page older history before" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "discord_send",
    description:
      "Send a natural-language message and/or up to 10 local file attachments (images, zip archives, etc.) to a bound Discord channel or child thread (text auto-chunked to <=2000 chars). Authorized immediately once the user runs /discord on until /discord off. Never leak local secrets.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Optional natural-language message content (required when files is omitted)" },
        files: {
          type: "array",
          items: { type: "string" },
          maxItems: 10,
          description: "Optional list of up to 10 local file paths to attach (images, zip archives, logs, etc.)",
        },
        channelId: { type: "string", description: "Optional target bound channel/thread ID (defaults to session default channel)" },
        replyToMessageId: { type: "string", description: "Optional Discord message ID to reply to" },
        threadName: { type: "string", description: "Optional public thread name to start from this message" },
      },
      additionalProperties: false,
    },
  },
] as const;

export interface SessionControllerOptions {
  baseDir: string;
  autoSpawnHub?: boolean;
}

export class DiscordSessionController {
  private readonly baseDir: string;
  private readonly hubClient: HubClient;
  private store?: DiscordStore;
  private lastCtx?: ExtensionContext;
  private currentSessionId?: string;
  private currentBoxId?: string;
  private pollTimer?: NodeJS.Timeout;
  private lastNotifiedUnread = 0;

  constructor(options: SessionControllerOptions) {
    this.baseDir = options.baseDir;
    this.hubClient = new HubClient({
      baseDir: this.baseDir,
      autoSpawn: options.autoSpawnHub ?? true,
    });
  }

  getHubClient(): HubClient {
    return this.hubClient;
  }

  getContext(): ExtensionContext | undefined {
    return this.lastCtx;
  }

  private getStore(): DiscordStore {
    if (!this.store) {
      this.store = new DiscordStore(this.baseDir);
    }
    return this.store;
  }

  private getConfig(): DiscordConfig | undefined {
    return loadConfig(this.baseDir);
  }

  onSessionStart(ctx: ExtensionContext): void {
    this.lastCtx = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    const previousId = findPreviousHandoffSessionId(ctx, sessionId);
    const store = this.getStore();
    this.currentSessionId = sessionId;
    this.currentBoxId = store.resolveBox(sessionId, previousId);
    this.lastNotifiedUnread = 0;
    this.startPolling();
    this.refreshStatusUi();
  }

  onSessionShutdown(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    if (this.lastCtx?.ui.setStatus) {
      this.lastCtx.ui.setStatus("pi-discord", undefined);
    }
    try {
      this.store?.close();
    } catch {
      // Ignore close errors.
    }
    this.store = undefined;
  }

  private ensureSessionContext(ctx?: ExtensionContext): { sessionId: string; boxId: string; store: DiscordStore } {
    if (ctx) {
      this.lastCtx = ctx;
      const incomingId = ctx.sessionManager.getSessionId();
      if (incomingId !== this.currentSessionId || !this.currentBoxId) {
        this.onSessionStart(ctx);
      }
    }
    if (!this.currentSessionId || !this.currentBoxId) {
      throw new Error("pi-discord session is not initialized yet");
    }
    return {
      sessionId: this.currentSessionId,
      boxId: this.currentBoxId,
      store: this.getStore(),
    };
  }

  private getBinding(): SessionBinding | undefined {
    if (!this.currentBoxId) return undefined;
    return this.getStore().getSessionBinding(this.currentBoxId);
  }

  private requireEnabledBinding(ctx?: ExtensionContext): {
    sessionId: string;
    boxId: string;
    store: DiscordStore;
    binding: SessionBinding;
  } {
    const base = this.ensureSessionContext(ctx);
    const binding = base.store.getSessionBinding(base.boxId);
    if (!binding || !binding.enabled) {
      throw new Error(
        "pi-discord is not enabled for this session. Ask the user to authorize it with /discord on.",
      );
    }
    return { ...base, binding };
  }

  async enable(
    ctx: ExtensionContext,
    options: { channelQuery?: string; backfillCount?: number; append?: boolean } = {},
  ): Promise<SessionBinding> {
    const config = this.getConfig();
    if (!config) {
      throw new Error("pi-discord is not configured yet. Run /discord setup first.");
    }
    const { sessionId, boxId, store } = this.ensureSessionContext(ctx);

    // Ensure hub is reachable and channel cache is populated.
    await this.hubClient.ensureRunning();
    const liveChannels = await this.hubClient.listChannels().catch(() => store.listChannels(config.allowedChannelIds));
    const channels = liveChannels.length > 0 ? liveChannels : store.listChannels(config.allowedChannelIds);

    let targetChannel: StoredChannel | undefined;
    const query = options.channelQuery?.trim() || config.defaultChannelId;
    if (query) {
      targetChannel = store.resolveChannel(query, config.allowedChannelIds);
      if (!targetChannel) {
        // Fallback: if query looks like a raw numeric/snowflake ID and allowed, accept it directly.
        if (!config.allowedChannelIds || config.allowedChannelIds.includes(query)) {
          targetChannel = {
            channelId: query,
            guildId: config.guildIds?.[0] ?? "",
            name: query,
            type: "text",
            updatedAt: Date.now(),
          };
          store.upsertChannel(targetChannel);
        }
      }
    } else if (channels.length === 1) {
      targetChannel = channels[0];
    } else if (channels.length > 1 && ctx.hasUI && ctx.ui.select) {
      const labels = channels.map((c) => `#${c.name} (${c.channelId})`);
      const picked = await ctx.ui.select("Select Discord channel to authorize for this session:", labels);
      if (picked) {
        const idx = labels.indexOf(picked);
        if (idx >= 0) targetChannel = channels[idx];
      }
    }

    if (!targetChannel) {
      throw new Error(
        "No target Discord channel specified or found. Pass a channel ID/name (e.g. /discord on <channel>) or set defaultChannelId in /discord setup.",
      );
    }

    if (
      config.allowedChannelIds &&
      config.allowedChannelIds.length > 0 &&
      !config.allowedChannelIds.includes(targetChannel.channelId) &&
      !(targetChannel.parentId && config.allowedChannelIds.includes(targetChannel.parentId))
    ) {
      throw new Error(`Channel ${targetChannel.channelId} is not in allowedChannelIds.`);
    }

    const existing = store.getSessionBinding(boxId);
    const channelIds =
      options.append && existing
        ? [...new Set([...existing.channelIds, targetChannel.channelId])]
        : [targetChannel.channelId];
    const defaultChannelId =
      options.append && existing?.defaultChannelId ? existing.defaultChannelId : targetChannel.channelId;

    const explicitBackfill =
      options.backfillCount !== undefined ? Math.max(0, Math.min(50, options.backfillCount)) : undefined;
    const lookbackMinutes = config.defaultLookbackMinutes ?? DEFAULT_LOOKBACK_MINUTES;
    const lookbackMs = lookbackMinutes * 60_000;

    if (explicitBackfill !== undefined && explicitBackfill > 0) {
      await this.hubClient.syncHistory(targetChannel.channelId, explicitBackfill).catch(() => undefined);
    } else if (explicitBackfill === undefined && lookbackMs > 0) {
      const syncTargets = store.expandWithChildThreads([targetChannel.channelId]);
      await Promise.allSettled(
        syncTargets.map((chId) => this.hubClient.syncHistory(chId, 25)),
      );
    }
    store.initCursors(boxId, [targetChannel.channelId], {
      backfillCount: explicitBackfill,
      lookbackMs,
    });

    const binding = store.setSessionBinding(boxId, sessionId, {
      enabled: true,
      channelIds,
      defaultChannelId,
    });
    this.lastNotifiedUnread = 0;
    this.refreshStatusUi();
    return binding;
  }

  disable(ctx: ExtensionContext): SessionBinding | undefined {
    const { sessionId, boxId, store } = this.ensureSessionContext(ctx);
    const existing = store.getSessionBinding(boxId);
    const binding = store.setSessionBinding(boxId, sessionId, {
      enabled: false,
      channelIds: existing?.channelIds ?? [],
      defaultChannelId: existing?.defaultChannelId,
    });
    this.lastNotifiedUnread = 0;
    this.refreshStatusUi();
    return binding;
  }

  saveSetup(config: DiscordConfig): void {
    saveConfig(this.baseDir, config);
  }

  /**
   * Native Pi hook: yields an untrusted awareness message before agent start without advancing cursors yet.
   */
  beforeAgentStart(ctx: ExtensionContext): {
    message: {
      customType: string;
      display: boolean;
      content: string;
      details: { lastByChannel: Record<string, CursorWatermark> };
    };
  } | undefined {
    const { boxId, store } = this.ensureSessionContext(ctx);
    const binding = store.getSessionBinding(boxId);
    if (!binding?.enabled || binding.channelIds.length === 0) return undefined;

    const formatted = this.buildPendingAwareness(boxId, binding.channelIds);
    if (!formatted) return undefined;

    return {
      message: {
        customType: DISCORD_AWARENESS_CUSTOM_TYPE,
        display: true,
        content: formatted.text,
        details: { lastByChannel: formatted.lastByChannel },
      },
    };
  }

  /**
   * Native Pi hook: commits cursor progression only once the injected custom message finishes rendering/recording.
   */
  onMessageEnd(ctx: ExtensionContext, event: { message?: { role?: string; customType?: string; details?: unknown } }): void {
    const msg = event?.message;
    if (!msg || msg.role !== "custom" || msg.customType !== DISCORD_AWARENESS_CUSTOM_TYPE) return;
    const details = msg.details as { lastByChannel?: Record<string, CursorWatermark> } | undefined;
    if (!details?.lastByChannel) return;
    const { boxId, store } = this.ensureSessionContext(ctx);
    store.advanceCursors(boxId, details.lastByChannel);
    this.lastNotifiedUnread = 0;
    this.refreshStatusUi();
  }

  /**
   * pi-agy-acp:context-inject:v1 collector: returns passive awareness text + deferred onSent commit callback.
   */
  collectAcpContext(): { content: string; placement: "prepend"; onSent: () => void } | undefined {
    if (!this.currentBoxId) return undefined;
    const store = this.getStore();
    const binding = store.getSessionBinding(this.currentBoxId);
    if (!binding?.enabled || binding.channelIds.length === 0) return undefined;

    const formatted = this.buildPendingAwareness(this.currentBoxId, binding.channelIds);
    if (!formatted) return undefined;

    const boxId = this.currentBoxId;
    const watermarks = formatted.lastByChannel;
    return {
      content: formatted.text,
      placement: "prepend",
      onSent: () => {
        try {
          this.getStore().advanceCursors(boxId, watermarks);
          this.lastNotifiedUnread = 0;
          this.refreshStatusUi();
        } catch {
          // Ignore post-dispatch cursor commit failure.
        }
      },
    };
  }

  async executeTool(name: string, args: Record<string, unknown>, ctx?: ExtensionContext): Promise<unknown> {
    switch (name) {
      case "discord_status":
        return this.toolStatus(ctx);
      case "discord_channels":
        return this.toolChannels(ctx);
      case "discord_inbox":
        return this.toolInbox(ctx);
      case "discord_history":
        return this.toolHistory(args, ctx);
      case "discord_send":
        return this.toolSend(args, ctx);
      default:
        throw new Error(`Unknown pi-discord tool: ${name}`);
    }
  }

  private async toolStatus(ctx?: ExtensionContext): Promise<unknown> {
    const { sessionId, boxId, store } = this.ensureSessionContext(ctx);
    const binding = store.getSessionBinding(boxId);
    const enabled = Boolean(binding?.enabled);
    const boundChannelIds = binding?.channelIds ?? [];
    const unreadCount = enabled ? store.countUnread(boxId, boundChannelIds) : 0;
    const hubAlive = await this.hubClient.isAlive();
    const hubStatus = hubAlive ? await this.hubClient.status().catch(() => undefined) : undefined;

    return {
      enabled,
      sessionId,
      boxId,
      defaultChannelId: binding?.defaultChannelId,
      boundChannels: boundChannelIds.map((id) => {
        const ch = store.getChannel(id);
        return ch ? { channelId: ch.channelId, name: ch.name, type: ch.type } : { channelId: id };
      }),
      unreadCount,
      hub: hubStatus ?? { connected: false },
    };
  }

  private async toolChannels(ctx?: ExtensionContext): Promise<unknown> {
    const { store, binding } = this.requireEnabledBinding(ctx);
    const config = this.getConfig();
    const channels = await this.hubClient.listChannels().catch(() => store.listChannels(config?.allowedChannelIds));
    const boundSet = new Set(binding.channelIds);
    return {
      channels: channels.map((c) => ({
        channelId: c.channelId,
        name: c.name,
        type: c.type,
        parentId: c.parentId,
        bound: boundSet.has(c.channelId) || (c.parentId !== undefined && boundSet.has(c.parentId)),
      })),
    };
  }

  private async toolInbox(ctx?: ExtensionContext): Promise<unknown> {
    const { boxId, store, binding } = this.requireEnabledBinding(ctx);
    const formatted = this.buildPendingAwareness(boxId, binding.channelIds);
    if (!formatted) {
      return {
        warning: UNTRUSTED_AWARENESS_HEADER,
        unreadCount: 0,
        text: "",
      };
    }
    store.advanceCursors(boxId, formatted.lastByChannel);
    this.lastNotifiedUnread = 0;
    this.refreshStatusUi();
    return {
      warning: UNTRUSTED_AWARENESS_HEADER,
      includedCount: formatted.includedCount,
      omittedCount: formatted.omittedCount,
      text: formatted.text,
    };
  }

  private async toolHistory(args: Record<string, unknown>, ctx?: ExtensionContext): Promise<unknown> {
    const { store, binding } = this.requireEnabledBinding(ctx);
    const channelId =
      typeof args.channelId === "string" && args.channelId.trim()
        ? args.channelId.trim()
        : binding.defaultChannelId;
    if (!channelId) {
      throw new Error("channelId is required when no default bound channel is set");
    }
    if (!store.isChannelAuthorizedForBinding(channelId, binding.channelIds)) {
      throw new Error(`Channel ${channelId} is not bound/authorized for this session.`);
    }
    const limit = typeof args.limit === "number" && Number.isInteger(args.limit)
      ? Math.max(1, Math.min(50, args.limit))
      : 20;
    const beforeId = typeof args.beforeMessageId === "string" && args.beforeMessageId.trim()
      ? args.beforeMessageId.trim()
      : undefined;

    if (await this.hubClient.isAlive()) {
      await this.hubClient.syncHistory(channelId, limit, beforeId).catch(() => undefined);
    }
    const messages = store.getHistory(channelId, { limit, beforeId });
    return {
      warning: UNTRUSTED_AWARENESS_HEADER,
      channelId,
      count: messages.length,
      messages,
    };
  }

  private async toolSend(args: Record<string, unknown>, ctx?: ExtensionContext): Promise<unknown> {
    const { store, binding } = this.requireEnabledBinding(ctx);
    const message = typeof args.message === "string" ? args.message : "";
    const baseCwd = ctx?.cwd ?? this.lastCtx?.cwd ?? process.cwd();
    let files: string[] = [];
    if (args.files !== undefined) {
      if (!Array.isArray(args.files)) {
        throw new Error("files must be an array of local file path strings");
      }
      files = args.files.map((item) => {
        if (typeof item !== "string" || !item.trim()) {
          throw new Error("files must contain non-empty file path strings");
        }
        return resolve(baseCwd, item.trim());
      });
    }
    if (!message.trim() && files.length === 0) {
      throw new Error("Provide a non-empty message or at least one file attachment in files");
    }
    if (files.length > 0) {
      validateAttachmentFiles(files);
    }
    const channelId =
      typeof args.channelId === "string" && args.channelId.trim()
        ? args.channelId.trim()
        : binding.defaultChannelId;
    if (!channelId) {
      throw new Error("channelId is required when no default bound channel is set");
    }
    if (!store.isChannelAuthorizedForBinding(channelId, binding.channelIds)) {
      throw new Error(`Refused to send: channel ${channelId} is not bound/authorized for this session.`);
    }

    const replyToMessageId =
      typeof args.replyToMessageId === "string" && args.replyToMessageId.trim()
        ? args.replyToMessageId.trim()
        : undefined;
    const threadName =
      typeof args.threadName === "string" && args.threadName.trim() ? args.threadName.trim() : undefined;

    const result = await this.hubClient.send({
      channelId,
      content: message,
      ...(files.length > 0 ? { files } : {}),
      replyToMessageId,
      threadName,
    });

    if (result.threadId && threadName) {
      const parent = store.getChannel(channelId);
      store.upsertChannel({
        channelId: result.threadId,
        guildId: parent?.guildId ?? "",
        name: threadName,
        type: "thread",
        parentId: channelId,
        updatedAt: Date.now(),
      });
    }

    return {
      channelId: result.threadId ?? channelId,
      ...result,
    };
  }

  private buildPendingAwareness(boxId: string, boundChannelIds: string[]) {
    const store = this.getStore();
    const unread = store.peekUnread(boxId, boundChannelIds);
    if (unread.length === 0) return undefined;

    const config = this.getConfig();
    const channelMap = new Map<string, StoredChannel>();
    for (const ch of store.listChannels()) {
      channelMap.set(ch.channelId, ch);
    }
    return formatAwarenessBlock(unread, channelMap, {
      maxMessages: config?.maxInjectMessages ?? DEFAULT_MAX_INJECT_MESSAGES,
      maxBytes: config?.maxInjectBytes ?? DEFAULT_MAX_INJECT_BYTES,
    });
  }

  private startPolling(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      try {
        if (!this.currentBoxId) return;
        const store = this.getStore();
        const binding = store.getSessionBinding(this.currentBoxId);
        if (!binding?.enabled || binding.channelIds.length === 0) return;
        const count = store.countUnread(this.currentBoxId, binding.channelIds);
        if (count > this.lastNotifiedUnread && this.lastCtx?.hasUI) {
          this.lastCtx.ui.notify(`Discord: ${count} unread group message(s) ready`, "info");
        }
        this.lastNotifiedUnread = count;
        this.refreshStatusUi();
      } catch {
        // Ignore transient poll errors.
      }
    }, 5000);
    this.pollTimer.unref();
  }

  refreshStatusUi(): void {
    const ctx = this.lastCtx;
    if (!ctx?.ui.setStatus) return;
    const binding = this.getBinding();
    if (!binding?.enabled) {
      ctx.ui.setStatus("pi-discord", undefined);
      return;
    }
    const store = this.getStore();
    const unread = store.countUnread(binding.boxId, binding.channelIds);
    const channelNames = binding.channelIds.map((id) => store.getChannel(id)?.name ?? id);
    ctx.ui.setStatus(
      "pi-discord",
      formatDiscordStatusBadge({
        channelNames,
        unreadCount: unread,
      }),
    );
  }
}

function findPreviousHandoffSessionId(ctx: ExtensionContext, currentId: string): string | undefined {
  for (const item of ctx.sessionManager.getBranch()) {
    if (item.type !== "custom_message") continue;
    if (
      item.customType !== "pi-agent-swarm:solo-handoff" &&
      item.customType !== "pi-agent-swarm:leader-handoff"
    ) {
      continue;
    }
    const details = item.details as { previousSessionId?: string; successorSessionId?: string } | undefined;
    if (details?.successorSessionId === currentId && typeof details.previousSessionId === "string") {
      return details.previousSessionId;
    }
  }
  return undefined;
}
