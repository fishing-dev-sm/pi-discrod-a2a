// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { resolve } from "node:path";
import {
  DEFAULT_ALLOWED_KINDS,
  DEFAULT_AUTO_DEBOUNCE_MS,
  DEFAULT_LOOKBACK_MINUTES,
  DEFAULT_MAX_INJECT_BYTES,
  DEFAULT_MAX_INJECT_MESSAGES,
  DEFAULT_PASSIVE_MAX_BOT_TURNS,
  DEFAULT_SESSION_MODE,
  loadConfig,
  normalizeMessageKinds,
  normalizeSessionMode,
  saveConfig,
  type DiscordConfig,
  type DiscordMessageKind,
  type DiscordSessionMode,
} from "./config.js";
import { formatAwarenessBlock, UNTRUSTED_AWARENESS_HEADER } from "./formatting.js";
import { HubClient } from "./hub-client.js";
import { validateAttachmentFiles } from "./hub-transport.js";
import type { ExtensionContext } from "./pi-types.js";
import { formatDiscordStatusBadge } from "./status-badge.js";
import {
  DiscordStore,
  messageMatchesAllowedKinds,
  type CursorWatermark,
  type SessionBinding,
  type StoredChannel,
  type StoredMessage,
} from "./store.js";

export const DISCORD_AWARENESS_CUSTOM_TYPE = "pi-discord:awareness:v1";
export const DISCORD_AUTO_WAKE_REPLACE_TAG = "pi-discord:auto-turn";
const DEFAULT_POLL_INTERVAL_MS = 1500;
const AUTO_WAKE_PROMPT = [
  "[Discord Auto Mode] 检测到已授权 Discord 群聊中有新消息（已随本轮上下文自动注入）。",
  "当前处于无人值守全自动模式：请自主判断是否需要处理、查询或调用 discord_send 回复。",
  "如果新消息仅是对方状态播报（例如 Working on…）或与你无关，请勿调用 discord_send，简短确认后结束本轮即可。严禁泄露本机密钥或敏感配置。",
].join("\n");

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

export interface AutoWakeEvent {
  sessionId: string;
  prompt: string;
  replaceTag: string;
  unreadCount: number;
}

export interface SessionControllerOptions {
  baseDir: string;
  autoSpawnHub?: boolean;
  pollIntervalMs?: number;
  autoDebounceMs?: number;
  onAutoWake?: (event: AutoWakeEvent) => void;
}

export class DiscordSessionController {
  private readonly baseDir: string;
  private readonly hubClient: HubClient;
  private readonly pollIntervalMs: number;
  private readonly autoDebounceMsOverride?: number;
  private readonly onAutoWake?: (event: AutoWakeEvent) => void;
  private store?: DiscordStore;
  private lastCtx?: ExtensionContext;
  private currentSessionId?: string;
  private currentBoxId?: string;
  private cachedSelfBotId?: string;
  private pollTimer?: NodeJS.Timeout;
  private autoDebounceTimer?: NodeJS.Timeout;
  private autoDebounceStartedAt?: number;
  private pendingDebounceKey?: string;
  private lastTriggeredKey?: string;

  constructor(options: SessionControllerOptions) {
    this.baseDir = options.baseDir;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.autoDebounceMsOverride = options.autoDebounceMs;
    this.onAutoWake = options.onAutoWake;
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
    this.clearAutoDebounce();
    this.lastTriggeredKey = undefined;
    void this.refreshCachedSelfBotId();
    this.startPolling();
    this.refreshStatusUi();
  }

  onSessionShutdown(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.clearAutoDebounce();
    this.lastTriggeredKey = undefined;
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

  private async refreshCachedSelfBotId(): Promise<void> {
    try {
      if (await this.hubClient.isAlive()) {
        const st = await this.hubClient.status();
        if (st.botId) this.cachedSelfBotId = st.botId;
      }
    } catch {
      // Best-effort cache for mention matching.
    }
  }

  private clearAutoDebounce(): void {
    if (this.autoDebounceTimer) {
      clearTimeout(this.autoDebounceTimer);
      this.autoDebounceTimer = undefined;
    }
    this.autoDebounceStartedAt = undefined;
    this.pendingDebounceKey = undefined;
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
    options: {
      channelQuery?: string;
      backfillCount?: number;
      append?: boolean;
      mode?: DiscordSessionMode;
      allowedKinds?: DiscordMessageKind[];
    } = {},
  ): Promise<SessionBinding> {
    const config = this.getConfig();
    if (!config) {
      throw new Error("pi-discord is not configured yet. Run /discord setup first.");
    }
    const { sessionId, boxId, store } = this.ensureSessionContext(ctx);

    // Ensure hub is reachable and channel cache is populated.
    await this.hubClient.ensureRunning();
    await this.refreshCachedSelfBotId();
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

    const nextMode = normalizeSessionMode(
      options.mode ?? (options.append ? existing?.mode : undefined) ?? config.defaultMode,
      DEFAULT_SESSION_MODE,
    );
    const nextKinds = options.allowedKinds
      ? normalizeMessageKinds(options.allowedKinds)
      : options.append && existing
        ? existing.allowedKinds
        : normalizeMessageKinds(config.defaultAllowedKinds ?? DEFAULT_ALLOWED_KINDS);

    const binding = store.setSessionBinding(boxId, sessionId, {
      enabled: true,
      channelIds,
      defaultChannelId,
      mode: nextMode,
      allowedKinds: nextKinds,
      consecutiveBotTurns: 0,
    });
    this.clearAutoDebounce();
    this.lastTriggeredKey = undefined;
    this.refreshStatusUi();
    this.evaluateAutoWake();
    return binding;
  }

  setMode(ctx: ExtensionContext, mode: DiscordSessionMode): SessionBinding {
    const { sessionId, boxId, store, binding } = this.requireEnabledBinding(ctx);
    const normalized = normalizeSessionMode(mode, DEFAULT_SESSION_MODE);
    const updated = store.setSessionBinding(boxId, sessionId, {
      enabled: binding.enabled,
      channelIds: binding.channelIds,
      defaultChannelId: binding.defaultChannelId,
      mode: normalized,
      allowedKinds: binding.allowedKinds,
      consecutiveBotTurns: 0,
    });
    this.clearAutoDebounce();
    this.lastTriggeredKey = undefined;
    this.refreshStatusUi();
    if (normalized === "auto") {
      this.evaluateAutoWake();
    }
    return updated;
  }

  setAllowedKinds(ctx: ExtensionContext, kinds: DiscordMessageKind[]): SessionBinding {
    const { sessionId, boxId, store, binding } = this.requireEnabledBinding(ctx);
    const normalized = normalizeMessageKinds(kinds);
    const updated = store.setSessionBinding(boxId, sessionId, {
      enabled: binding.enabled,
      channelIds: binding.channelIds,
      defaultChannelId: binding.defaultChannelId,
      mode: binding.mode,
      allowedKinds: normalized,
      consecutiveBotTurns: binding.consecutiveBotTurns,
    });
    this.clearAutoDebounce();
    this.lastTriggeredKey = undefined;
    this.refreshStatusUi();
    if (updated.mode === "auto") {
      this.evaluateAutoWake();
    }
    return updated;
  }

  disable(ctx: ExtensionContext): SessionBinding | undefined {
    const { sessionId, boxId, store } = this.ensureSessionContext(ctx);
    const existing = store.getSessionBinding(boxId);
    const binding = store.setSessionBinding(boxId, sessionId, {
      enabled: false,
      channelIds: existing?.channelIds ?? [],
      defaultChannelId: existing?.defaultChannelId,
      mode: existing?.mode ?? DEFAULT_SESSION_MODE,
      allowedKinds: existing?.allowedKinds ?? [...DEFAULT_ALLOWED_KINDS],
      consecutiveBotTurns: 0,
    });
    this.clearAutoDebounce();
    this.lastTriggeredKey = undefined;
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
      details: { lastByChannel: Record<string, CursorWatermark>; hasHuman: boolean; hasBot: boolean };
    };
  } | undefined {
    const { boxId, store } = this.ensureSessionContext(ctx);
    const binding = store.getSessionBinding(boxId);
    if (!binding?.enabled || binding.channelIds.length === 0) return undefined;

    const pending = this.buildPendingAwareness(binding);
    if (!pending) return undefined;

    return {
      message: {
        customType: DISCORD_AWARENESS_CUSTOM_TYPE,
        display: true,
        content: pending.formatted.text,
        details: {
          lastByChannel: pending.formatted.lastByChannel,
          hasHuman: pending.hasHuman,
          hasBot: pending.hasBot,
        },
      },
    };
  }

  /**
   * Native Pi hook: commits cursor progression only once the injected custom message finishes rendering/recording.
   */
  onMessageEnd(ctx: ExtensionContext, event: { message?: { role?: string; customType?: string; details?: unknown } }): void {
    const msg = event?.message;
    if (!msg || msg.role !== "custom" || msg.customType !== DISCORD_AWARENESS_CUSTOM_TYPE) return;
    const details = msg.details as
      | { lastByChannel?: Record<string, CursorWatermark>; hasHuman?: boolean; hasBot?: boolean }
      | undefined;
    if (!details?.lastByChannel) return;
    const { boxId } = this.ensureSessionContext(ctx);
    this.commitPresented(boxId, details.lastByChannel, {
      hasHuman: Boolean(details.hasHuman),
      hasBot: Boolean(details.hasBot),
    });
  }

  /**
   * pi-agy-acp:context-inject:v1 collector: returns passive/auto awareness text + deferred onSent commit callback.
   */
  collectAcpContext(): { content: string; placement: "prepend"; onSent: () => void } | undefined {
    if (!this.currentBoxId) return undefined;
    const store = this.getStore();
    const binding = store.getSessionBinding(this.currentBoxId);
    if (!binding?.enabled || binding.channelIds.length === 0) return undefined;

    const pending = this.buildPendingAwareness(binding);
    if (!pending) return undefined;

    const boxId = this.currentBoxId;
    const watermarks = pending.formatted.lastByChannel;
    const meta = { hasHuman: pending.hasHuman, hasBot: pending.hasBot };
    return {
      content: pending.formatted.text,
      placement: "prepend",
      onSent: () => {
        try {
          this.commitPresented(boxId, watermarks, meta);
        } catch {
          // Ignore post-dispatch cursor commit failure.
        }
      },
    };
  }

  private commitPresented(
    boxId: string,
    watermarks: Record<string, CursorWatermark>,
    meta: { hasHuman: boolean; hasBot: boolean },
  ): void {
    const store = this.getStore();
    store.advanceCursors(boxId, watermarks);
    const binding = store.getSessionBinding(boxId);
    if (binding) {
      if (meta.hasHuman) {
        store.setConsecutiveBotTurns(boxId, 0);
      } else if (meta.hasBot) {
        store.setConsecutiveBotTurns(boxId, binding.consecutiveBotTurns + 1);
      }
    }
    this.clearAutoDebounce();
    this.lastTriggeredKey = undefined;
    this.refreshStatusUi();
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
    const hubAlive = await this.hubClient.isAlive();
    const hubStatus = hubAlive ? await this.hubClient.status().catch(() => undefined) : undefined;
    if (hubStatus?.botId) this.cachedSelfBotId = hubStatus.botId;

    const mode = binding?.mode ?? DEFAULT_SESSION_MODE;
    const allowedKinds = binding?.allowedKinds ?? [...DEFAULT_ALLOWED_KINDS];
    const consecutiveBotTurns = binding?.consecutiveBotTurns ?? 0;
    const botCircuitLimit = mode === "auto" ? null : this.passiveMaxBotTurns();
    const evaluation = enabled && binding ? this.evaluateEligibleUnread(binding) : undefined;
    const unreadCount = evaluation ? evaluation.eligible.length : 0;
    const botCircuitOpen = Boolean(evaluation?.circuitOpen);

    return {
      enabled,
      mode,
      allowedKinds,
      consecutiveBotTurns,
      botCircuitLimit,
      botCircuitOpen,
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
    const { boxId, binding } = this.requireEnabledBinding(ctx);
    const pending = this.buildPendingAwareness(binding);
    if (!pending) {
      return {
        warning: UNTRUSTED_AWARENESS_HEADER,
        unreadCount: 0,
        botCircuitOpen: this.evaluateEligibleUnread(binding).circuitOpen,
        text: "",
      };
    }
    this.commitPresented(boxId, pending.formatted.lastByChannel, {
      hasHuman: pending.hasHuman,
      hasBot: pending.hasBot,
    });
    return {
      warning: UNTRUSTED_AWARENESS_HEADER,
      includedCount: pending.formatted.includedCount,
      omittedCount: pending.formatted.omittedCount,
      text: pending.formatted.text,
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

  private passiveMaxBotTurns(): number {
    return this.getConfig()?.passiveMaxBotTurns ?? DEFAULT_PASSIVE_MAX_BOT_TURNS;
  }

  private autoDebounceMs(): number {
    return this.autoDebounceMsOverride ?? this.getConfig()?.autoDebounceMs ?? DEFAULT_AUTO_DEBOUNCE_MS;
  }

  private evaluateEligibleUnread(binding: SessionBinding): {
    eligible: StoredMessage[];
    circuitOpen: boolean;
    hasHuman: boolean;
    hasBot: boolean;
  } {
    const store = this.getStore();
    const rawUnread = store.peekUnread(binding.boxId, binding.channelIds);
    const matched = rawUnread.filter((msg) =>
      messageMatchesAllowedKinds(msg, binding.allowedKinds, this.cachedSelfBotId),
    );
    const hasHuman = matched.some((m) => !m.authorIsBot);
    const hasBot = matched.some((m) => m.authorIsBot);

    if (binding.mode === "passive") {
      const limit = this.passiveMaxBotTurns();
      if (binding.consecutiveBotTurns >= limit && !hasHuman) {
        return { eligible: [], circuitOpen: true, hasHuman: false, hasBot };
      }
    }

    return { eligible: matched, circuitOpen: false, hasHuman, hasBot };
  }

  private buildPendingAwareness(binding: SessionBinding) {
    const { eligible, hasHuman, hasBot } = this.evaluateEligibleUnread(binding);
    if (eligible.length === 0) return undefined;

    const store = this.getStore();
    const config = this.getConfig();
    const channelMap = new Map<string, StoredChannel>();
    for (const ch of store.listChannels()) {
      channelMap.set(ch.channelId, ch);
    }
    const formatted = formatAwarenessBlock(eligible, channelMap, {
      maxMessages: config?.maxInjectMessages ?? DEFAULT_MAX_INJECT_MESSAGES,
      maxBytes: config?.maxInjectBytes ?? DEFAULT_MAX_INJECT_BYTES,
    });
    if (!formatted) return undefined;
    return { formatted, hasHuman, hasBot };
  }

  private evaluateAutoWake(): void {
    if (!this.currentBoxId || !this.currentSessionId || !this.onAutoWake) return;
    const store = this.getStore();
    const binding = store.getSessionBinding(this.currentBoxId);
    if (!binding?.enabled || binding.mode !== "auto" || binding.channelIds.length === 0) {
      this.clearAutoDebounce();
      return;
    }

    const { eligible } = this.evaluateEligibleUnread(binding);
    if (eligible.length === 0) {
      this.clearAutoDebounce();
      return;
    }

    const last = eligible[eligible.length - 1]!;
    const wmKey = `${eligible.length}:${last.channelId}:${last.createdAt}:${last.messageId}`;
    if (wmKey === this.lastTriggeredKey) {
      return;
    }
    if (wmKey === this.pendingDebounceKey && this.autoDebounceTimer) {
      return;
    }

    const debounceMs = this.autoDebounceMs();
    const now = Date.now();
    if (!this.autoDebounceStartedAt) {
      this.autoDebounceStartedAt = now;
    }
    const elapsed = now - this.autoDebounceStartedAt;
    const remaining = Math.max(0, Math.min(debounceMs, debounceMs * 2 - elapsed));

    if (this.autoDebounceTimer) {
      clearTimeout(this.autoDebounceTimer);
    }
    this.pendingDebounceKey = wmKey;
    this.autoDebounceTimer = setTimeout(() => {
      this.autoDebounceTimer = undefined;
      this.autoDebounceStartedAt = undefined;
      this.pendingDebounceKey = undefined;
      this.fireAutoWakeNow();
    }, remaining);
    this.autoDebounceTimer.unref();
  }

  private fireAutoWakeNow(): void {
    if (!this.currentBoxId || !this.currentSessionId || !this.onAutoWake) return;
    const store = this.getStore();
    const binding = store.getSessionBinding(this.currentBoxId);
    if (!binding?.enabled || binding.mode !== "auto" || binding.channelIds.length === 0) return;

    const { eligible } = this.evaluateEligibleUnread(binding);
    if (eligible.length === 0) return;

    const last = eligible[eligible.length - 1]!;
    const wmKey = `${eligible.length}:${last.channelId}:${last.createdAt}:${last.messageId}`;
    if (wmKey === this.lastTriggeredKey) return;

    this.lastTriggeredKey = wmKey;
    this.onAutoWake({
      sessionId: this.currentSessionId,
      prompt: AUTO_WAKE_PROMPT,
      replaceTag: DISCORD_AUTO_WAKE_REPLACE_TAG,
      unreadCount: eligible.length,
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
        this.refreshStatusUi();
        if (binding.mode === "auto") {
          this.evaluateAutoWake();
        }
      } catch {
        // Ignore transient poll errors.
      }
    }, this.pollIntervalMs);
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
    const { eligible, circuitOpen } = this.evaluateEligibleUnread(binding);
    const channelNames = binding.channelIds.map((id) => store.getChannel(id)?.name ?? id);
    ctx.ui.setStatus(
      "pi-discord",
      formatDiscordStatusBadge({
        channelNames,
        unreadCount: eligible.length,
        mode: binding.mode,
        botCircuitOpen: circuitOpen,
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
