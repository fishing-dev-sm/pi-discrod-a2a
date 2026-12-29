// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { readFileSync, existsSync } from "node:fs";
import {
  loadConfig,
  resolveBaseDir,
  VALID_MESSAGE_KINDS,
  type DiscordConfig,
  type DiscordMessageKind,
  type DiscordSessionMode,
} from "./config.js";
import { hubLogPath } from "./hub-protocol.js";
import { DiscordMcpBridge } from "./mcp-bridge.js";
import type { ExtensionAPI, ExtensionContext } from "./pi-types.js";
import { isWorkerSession } from "./role-guard.js";
import { DISCORD_TOOL_DEFINITIONS, DiscordSessionController } from "./session-bridge.js";

export const ACP_CONTEXT_INJECT_EVENT = "pi-agy-acp:context-inject:v1";
export const EXTERNAL_RUNTIME_EVENT = "pi-agent-swarm:external-runtime:v1";
export const DISCORD_AUTO_WAKE_CUSTOM_TYPE = "pi-discord:auto-wake:v1";

const USAGE =
  "Usage: /discord setup [botToken] [defaultChannelId] [guildId] | /discord on [channel] [--backfill N] [--auto|--passive|--mode <passive|auto>] [--kinds <all|mention,human,bot,attachment>] | /discord add <channel> [--backfill N] | /discord mode <passive|auto> | /discord auto | /discord passive | /discord kinds <all|mention,human,bot,attachment> | /discord off | /discord status | /discord channels | /discord hub <start|stop|restart|logs>";

export interface PiDiscordExtensionOptions {
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
  autoSpawnHub?: boolean;
  pollIntervalMs?: number;
  autoDebounceMs?: number;
}

export function createPiDiscordExtension(options: PiDiscordExtensionOptions = {}): (pi: ExtensionAPI) => void {
  return function piDiscordExtension(pi: ExtensionAPI): void {
    const env = options.env ?? process.env;
    // Hard boundary: workers never get Discord A2A access.
    if (isWorkerSession(env)) {
      return;
    }

    const baseDir = resolveBaseDir(options.baseDir, env);
    let agyDirectActive = false;

    const controller = new DiscordSessionController({
      baseDir,
      autoSpawnHub: options.autoSpawnHub ?? true,
      pollIntervalMs: options.pollIntervalMs,
      autoDebounceMs: options.autoDebounceMs,
      onAutoWake: ({ sessionId, prompt, replaceTag }) => {
        if (agyDirectActive && pi.events) {
          pi.events.emit(EXTERNAL_RUNTIME_EVENT, {
            type: "direct_deliver",
            runtimeId: "agy",
            sessionId,
            prompt,
            replaceTag,
          });
          return;
        }
        if (typeof pi.sendMessage === "function") {
          pi.sendMessage(
            {
              customType: DISCORD_AUTO_WAKE_CUSTOM_TYPE,
              content: prompt,
              display: true,
            },
            { deliverAs: "followUp", triggerTurn: true },
          );
        }
      },
    });
    const mcpBridge = new DiscordMcpBridge(pi, controller, baseDir);
    // Synchronously register MCP server at extension load so pi-agy-acp snapshots it before first /agy on.
    void mcpBridge.registerAndStart().catch(() => undefined);

    // Track whether pi-agy-acp direct runtime is active for this session so auto-mode routes wakeups accurately.
    if (pi.events) {
      pi.events.on(EXTERNAL_RUNTIME_EVENT, (raw: unknown) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const msg = raw as Record<string, unknown>;
        if (msg.type === "direct_state" && msg.runtimeId === "agy") {
          const targetSid = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
          const activeSid = controller.getContext()?.sessionManager.getSessionId();
          if (targetSid && activeSid && targetSid !== activeSid) return;
          agyDirectActive = msg.active === true;
        }
      });
      pi.events.emit(EXTERNAL_RUNTIME_EVENT, { type: "discover" });
    }

    // Register persistent native Pi tools (mirrors MCP tools identically).
    for (const toolDef of DISCORD_TOOL_DEFINITIONS) {
      pi.registerTool({
        name: toolDef.name,
        label: toolDef.name,
        description: toolDef.description,
        parameters: toolDef.inputSchema,
        execute: async (_id, args, signal, _update, ctx) => {
          signal?.throwIfAborted();
          const value = await controller.executeTool(toolDef.name, args ?? {}, ctx);
          return {
            content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
            details: value,
          };
        },
      });
    }

    // Register pi-agy-acp passive context-injection provider (supports out-of-order extension load).
    const registerAcpProvider = () => {
      pi.events?.emit(ACP_CONTEXT_INJECT_EVENT, {
        type: "register",
        id: "pi-discord",
        collect: () => controller.collectAcpContext(),
      });
    };
    if (pi.events) {
      pi.events.on(ACP_CONTEXT_INJECT_EVENT, (raw: unknown) => {
        if (raw && typeof raw === "object" && (raw as { type?: unknown }).type === "query") {
          registerAcpProvider();
        }
      });
      registerAcpProvider();
    }

    // Lifecycle hooks.
    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
      controller.onSessionStart(ctx);
      pi.events?.emit(EXTERNAL_RUNTIME_EVENT, { type: "discover" });
      await mcpBridge.start().catch((err) => {
        if (ctx.hasUI) {
          ctx.ui.notify(`pi-discord MCP startup failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
        }
      });
    });

    pi.on("before_agent_start", (_event, ctx: ExtensionContext) => {
      return controller.beforeAgentStart(ctx);
    });

    pi.on("message_end", (event, ctx: ExtensionContext) => {
      controller.onMessageEnd(ctx, event);
    });

    pi.on("session_shutdown", async () => {
      pi.events?.emit(ACP_CONTEXT_INJECT_EVENT, { type: "unregister", id: "pi-discord" });
      await mcpBridge.stop().catch(() => undefined);
      controller.onSessionShutdown();
    });

    // Slash command surface.
    pi.registerCommand("discord", {
      description: "Authorize and manage Discord A2A group awareness for this SOLO/LEADER session",
      getArgumentCompletions(prefix) {
        const subcommands = ["on", "off", "mode", "auto", "passive", "kinds", "add", "status", "channels", "setup", "hub"];
        const trimmed = prefix.trimStart();
        if (!trimmed.includes(" ")) {
          const matches = subcommands
            .filter((s) => s.startsWith(trimmed))
            .map((s) => ({ value: s, label: s }));
          return matches.length > 0 ? matches : null;
        }
        if (trimmed.startsWith("mode ")) {
          const arg = trimmed.slice(5).trimStart();
          const modes = ["passive", "auto"]
            .filter((s) => s.startsWith(arg))
            .map((s) => ({ value: `mode ${s}`, label: s }));
          return modes.length > 0 ? modes : null;
        }
        if (trimmed.startsWith("kinds ") || trimmed.startsWith("filter ")) {
          const cmd = trimmed.startsWith("kinds ") ? "kinds" : "filter";
          const arg = trimmed.slice(cmd.length + 1).trimStart();
          const kinds = [...VALID_MESSAGE_KINDS]
            .filter((s) => s.startsWith(arg))
            .map((s) => ({ value: `${cmd} ${s}`, label: s }));
          return kinds.length > 0 ? kinds : null;
        }
        if (trimmed.startsWith("hub ")) {
          const arg = trimmed.slice(4).trimStart();
          const subs = ["start", "stop", "restart", "logs"]
            .filter((s) => s.startsWith(arg))
            .map((s) => ({ value: s, label: s }));
          return subs.length > 0 ? subs : null;
        }
        return null;
      },
      handler: async (rawArgs, ctx) => {
        const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/u) : [];
        const sub = (tokens[0] ?? "status").toLowerCase();
        const rest = tokens.slice(1);

        switch (sub) {
          case "setup": {
            await handleSetupCommand(controller, baseDir, rest, ctx);
            return;
          }
          case "on": {
            const { channelQuery, backfillCount, mode, allowedKinds } = parseEnableOptions(rest);
            const binding = await controller.enable(ctx, {
              channelQuery,
              backfillCount,
              mode,
              allowedKinds,
              append: false,
            });
            ctx.ui.notify(
              `Discord A2A ON [${binding.mode}] (kinds: ${binding.allowedKinds.join(",")}). Bound: ${binding.channelIds.join(", ")}.`,
              "info",
            );
            return;
          }
          case "add": {
            const { channelQuery, backfillCount } = parseEnableOptions(rest);
            if (!channelQuery) throw new Error("Usage: /discord add <channelIdOrName> [--backfill N]");
            const binding = await controller.enable(ctx, { channelQuery, backfillCount, append: true });
            ctx.ui.notify(`Added Discord channel. Bound: ${binding.channelIds.join(", ")}`, "info");
            return;
          }
          case "mode": {
            const rawMode = (rest[0] ?? "").toLowerCase();
            if (rawMode !== "passive" && rawMode !== "auto") {
              throw new Error("Usage: /discord mode <passive|auto>");
            }
            const binding = controller.setMode(ctx, rawMode);
            ctx.ui.notify(
              `Discord mode switched to ${binding.mode} (kinds: ${binding.allowedKinds.join(",")}, bot limit: ${binding.mode === "auto" ? "unlimited" : "10"}).`,
              "info",
            );
            return;
          }
          case "auto": {
            const binding = controller.setMode(ctx, "auto");
            ctx.ui.notify(
              `Discord mode switched to auto (unattended, kinds: ${binding.allowedKinds.join(",")}, bot limit: unlimited).`,
              "info",
            );
            return;
          }
          case "passive": {
            const binding = controller.setMode(ctx, "passive");
            ctx.ui.notify(
              `Discord mode switched to passive (human-in-loop, kinds: ${binding.allowedKinds.join(",")}, bot limit: 10).`,
              "info",
            );
            return;
          }
          case "kinds":
          case "filter": {
            const raw = rest.join(",");
            const parsed = parseKindsToken(raw);
            if (!parsed || parsed.length === 0) {
              throw new Error(`Usage: /discord kinds <${VALID_MESSAGE_KINDS.join("|")}> (comma-separated)`);
            }
            const binding = controller.setAllowedKinds(ctx, parsed);
            ctx.ui.notify(`Discord allowed message kinds: ${binding.allowedKinds.join(",")}`, "info");
            return;
          }
          case "off": {
            controller.disable(ctx);
            ctx.ui.notify("Discord A2A OFF for this session.", "info");
            return;
          }
          case "status": {
            const status = await controller.executeTool("discord_status", {}, ctx);
            ctx.ui.notify(`pi-discord status: ${JSON.stringify(status)}`, "info");
            return;
          }
          case "channels": {
            const hub = controller.getHubClient();
            await hub.ensureRunning();
            const list = await hub.listChannels();
            const summary =
              list.length === 0
                ? "No cached channels found."
                : list.map((c) => `#${c.name} (${c.type}, ${c.channelId})`).join(" | ");
            ctx.ui.notify(`Discord channels: ${summary}`, "info");
            return;
          }
          case "hub": {
            const action = (rest[0] ?? "status").toLowerCase();
            const hub = controller.getHubClient();
            if (action === "start") {
              await hub.ensureRunning();
              const st = await hub.status();
              ctx.ui.notify(`pi-discord hub running (pid=${st.pid}, bot=${st.botTag ?? "connecting"})`, "info");
              return;
            }
            if (action === "stop") {
              await hub.shutdown();
              ctx.ui.notify("pi-discord hub stopped.", "info");
              return;
            }
            if (action === "restart") {
              await hub.shutdown();
              await hub.ensureRunning();
              const st = await hub.status();
              ctx.ui.notify(`pi-discord hub restarted (pid=${st.pid}, bot=${st.botTag ?? "connecting"})`, "info");
              return;
            }
            if (action === "logs") {
              const file = hubLogPath(baseDir);
              if (!existsSync(file)) {
                ctx.ui.notify(`No hub log yet at ${file}`, "info");
                return;
              }
              const tail = readFileSync(file, "utf8").split("\n").slice(-20).join("\n");
              ctx.ui.notify(`Hub logs (${file}):\n${tail}`, "info");
              return;
            }
            throw new Error("Usage: /discord hub <start|stop|restart|logs>");
          }
          default:
            throw new Error(USAGE);
        }
      },
    });
  };
}

function parseKindsToken(raw: string): DiscordMessageKind[] | undefined {
  const valid = new Set<string>(VALID_MESSAGE_KINDS);
  const parts = raw
    .split(/[\s,]+/u)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const out: DiscordMessageKind[] = [];
  for (const part of parts) {
    if (!valid.has(part)) {
      throw new Error(`Invalid Discord message kind '${part}'. Valid values: ${VALID_MESSAGE_KINDS.join(", ")}`);
    }
    out.push(part as DiscordMessageKind);
  }
  return out;
}

function parseEnableOptions(tokens: string[]): {
  channelQuery?: string;
  backfillCount?: number;
  mode?: DiscordSessionMode;
  allowedKinds?: DiscordMessageKind[];
} {
  let channelQuery: string | undefined;
  let backfillCount: number | undefined;
  let mode: DiscordSessionMode | undefined;
  let allowedKinds: DiscordMessageKind[] | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t === "--backfill" && i + 1 < tokens.length) {
      const n = Number.parseInt(tokens[i + 1]!, 10);
      if (Number.isInteger(n) && n >= 0) backfillCount = n;
      i += 1;
      continue;
    }
    if (t.startsWith("--backfill=")) {
      const n = Number.parseInt(t.slice("--backfill=".length), 10);
      if (Number.isInteger(n) && n >= 0) backfillCount = n;
      continue;
    }
    if (t === "--auto") {
      mode = "auto";
      continue;
    }
    if (t === "--passive") {
      mode = "passive";
      continue;
    }
    if (t === "--mode" && i + 1 < tokens.length) {
      const m = tokens[i + 1]!.toLowerCase();
      if (m !== "passive" && m !== "auto") throw new Error("Invalid --mode value (use passive or auto)");
      mode = m;
      i += 1;
      continue;
    }
    if (t.startsWith("--mode=")) {
      const m = t.slice("--mode=".length).toLowerCase();
      if (m !== "passive" && m !== "auto") throw new Error("Invalid --mode value (use passive or auto)");
      mode = m;
      continue;
    }
    if (t === "--kinds" && i + 1 < tokens.length) {
      allowedKinds = parseKindsToken(tokens[i + 1]!);
      i += 1;
      continue;
    }
    if (t.startsWith("--kinds=")) {
      allowedKinds = parseKindsToken(t.slice("--kinds=".length));
      continue;
    }
    if (!channelQuery && !t.startsWith("--")) {
      channelQuery = t;
    }
  }
  return { channelQuery, backfillCount, mode, allowedKinds };
}

async function handleSetupCommand(
  controller: DiscordSessionController,
  baseDir: string,
  args: string[],
  ctx: ExtensionContext,
): Promise<void> {
  const existing = loadConfig(baseDir);
  let botToken = args[0]?.trim() || "";
  let defaultChannelId = args[1]?.trim() || existing?.defaultChannelId;
  let guildId = args[2]?.trim() || existing?.guildIds?.[0];
  let proxyUrl = existing?.proxyUrl;

  if (!botToken && ctx.hasUI && ctx.ui.input) {
    botToken = (await ctx.ui.input("Discord Bot Token:", existing?.botToken ? "(keep existing)" : "paste bot token"))?.trim() || "";
    if (!botToken && existing?.botToken) botToken = existing.botToken;
    const chInput = (await ctx.ui.input("Default Channel ID (optional):", defaultChannelId ?? ""))?.trim();
    if (chInput !== undefined && chInput !== "") defaultChannelId = chInput;
    const guildInput = (await ctx.ui.input("Guild/Server ID (optional):", guildId ?? ""))?.trim();
    if (guildInput !== undefined && guildInput !== "") guildId = guildInput;
    const proxyInput = (await ctx.ui.input("Proxy URL (optional, e.g. http://127.0.0.1:7890):", proxyUrl ?? ""))?.trim();
    if (proxyInput !== undefined) proxyUrl = proxyInput || undefined;
  }

  if (!botToken) {
    throw new Error("Bot token is required. Run: /discord setup <botToken> [defaultChannelId] [guildId]");
  }

  const nextConfig: DiscordConfig = {
    botToken,
    ...(guildId ? { guildIds: [guildId] } : {}),
    ...(defaultChannelId ? { defaultChannelId } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(existing?.allowedChannelIds ? { allowedChannelIds: existing.allowedChannelIds } : {}),
    ...(existing?.retentionDays ? { retentionDays: existing.retentionDays } : {}),
    ...(existing?.maxInjectMessages ? { maxInjectMessages: existing.maxInjectMessages } : {}),
    ...(existing?.maxInjectBytes ? { maxInjectBytes: existing.maxInjectBytes } : {}),
    ...(existing?.defaultLookbackMinutes !== undefined
      ? { defaultLookbackMinutes: existing.defaultLookbackMinutes }
      : {}),
  };

  controller.saveSetup(nextConfig);
  ctx.ui.notify(
    `Saved pi-discord config (mode 0600) in ${baseDir}/config.json. Run /discord on to authorize this session.`,
    "info",
  );
}

export default createPiDiscordExtension();
