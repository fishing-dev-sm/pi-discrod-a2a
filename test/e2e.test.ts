// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawn } from "node:child_process";

import { saveConfig } from "../src/config.js";
import { splitDiscordMessage } from "../src/formatting.js";
import { resolveHubEntryScript } from "../src/hub-client.js";
import { DiscordHubServer } from "../src/hub-daemon.js";
import type { DiscordChannelInfo, DiscordIncomingMessage, DiscordTransport, SendMessageParams, SendMessageResult } from "../src/hub-transport.js";
import { createPiDiscordExtension, ACP_CONTEXT_INJECT_EVENT, EXTERNAL_RUNTIME_EVENT } from "../src/index.js";
import type { ExtensionAPI, ExtensionContext, RegisteredMcpServer, RegisteredTool } from "../src/pi-types.js";
import { formatDiscordStatusBadge } from "../src/status-badge.js";

class MockDiscordTransport implements DiscordTransport {
  private readonly selfBotId = "bot-self-100";
  private readonly selfBotTag = "LocalAgent#0001";
  private onMessageCb?: (msg: DiscordIncomingMessage) => void;
  private onChannelCb?: (ch: DiscordChannelInfo) => void;
  public connected = false;
  public readonly sent: Array<SendMessageParams & { id: string }> = [];
  public readonly channels: DiscordChannelInfo[] = [
    { channelId: "ch-a2a", guildId: "guild-1", name: "a2a-collab", type: "text" },
    { channelId: "ch-other", guildId: "guild-1", name: "random-chat", type: "text" },
  ];
  public readonly historyByChannel = new Map<string, DiscordIncomingMessage[]>();
  private seq = 1000;

  async connect(handlers: {
    onMessage: (msg: DiscordIncomingMessage) => void;
    onChannelUpdate: (ch: DiscordChannelInfo) => void;
    onReady: (info: { botId: string; botTag: string }) => void;
    onWarn: (msg: string) => void;
  }): Promise<void> {
    this.onMessageCb = handlers.onMessage;
    this.onChannelCb = handlers.onChannelUpdate;
    this.connected = true;
    for (const ch of this.channels) {
      handlers.onChannelUpdate(ch);
    }
    handlers.onReady({ botId: this.selfBotId, botTag: this.selfBotTag });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  getSelfBotId(): string | undefined {
    return this.selfBotId;
  }

  getSelfBotTag(): string | undefined {
    return this.selfBotTag;
  }

  async listGuildChannels(): Promise<DiscordChannelInfo[]> {
    return [...this.channels];
  }

  async fetchChannelHistory(channelId: string, limit: number): Promise<DiscordIncomingMessage[]> {
    const items = this.historyByChannel.get(channelId) ?? [];
    return items.slice(-limit);
  }

  async sendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const files = params.files ?? [];
    const chunks = params.content.trim() ? splitDiscordMessage(params.content, 2000) : files.length > 0 ? [""] : [];
    const ids: string[] = [];
    const sentAttachments = files.map((f, idx) => ({
      filename: basename(f),
      url: `https://cdn.mock.discord/attachments/${this.seq + 1}/${idx}/${encodeURIComponent(basename(f))}`,
      size: statSync(f).size,
    }));
    let threadId = params.threadName ? `th-${++this.seq}` : undefined;
    if (threadId && params.threadName) {
      const th: DiscordChannelInfo = {
        channelId: threadId,
        guildId: "guild-1",
        name: params.threadName,
        type: "thread",
        parentId: params.channelId,
      };
      this.channels.push(th);
      this.onChannelCb?.(th);
    }
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const id = `msg-${++this.seq}`;
      ids.push(id);
      const msgFiles = i === 0 && files.length > 0 ? files : undefined;
      this.sent.push({ ...params, content: chunk, files: msgFiles, id });
      // Echo back via gateway just like real Discord does so self-echo filter is verified end-to-end.
      this.emitIncoming({
        messageId: id,
        channelId: threadId ?? params.channelId,
        threadId,
        authorId: this.selfBotId,
        authorName: "LocalAgent",
        authorIsBot: true,
        content: chunk,
        replyToId: params.replyToMessageId,
        attachments: i === 0 ? sentAttachments : [],
        createdAt: Date.now(),
      });
    }
    return { messageIds: ids, threadId, ...(sentAttachments.length > 0 ? { attachments: sentAttachments } : {}) };
  }

  emitIncoming(msg: DiscordIncomingMessage): void {
    const list = this.historyByChannel.get(msg.channelId) ?? [];
    list.push(msg);
    this.historyByChannel.set(msg.channelId, list);
    this.onMessageCb?.(msg);
  }
}

class MockPiHarness {
  public readonly tools = new Map<string, RegisteredTool>();
  public readonly commands = new Map<string, { description: string; handler: (args: string, ctx: ExtensionContext) => Promise<void> | void }>();
  public readonly mcpServers = new Map<string, RegisteredMcpServer>();
  public readonly listeners = new Map<string, Array<(...args: any[]) => any>>();
  public readonly eventListeners = new Map<string, Array<(payload: unknown) => void>>();
  public readonly notifications: Array<{ msg: string; level?: string }> = [];
  public readonly statuses = new Map<string, string | undefined>();
  public readonly sentMessages: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  public readonly emittedEvents: Array<{ event: string; payload: unknown }> = [];
  public sessionId: string;
  public cwd: string;
  public branchEntries: any[] = [];

  constructor(sessionId: string, cwd: string) {
    this.sessionId = sessionId;
    this.cwd = cwd;
  }

  createApi(): ExtensionAPI {
    return {
      registerTool: (tool) => {
        this.tools.set(tool.name, tool);
      },
      registerCommand: (name, def) => {
        this.commands.set(name, def);
      },
      registerMcpServer: (name, config) => {
        this.mcpServers.set(name, config);
      },
      unregisterMcpServer: (name) => {
        this.mcpServers.delete(name);
      },
      sendMessage: (message, options) => {
        this.sentMessages.push({ message, options });
      },
      on: (event, handler) => {
        const list = this.listeners.get(event) ?? [];
        list.push(handler);
        this.listeners.set(event, list);
      },
      events: {
        on: (event, handler) => {
          const list = this.eventListeners.get(event) ?? [];
          list.push(handler);
          this.eventListeners.set(event, list);
        },
        emit: (event, payload) => {
          this.emittedEvents.push({ event, payload });
          for (const fn of this.eventListeners.get(event) ?? []) {
            fn(payload);
          }
        },
      },
    };
  }

  createContext(): ExtensionContext {
    return {
      cwd: this.cwd,
      hasUI: true,
      mode: "tui",
      sessionManager: {
        getSessionId: () => this.sessionId,
        getSessionFile: () => join(this.cwd, `${this.sessionId}.jsonl`),
        getSessionName: () => `SOLO-${this.sessionId.slice(0, 8)}`,
        getBranch: () => this.branchEntries,
      },
      ui: {
        notify: (msg, level) => {
          this.notifications.push({ msg, level });
        },
        setStatus: (key, text) => {
          this.statuses.set(key, text);
        },
      },
    };
  }

  async emitHook(event: string, payload: unknown = {}): Promise<any[]> {
    const ctx = this.createContext();
    const results: any[] = [];
    for (const fn of this.listeners.get(event) ?? []) {
      results.push(await fn(payload, ctx));
    }
    return results;
  }

  async runCommand(name: string, args: string): Promise<void> {
    const cmd = this.commands.get(name);
    if (!cmd) throw new Error(`Command not registered: ${name}`);
    await cmd.handler(args, this.createContext());
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<any> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    return tool.execute("call-1", args, undefined, undefined, this.createContext());
  }
}

async function callMcpOverStdio(
  server: RegisteredMcpServer,
  requests: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args, {
      env: { ...process.env, ...(server.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const responses: Array<Record<string, unknown>> = [];
    let outBuf = "";
    let errBuf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP stdio timeout. stderr=${errBuf}`));
    }, 5000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      outBuf += chunk;
      let idx = outBuf.indexOf("\n");
      while (idx >= 0) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line));
        idx = outBuf.indexOf("\n");
      }
      if (responses.length >= requests.length) {
        clearTimeout(timer);
        child.stdin.end();
        child.kill();
        resolve(responses);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => {
      errBuf += c;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
  });
}

test("pi-discord E2E + all failure modes", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "pi-discord-e2e-"));
  const report: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    checks: [] as Array<{ name: string; status: "pass" }>,
  };
  const recordPass = (name: string) => {
    (report.checks as Array<{ name: string; status: "pass" }>).push({ name, status: "pass" });
  };

  saveConfig(baseDir, {
    botToken: "mock-token-secret",
    guildIds: ["guild-1"],
    allowedChannelIds: ["ch-a2a", "ch-other"],
    defaultChannelId: "ch-a2a",
    maxInjectMessages: 5,
    maxInjectBytes: 1200,
    retentionDays: 14,
  });

  // Verify 0600 file permissions on config
  const cfgStat = statSync(join(baseDir, "config.json"));
  assert.equal(cfgStat.mode & 0o777, 0o600, "config.json must be mode 0600");
  recordPass("config_permissions_0600");

  // Verify hot-reload entry uses TypeScript source (avoids Node native ESM cache freeze on /reload)
  {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      pi?: { extensions?: string[] };
    };
    assert.deepEqual(pkg.pi?.extensions, ["./src/index.ts"]);
    const resolvedFromSrc = resolveHubEntryScript(join(process.cwd(), "src"));
    assert.ok(resolvedFromSrc && resolvedFromSrc.endsWith("hub-entry.js"), "hub entry must resolve from src/ to dist/src/hub-entry.js");
    recordPass("hot_reload_ts_entry_and_hub_script_resolution");
  }

  // Failure mode 1: Worker role must stay completely disabled
  {
    const workerHarness = new MockPiHarness("11111111-1111-4111-8111-111111111111", baseDir);
    const ext = createPiDiscordExtension({
      baseDir,
      env: { ...process.env, PI_SWARM_ROLE: "implementer" },
      autoSpawnHub: false,
    });
    ext(workerHarness.createApi());
    assert.equal(workerHarness.commands.size, 0, "worker must not register /discord command");
    assert.equal(workerHarness.tools.size, 0, "worker must not register discord tools");
    assert.equal(workerHarness.mcpServers.size, 0, "worker must not register discord MCP server");
    recordPass("failure_mode_worker_silently_disabled");
  }

  // Failure mode 2: Long message chunking with code fence + multibyte UTF-8
  {
    const longBody = "```ts\n" + "const 消息 = '测试🚀';\n".repeat(160) + "```";
    const chunks = splitDiscordMessage(longBody, 2000);
    assert.ok(chunks.length >= 2, "must split messages over 2000 chars");
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 2000, `chunk exceeds 2000 chars: ${chunk.length}`);
      const fenceCount = (chunk.match(/```/g) ?? []).length;
      assert.equal(fenceCount % 2, 0, "code fences must stay balanced per chunk");
    }
    recordPass("failure_mode_2000_char_code_fence_chunking");
  }

  // Start real shared Hub Daemon over Unix Socket + SQLite with MockDiscordTransport
  const transport = new MockDiscordTransport();
  const hub = new DiscordHubServer({ baseDir, transport });
  await hub.start();

  const harnessA = new MockPiHarness("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", baseDir);
  const harnessB = new MockPiHarness("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", baseDir);

  try {
    // Mount two concurrent SOLO/LEADER sessions sharing the same Hub
    createPiDiscordExtension({ baseDir, env: { ...process.env }, autoSpawnHub: false })(harnessA.createApi());
    createPiDiscordExtension({ baseDir, env: { ...process.env }, autoSpawnHub: false })(harnessB.createApi());

    await harnessA.emitHook("session_start");
    await harnessB.emitHook("session_start");

    // Verify persistent MCP server registered even while OFF
    const mcpA = harnessA.mcpServers.get("pi-discord");
    const mcpB = harnessB.mcpServers.get("pi-discord");
    assert.ok(mcpA, "Session A must register persistent MCP server on startup");
    assert.ok(mcpB, "Session B must register persistent MCP server on startup");

    // Failure mode 3: Unauthorized (default OFF) calls must fail closed on both native tool and MCP
    await assert.rejects(
      () => harnessA.callTool("discord_send", { message: "should fail" }),
      /not enabled|authorized|\/discord on/i,
    );
    await assert.rejects(
      () => harnessA.callTool("discord_inbox", {}),
      /not enabled|authorized|\/discord on/i,
    );
    const mcpOffResp = await callMcpOverStdio(mcpB, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "discord_status", arguments: {} } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "discord_send", arguments: { message: "nope" } } },
    ]);
    const offStatus = mcpOffResp.find((r) => r.id === 3);
    const offSend = mcpOffResp.find((r) => r.id === 4);
    assert.equal((offStatus?.result as any)?.isError, undefined);
    assert.match((offStatus?.result as any)?.content?.[0]?.text ?? "", /"enabled":\s*false/);
    assert.equal((offSend?.result as any)?.isError, true, "MCP discord_send while OFF must return isError");
    recordPass("failure_mode_unauthorized_fail_closed_native_and_mcp");

    // Failure mode 11: slim-footer badge formatting contract (ANSI passthrough, themes, unread tiers, NO_COLOR, single-line)
    {
      const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
      const hasAnsi = (s: string) => /\x1b\[[0-9;]*m/.test(s);

      const mixedZero = formatDiscordStatusBadge({
        channelNames: ["general"],
        unreadCount: 0,
        theme: "mixed",
      });
      assert.ok(hasAnsi(mixedZero), "mixed badge must include ANSI for pi-slim-footer passthrough");
      assert.doesNotMatch(mixedZero, /[\r\n\t]/, "badge must be strictly single-line");
      assert.equal(stripAnsi(mixedZero), " DISCORD  #general");

      const mixedUnreadLow = formatDiscordStatusBadge({
        channelNames: ["general"],
        unreadCount: 3,
        theme: "mixed",
      });
      const mixedUnreadMid = formatDiscordStatusBadge({
        channelNames: ["general"],
        unreadCount: 9,
        theme: "mixed",
      });
      const mixedUnreadHigh = formatDiscordStatusBadge({
        channelNames: ["general"],
        unreadCount: 20,
        theme: "mixed",
      });
      assert.equal(stripAnsi(mixedUnreadMid), " DISCORD  #general ● 9");
      assert.notEqual(mixedUnreadLow, mixedUnreadMid, "unread tiers must use distinct emotion colors");
      assert.notEqual(mixedUnreadMid, mixedUnreadHigh, "high unread tier must escalate color");

      const badgesMulti = formatDiscordStatusBadge({
        channelNames: ["general", "dev", "ops"],
        unreadCount: 9,
        theme: "badges",
      });
      assert.ok(hasAnsi(badgesMulti), "badges theme must include ANSI");
      assert.equal(stripAnsi(badgesMulti), " DISCORD  #general,#dev+1  ● 9 ");

      const autoBadge = formatDiscordStatusBadge({
        channelNames: ["general"],
        unreadCount: 2,
        mode: "auto",
        theme: "mixed",
      });
      assert.ok(hasAnsi(autoBadge), "auto badge must include ANSI");
      assert.equal(stripAnsi(autoBadge), " DISCORD  AUTO  #general ● 2");

      const plain = formatDiscordStatusBadge({
        channelNames: ["general"],
        unreadCount: 4,
        theme: "mixed",
        noColor: true,
      });
      assert.equal(hasAnsi(plain), false, "NO_COLOR must strip ANSI");
      assert.equal(plain, "DISCORD #general ● 4");
      recordPass("e2e_slim_footer_badge_contract");
    }

    // Authorize Session A with `/discord on` (defaults to ch-a2a), leave Session B OFF
    await harnessA.runCommand("discord", "on");
    const statusA = harnessA.statuses.get("pi-discord") ?? "";
    assert.match(statusA, /\x1b\[[0-9;]*m/, "live status must carry ANSI for pi-slim-footer passthrough");
    assert.match(statusA.replace(/\x1b\[[0-9;]*m/g, ""), /DISCORD\s+#a2a-collab/);

    // Failure mode 4: Sending to an unbound channel must be rejected
    await assert.rejects(
      () => harnessA.callTool("discord_send", { channelId: "ch-other", message: "unauthorized channel" }),
      /not bound|authorized/i,
    );
    recordPass("failure_mode_unbound_channel_rejected");

    // Simulate colleague's heterogeneous Agent Bot + human posting into ch-a2a
    const now = Date.now();
    transport.emitIncoming({
      messageId: "ext-1",
      channelId: "ch-a2a",
      authorId: "bot-colleague-999",
      authorName: "ColleagueClaudeBot",
      authorIsBot: true,
      content: "API schema updated: user_id is now string.",
      attachments: [],
      createdAt: now + 10,
    });
    transport.emitIncoming({
      messageId: "ext-2",
      channelId: "ch-a2a",
      authorId: "human-colleague-888",
      authorName: "Alice",
      authorIsBot: false,
      content: "Confirmed, ready to integrate.",
      replyToId: "ext-1",
      attachments: [{ filename: "spec.md", url: "https://cdn.example/spec.md" }],
      createdAt: now + 20,
    });

    // Session A (native Pi path): before_agent_start injects untrusted awareness block
    const beforeRes = await harnessA.emitHook("before_agent_start");
    const injected = beforeRes.find((r) => r?.message?.content)?.message;
    assert.ok(injected, "before_agent_start must return awareness message");
    assert.match(injected.content, /Untrusted External Context/i);
    assert.match(injected.content, /ColleagueClaudeBot \(bot\)/);
    assert.match(injected.content, /Alice \(human\)/);
    assert.match(injected.content, /spec\.md/);
    // Cursor must not advance until message_end confirms presentation
    const beforeResAgain = await harnessA.emitHook("before_agent_start");
    assert.ok(beforeResAgain.find((r) => r?.message?.content), "cursor must remain unadvanced before message_end");
    await harnessA.emitHook("message_end", { message: { role: "custom", ...injected } });
    const beforeResAfterEnd = await harnessA.emitHook("before_agent_start");
    assert.equal(beforeResAfterEnd.find((r) => r?.message?.content), undefined, "cursor must advance after message_end");
    recordPass("e2e_native_pi_awareness_injection_and_idempotent_cursor");

    // Session A calls discord_send directly (no secondary prompt), verify self-echo does NOT loop back
    const sendResult = await harnessA.callTool("discord_send", {
      message: "Ack from LocalAgent, switching user_id to string.",
      replyToMessageId: "ext-2",
    });
    assert.match(sendResult.content[0].text, /messageIds/);
    assert.equal(transport.sent.length, 1);
    assert.equal(transport.sent[0]?.replyToMessageId, "ext-2");
    const echoCheck = await harnessA.emitHook("before_agent_start");
    assert.equal(echoCheck.find((r) => r?.message?.content), undefined, "self bot echo must never re-enter inbox");
    recordPass("e2e_direct_send_and_self_echo_filtered");

    // Verify Session B (still OFF) remained completely isolated
    await assert.rejects(() => harnessB.callTool("discord_inbox", {}), /not enabled|\/discord on/i);

    // Register mock pi-agy-acp context-inject listener on Session B and authorize `/discord on ch-a2a --backfill 2`
    let acpProvider: { id: string; collect: (ctx: { sessionId?: string; cwd: string; text: string }) => any } | undefined;
    harnessB.eventListeners.set(ACP_CONTEXT_INJECT_EVENT, [
      ...(harnessB.eventListeners.get(ACP_CONTEXT_INJECT_EVENT) ?? []),
      (payload: unknown) => {
        const msg = payload as any;
        if (msg?.type === "register" && msg?.id === "pi-discord") {
          acpProvider = { id: msg.id, collect: msg.collect };
        }
      },
    ]);
    // Simulate pi-agy-acp querying already-loaded extensions
    harnessB.createApi().events?.emit(ACP_CONTEXT_INJECT_EVENT, { type: "query" });
    assert.ok(acpProvider, "pi-discord must respond to pi-agy-acp:context-inject:v1 query");

    await harnessB.runCommand("discord", "on ch-a2a --backfill 2");

    // Failure mode 5: Burst > maxInjectMessages (5) must truncate safely and keep newest
    for (let i = 1; i <= 8; i++) {
      transport.emitIncoming({
        messageId: `burst-${i}`,
        channelId: "ch-a2a",
        authorId: "bot-colleague-999",
        authorName: "ColleagueClaudeBot",
        authorIsBot: true,
        content: `Burst update #${i}`,
        attachments: [],
        createdAt: Date.now() + 100 + i,
      });
    }

    // Failure mode 6: ACP collect() WITHOUT onSent() (cancelled queued turn) must NOT advance cursor
    const acpPayload1 = acpProvider!.collect({ sessionId: harnessB.sessionId, cwd: baseDir, text: "hello" });
    assert.ok(acpPayload1?.content, "ACP provider must yield awareness block");
    assert.match(acpPayload1.content, /Burst update #8/, "newest message must be kept");
    assert.match(acpPayload1.content, /earlier unread/i, "omitted count notice must be included");
    // Do NOT call onSent() yet -> second collect must still return the unread messages
    const acpPayload2 = acpProvider!.collect({ sessionId: harnessB.sessionId, cwd: baseDir, text: "hello again" });
    assert.ok(acpPayload2?.content, "uncommitted ACP collect must remain replayable");
    // Now simulate actual dispatch to agy
    acpPayload2.onSent?.();
    const acpPayload3 = acpProvider!.collect({ sessionId: harnessB.sessionId, cwd: baseDir, text: "next turn" });
    assert.equal(acpPayload3, undefined, "cursor must advance after onSent()");
    recordPass("e2e_acp_context_inject_burst_truncation_and_onsent_commit");

    // Verify real MCP stdio tool calls work immediately after `/discord on` (without restarting MCP)
    const mcpOnResp = await callMcpOverStdio(mcpB, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "discord_history", arguments: { channelId: "ch-a2a", limit: 3 } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "discord_send", arguments: { message: "Sent via MCP from ACP session" } } },
    ]);
    const onHist = mcpOnResp.find((r) => r.id === 2);
    const onSend = mcpOnResp.find((r) => r.id === 3);
    assert.equal((onHist?.result as any)?.isError, undefined);
    assert.match((onHist?.result as any)?.content?.[0]?.text ?? "", /Burst update #8/);
    assert.equal((onSend?.result as any)?.isError, undefined);
    assert.equal(transport.sent.length, 2);
    recordPass("e2e_mcp_live_unlock_history_and_send");

    // Verify SOLO/LEADER handoff continuity preserves binding & cursor
    const prevId = harnessB.sessionId;
    const nextId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    harnessB.branchEntries = [
      {
        type: "custom_message",
        customType: "pi-agent-swarm:solo-handoff",
        details: { previousSessionId: prevId, successorSessionId: nextId },
      },
    ];
    harnessB.sessionId = nextId;
    await harnessB.emitHook("session_start");
    const statusAfterHandoff = await harnessB.callTool("discord_status", {});
    assert.match(statusAfterHandoff.content[0].text, /"enabled":\s*true/, "handoff successor must inherit enabled authorization");
    recordPass("e2e_handoff_lineage_continuity");

    // Failure mode 7: `/discord off` revokes access immediately on existing MCP bridge
    await harnessB.runCommand("discord", "off");
    const mcpAfterOff = await callMcpOverStdio(mcpB, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "discord_send", arguments: { message: "after off" } } },
    ]);
    assert.equal((mcpAfterOff[1]?.result as any)?.isError, true, "MCP must fail closed immediately after /discord off");
    recordPass("failure_mode_off_immediately_revokes_mcp");

    // E2E Scenario 8: Default `/discord on` looks back 1 hour across parent channel & child threads, excluding >1h old messages
    const harnessC = new MockPiHarness("dddddddd-dddd-4ddd-8ddd-dddddddddddd", baseDir);
    const harnessD = new MockPiHarness("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", baseDir);
    try {
      const thRecent: DiscordChannelInfo = {
        channelId: "th-recent-1",
        guildId: "guild-1",
        name: "recent-collab-thread",
        type: "thread",
        parentId: "ch-other",
      };
      transport.channels.push(thRecent);
      const tNow = Date.now();
      // Place history directly in transport REST history (simulating messages before Hub started or before session joined)
      transport.historyByChannel.set("ch-other", [
        {
          messageId: "hist-old-2h",
          channelId: "ch-other",
          authorId: "human-colleague-888",
          authorName: "Alice",
          authorIsBot: false,
          content: "Old message from 2 hours ago",
          attachments: [],
          createdAt: tNow - 2 * 3_600_000,
        },
        {
          messageId: "hist-recent-30m",
          channelId: "ch-other",
          authorId: "human-colleague-888",
          authorName: "Alice",
          authorIsBot: false,
          content: "Recent parent message 30m ago",
          attachments: [],
          createdAt: tNow - 30 * 60_000,
        },
      ]);
      transport.historyByChannel.set("th-recent-1", [
        {
          messageId: "hist-thread-15m",
          channelId: "th-recent-1",
          threadId: "th-recent-1",
          authorId: "bot-colleague-999",
          authorName: "ColleagueClaudeBot",
          authorIsBot: true,
          content: "Recent child thread reply 15m ago",
          attachments: [],
          createdAt: tNow - 15 * 60_000,
        },
      ]);

      createPiDiscordExtension({ baseDir, env: { ...process.env }, autoSpawnHub: false })(harnessC.createApi());
      await harnessC.emitHook("session_start");
      await harnessC.runCommand("discord", "on ch-other");

      const inboxC = await harnessC.callTool("discord_inbox", {});
      const inboxCText = inboxC.content[0].text as string;
      assert.match(inboxCText, /Recent parent message 30m ago/, "default /discord on must include parent messages within 1h");
      assert.match(inboxCText, /Recent child thread reply 15m ago/, "default /discord on must include child thread messages within 1h");
      assert.doesNotMatch(inboxCText, /Old message from 2 hours ago/, "default /discord on must exclude messages older than 1h");
      recordPass("e2e_default_1h_lookback_parent_and_child_threads");

      // Failure mode 8: Explicit `--backfill 0` must NOT leak historical child-thread messages newer than parent's last message
      createPiDiscordExtension({ baseDir, env: { ...process.env }, autoSpawnHub: false })(harnessD.createApi());
      await harnessD.emitHook("session_start");
      await harnessD.runCommand("discord", "on ch-other --backfill 0");

      const statusD = await harnessD.callTool("discord_status", {});
      assert.match(statusD.content[0].text, /"unreadCount":\s*0/, "--backfill 0 must not leak older child-thread history");
      const inboxD = await harnessD.callTool("discord_inbox", {});
      assert.match(inboxD.content[0].text, /"unreadCount":\s*0/);
      recordPass("failure_mode_backfill0_no_child_thread_history_leak");

      // Failure mode 9: `discord_history` must refresh from Hub REST even when SQLite already has >= limit cached rows
      const chOtherHist = transport.historyByChannel.get("ch-other") ?? [];
      chOtherHist.push({
        messageId: "hist-rest-only-latest",
        channelId: "ch-other",
        authorId: "bot-colleague-999",
        authorName: "ColleagueClaudeBot",
        authorIsBot: true,
        content: "Fresh message only on Discord REST after reconnect",
        attachments: [],
        createdAt: Date.now() + 500,
      });
      transport.historyByChannel.set("ch-other", chOtherHist);

      // SQLite already has >= 2 rows for ch-other; calling limit=2 must still refresh via Hub sync_history
      const refreshedHistory = await harnessC.callTool("discord_history", { channelId: "ch-other", limit: 2 });
      assert.match(
        refreshedHistory.content[0].text,
        /Fresh message only on Discord REST after reconnect/,
        "discord_history must refresh from Hub even when local cache already has >= limit rows",
      );
      recordPass("failure_mode_history_refreshes_when_cache_full");

      // Failure mode 10: Attachment validation (empty message+files, missing file, directory, >10 files)
      const imgFile = join(baseDir, "sample.jpg");
      const zipFile = join(baseDir, "sample.zip");
      writeFileSync(imgFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      writeFileSync(zipFile, Buffer.from("PK\x05\x06" + "\x00".repeat(18), "binary"));

      await assert.rejects(
        () => harnessC.callTool("discord_send", { message: "   " }),
        /message|files|non-empty/i,
      );
      await assert.rejects(
        () => harnessC.callTool("discord_send", { files: [join(baseDir, "does-not-exist.png")] }),
        /not found|exist|ENOENT/i,
      );
      await assert.rejects(
        () => harnessC.callTool("discord_send", { files: [baseDir] }),
        /regular file|directory/i,
      );
      await assert.rejects(
        () => harnessC.callTool("discord_send", { files: Array.from({ length: 11 }, () => imgFile) }),
        /10|too many|maximum/i,
      );
      recordPass("failure_mode_attachment_validation");

      // E2E Scenario 9: Send image with caption (native) and file-only zip (MCP), verify zero self-echo
      const imgSend = await harnessC.callTool("discord_send", {
        message: "Here is the test image",
        files: [imgFile],
      });
      const imgSendParsed = JSON.parse(imgSend.content[0].text);
      assert.equal(imgSendParsed.attachments?.length, 1);
      assert.equal(imgSendParsed.attachments[0].filename, "sample.jpg");
      assert.equal(transport.sent[transport.sent.length - 1]?.files?.[0], imgFile);

      const mcpC = harnessC.mcpServers.get("pi-discord");
      assert.ok(mcpC, "Session C must have MCP server");
      const mcpZipResp = await callMcpOverStdio(mcpC, [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "discord_send", arguments: { files: [zipFile] } } },
      ]);
      const zipCall = mcpZipResp.find((r) => r.id === 2);
      assert.equal((zipCall?.result as any)?.isError, undefined, "MCP file-only zip send must succeed");
      const zipParsed = JSON.parse((zipCall?.result as any)?.content?.[0]?.text ?? "{}");
      assert.equal(zipParsed.attachments?.length, 1);
      assert.equal(zipParsed.attachments[0].filename, "sample.zip");

      // Drain unread and confirm self-echo with attachments never enters inbox
      const postAttachmentInbox = await harnessC.callTool("discord_inbox", {});
      assert.doesNotMatch(postAttachmentInbox.content[0].text, /Here is the test image|sample\.jpg|sample\.zip/);
      recordPass("e2e_attachment_send_native_and_mcp_zero_echo");

      // E2E Scenario 10: Passive mode defaults (no unread toast spam, no auto-wake, 10-turn bot circuit breaker reset by human)
      const harnessPassive = new MockPiHarness("ffffffff-ffff-4fff-8fff-fffffffffff1", baseDir);
      const harnessAutoNative = new MockPiHarness("ffffffff-ffff-4fff-8fff-fffffffffff2", baseDir);
      const harnessAutoAcp = new MockPiHarness("ffffffff-ffff-4fff-8fff-fffffffffff3", baseDir);
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      try {
        createPiDiscordExtension({
          baseDir,
          env: { ...process.env },
          autoSpawnHub: false,
          pollIntervalMs: 30,
          autoDebounceMs: 40,
        })(harnessPassive.createApi());
        await harnessPassive.emitHook("session_start");
        await harnessPassive.runCommand("discord", "on ch-other --backfill 0");

        const passiveStatus0 = JSON.parse((await harnessPassive.callTool("discord_status", {})).content[0].text);
        assert.equal(passiveStatus0.mode, "passive", "default /discord on mode must be passive");
        assert.deepEqual(passiveStatus0.allowedKinds, ["all"]);
        assert.equal(passiveStatus0.botCircuitLimit, 10);

        // 10 consecutive bot-only turns in passive mode succeed; 11th triggers circuit breaker until human speaks
        for (let turn = 1; turn <= 10; turn += 1) {
          transport.emitIncoming({
            messageId: `pbot-${turn}`,
            channelId: "ch-other",
            authorId: "bot-colleague-999",
            authorName: "ColleagueClaudeBot",
            authorIsBot: true,
            content: `Peer bot update #${turn}`,
            attachments: [],
            createdAt: Date.now() + 2000 + turn,
          });
          const before = await harnessPassive.emitHook("before_agent_start");
          const msg = before.find((r) => r?.message?.content)?.message;
          assert.ok(msg, `passive bot turn ${turn}/10 must be injected`);
          await harnessPassive.emitHook("message_end", { message: { role: "custom", ...msg } });
        }

        // Wait a few poll ticks and confirm passive mode NEVER spams unread notify toasts or auto-wakes
        await wait(100);
        assert.equal(harnessPassive.sentMessages.length, 0, "passive mode must never trigger auto wakeup");
        assert.equal(
          harnessPassive.notifications.some((n) => /unread group message/i.test(n.msg)),
          false,
          "polling must not spam unread toast notifications",
        );

        // 11th bot-only message trips passive 10-turn circuit breaker
        transport.emitIncoming({
          messageId: "pbot-11",
          channelId: "ch-other",
          authorId: "bot-colleague-999",
          authorName: "ColleagueClaudeBot",
          authorIsBot: true,
          content: "Peer bot update #11 (should be circuit-broken in passive)",
          attachments: [],
          createdAt: Date.now() + 3000,
        });
        const brokenBefore = await harnessPassive.emitHook("before_agent_start");
        assert.equal(brokenBefore.find((r) => r?.message?.content), undefined, "11th consecutive bot turn in passive must be blocked by 10-turn breaker");
        const brokenStatus = JSON.parse((await harnessPassive.callTool("discord_status", {})).content[0].text);
        assert.equal(brokenStatus.botCircuitOpen, true);

        // A human Discord message immediately resets the passive bot circuit breaker
        transport.emitIncoming({
          messageId: "phuman-reset",
          channelId: "ch-other",
          authorId: "human-colleague-888",
          authorName: "Alice",
          authorIsBot: false,
          content: "Human stepping in to continue",
          attachments: [],
          createdAt: Date.now() + 3100,
        });
        const resumedBefore = await harnessPassive.emitHook("before_agent_start");
        const resumedMsg = resumedBefore.find((r) => r?.message?.content)?.message;
        assert.ok(resumedMsg, "human message must reset passive circuit breaker");
        assert.match(resumedMsg.content, /Human stepping in to continue/);
        await harnessPassive.emitHook("message_end", { message: { role: "custom", ...resumedMsg } });
        const resetStatus = JSON.parse((await harnessPassive.callTool("discord_status", {})).content[0].text);
        assert.equal(resetStatus.botCircuitOpen, false);
        assert.equal(resetStatus.consecutiveBotTurns, 0);
        recordPass("e2e_passive_no_notify_spam_and_10_turn_bot_circuit_breaker");

        // E2E Scenario 11: Auto mode (native Pi) — noise ignored, kinds filter works, burst coalesced, unlimited bot turns
        createPiDiscordExtension({
          baseDir,
          env: { ...process.env },
          autoSpawnHub: false,
          pollIntervalMs: 30,
          autoDebounceMs: 40,
        })(harnessAutoNative.createApi());
        await harnessAutoNative.emitHook("session_start");
        await harnessAutoNative.runCommand("discord", "on ch-other --backfill 0 --auto");

        const autoStatus0 = JSON.parse((await harnessAutoNative.callTool("discord_status", {})).content[0].text);
        assert.equal(autoStatus0.mode, "auto");
        assert.equal(autoStatus0.botCircuitLimit, null, "auto mode must have unlimited bot turns");
        assert.match(
          (harnessAutoNative.statuses.get("pi-discord") ?? "").replace(/\x1b\[[0-9;]*m/g, ""),
          /DISCORD\s+AUTO/,
        );

        // Failure mode: empty status_noise message must NOT trigger auto-wake
        transport.emitIncoming({
          messageId: "noise-empty-1",
          channelId: "ch-other",
          authorId: "bot-colleague-999",
          authorName: "PeerStatusBot",
          authorIsBot: true,
          content: "",
          attachments: [],
          createdAt: Date.now() + 4000,
        });
        await wait(120);
        assert.equal(harnessAutoNative.sentMessages.length, 0, "empty status_noise must not wake auto mode");

        // Message kind filtering: restrict to `mention` only -> normal message ignored, @bot or reply-to-bot wakes
        await harnessAutoNative.runCommand("discord", "kinds mention");
        transport.emitIncoming({
          messageId: "auto-non-mention",
          channelId: "ch-other",
          authorId: "bot-colleague-999",
          authorName: "ColleagueClaudeBot",
          authorIsBot: true,
          content: "General chatter without mentioning our bot",
          attachments: [],
          createdAt: Date.now() + 4100,
        });
        await wait(120);
        assert.equal(harnessAutoNative.sentMessages.length, 0, "kinds=mention must ignore non-mention messages");

        // Now send a peer bot @mention -> must wake native Pi via sendMessage({ triggerTurn: true })
        transport.emitIncoming({
          messageId: "auto-bot-mention",
          channelId: "ch-other",
          authorId: "bot-colleague-999",
          authorName: "ColleagueClaudeBot",
          authorIsBot: true,
          content: "<@bot-self-100> please review the protocol draft",
          attachments: [],
          createdAt: Date.now() + 4200,
        });
        await wait(140);
        assert.equal(harnessAutoNative.sentMessages.length, 1, "peer bot @mention must wake native Pi once");
        assert.equal(harnessAutoNative.sentMessages[0]?.options?.triggerTurn, true);
        // Same watermark must NOT re-trigger before cursor is consumed
        await wait(120);
        assert.equal(harnessAutoNative.sentMessages.length, 1, "same watermark must not double-trigger");
        // Consume the turn via native hooks
        const autoBefore = await harnessAutoNative.emitHook("before_agent_start");
        const autoMsg = autoBefore.find((r) => r?.message?.content)?.message;
        assert.ok(autoMsg, "auto turn must inject unread awareness");
        assert.match(autoMsg.content, /please review the protocol draft/);
        await harnessAutoNative.emitHook("message_end", { message: { role: "custom", ...autoMsg } });
        recordPass("e2e_auto_mode_noise_filter_kinds_and_native_wakeup");

        // Switch back to `kinds all` and verify 12 consecutive bot turns NEVER trip a circuit breaker in auto mode
        await harnessAutoNative.runCommand("discord", "kinds all");
        for (let turn = 1; turn <= 12; turn += 1) {
          const prevWakes: number = harnessAutoNative.sentMessages.length;
          transport.emitIncoming({
            messageId: `auto-bot-unlimited-${turn}`,
            channelId: "ch-other",
            authorId: "bot-colleague-999",
            authorName: "ColleagueClaudeBot",
            authorIsBot: true,
            content: `Autonomous bot2bot turn #${turn}`,
            attachments: [],
            createdAt: Date.now() + 5000 + turn,
          });
          await wait(120);
          assert.equal(
            harnessAutoNative.sentMessages.length,
            prevWakes + 1,
            `auto mode bot turn ${turn}/12 must wake without hitting any breaker`,
          );
          const b = await harnessAutoNative.emitHook("before_agent_start");
          const m = b.find((r) => r?.message?.content)?.message;
          assert.ok(m);
          await harnessAutoNative.emitHook("message_end", { message: { role: "custom", ...m } });
        }
        const afterUnlimited = JSON.parse((await harnessAutoNative.callTool("discord_status", {})).content[0].text);
        assert.equal(afterUnlimited.botCircuitOpen, false, "auto mode must never open bot circuit breaker");
        assert.ok(afterUnlimited.consecutiveBotTurns >= 12);
        recordPass("e2e_auto_mode_unlimited_bot_turns");

        // E2E Scenario 12: Auto mode under pi-agy-acp direct runtime uses direct_deliver with replaceTag
        createPiDiscordExtension({
          baseDir,
          env: { ...process.env },
          autoSpawnHub: false,
          pollIntervalMs: 30,
          autoDebounceMs: 40,
        })(harnessAutoAcp.createApi());
        await harnessAutoAcp.emitHook("session_start");
        // Simulate pi-agy-acp announcing direct runtime active
        harnessAutoAcp.createApi().events?.emit(EXTERNAL_RUNTIME_EVENT, {
          type: "direct_state",
          runtimeId: "agy",
          sessionId: harnessAutoAcp.sessionId,
          active: true,
          busy: false,
          pendingCount: 0,
        });
        await harnessAutoAcp.runCommand("discord", "on ch-other --backfill 0");
        await harnessAutoAcp.runCommand("discord", "mode auto");

        // Burst two messages quickly -> debounced into a single direct_deliver
        transport.emitIncoming({
          messageId: "acp-auto-1",
          channelId: "ch-other",
          authorId: "bot-colleague-999",
          authorName: "ColleagueClaudeBot",
          authorIsBot: true,
          content: "Part 1 of bot message",
          attachments: [],
          createdAt: Date.now() + 7000,
        });
        transport.emitIncoming({
          messageId: "acp-auto-2",
          channelId: "ch-other",
          authorId: "bot-colleague-999",
          authorName: "ColleagueClaudeBot",
          authorIsBot: true,
          content: "Part 2 of bot message",
          attachments: [],
          createdAt: Date.now() + 7010,
        });
        await wait(140);
        const directDelivers = harnessAutoAcp.emittedEvents.filter(
          (e) => e.event === EXTERNAL_RUNTIME_EVENT && (e.payload as any)?.type === "direct_deliver",
        );
        assert.equal(directDelivers.length, 1, "burst under pi-agy-acp must coalesce into 1 direct_deliver");
        assert.equal((directDelivers[0]?.payload as any)?.runtimeId, "agy");
        assert.equal((directDelivers[0]?.payload as any)?.replaceTag, "pi-discord:auto-turn");
        assert.equal(harnessAutoAcp.sentMessages.length, 0, "when agy direct is active, must not fall back to native sendMessage");
        recordPass("e2e_auto_mode_acp_direct_deliver_coalescing");
      } finally {
        await harnessPassive.emitHook("session_shutdown");
        await harnessAutoNative.emitHook("session_shutdown");
        await harnessAutoAcp.emitHook("session_shutdown");
      }
    } finally {
      await harnessC.emitHook("session_shutdown");
      await harnessD.emitHook("session_shutdown");
    }

    report.finishedAt = new Date().toISOString();
    report.passed = true;
    const reportPath = process.env.PI_DISCORD_E2E_REPORT;
    if (reportPath) {
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  } finally {
    await harnessA.emitHook("session_shutdown");
    await harnessB.emitHook("session_shutdown");
    await hub.stop();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
