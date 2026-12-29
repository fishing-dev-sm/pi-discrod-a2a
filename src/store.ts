// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { chmodSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_ALLOWED_KINDS,
  DEFAULT_SESSION_MODE,
  ensurePrivateDir,
  normalizeMessageKinds,
  normalizeSessionMode,
  type DiscordMessageKind,
  type DiscordSessionMode,
} from "./config.js";

export interface StoredChannel {
  channelId: string;
  guildId: string;
  name: string;
  type: "text" | "thread" | "other";
  parentId?: string;
  updatedAt: number;
}

export interface StoredAttachment {
  filename: string;
  url: string;
  contentType?: string;
}

export interface StoredMessage {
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

export interface SessionBinding {
  boxId: string;
  currentSessionId: string;
  enabled: boolean;
  mode: DiscordSessionMode;
  allowedKinds: DiscordMessageKind[];
  consecutiveBotTurns: number;
  channelIds: string[];
  defaultChannelId?: string;
  updatedAt: number;
}

export function isStatusNoiseMessage(msg: StoredMessage): boolean {
  return !msg.content.trim() && msg.attachments.length === 0;
}

export function isMentionOfSelf(msg: StoredMessage, selfBotId?: string): boolean {
  if (msg.mentionsSelf || msg.replyToSelf) return true;
  if (!selfBotId) return false;
  return msg.content.includes(`<@${selfBotId}>`) || msg.content.includes(`<@!${selfBotId}>`);
}

export function messageMatchesAllowedKinds(
  msg: StoredMessage,
  allowedKinds: readonly DiscordMessageKind[],
  selfBotId?: string,
): boolean {
  if (isStatusNoiseMessage(msg)) return false;
  if (allowedKinds.length === 0 || allowedKinds.includes("all")) return true;
  for (const kind of allowedKinds) {
    if (kind === "mention" && isMentionOfSelf(msg, selfBotId)) return true;
    if (kind === "human" && !msg.authorIsBot) return true;
    if (kind === "bot" && msg.authorIsBot) return true;
    if (kind === "attachment" && msg.attachments.length > 0) return true;
  }
  return false;
}

export interface CursorWatermark {
  ts: number;
  id: string;
}

export class DiscordStore {
  private readonly db: DatabaseSync;

  constructor(baseDir: string) {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) {
      throw new Error("pi-discord requires Node.js with built-in node:sqlite (Node >= 22.5)");
    }
    ensurePrivateDir(baseDir);
    const dbPath = join(baseDir, "hub.sqlite");
    this.db = new sqlite.DatabaseSync(dbPath);
    try {
      if (process.getuid) {
        chmodSync(dbPath, 0o600);
      }
      this.db.exec(`
        PRAGMA busy_timeout = 2000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS channels (
          channel_id TEXT PRIMARY KEY,
          guild_id TEXT NOT NULL,
          name TEXT NOT NULL,
          type TEXT NOT NULL,
          parent_id TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messages (
          message_id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id TEXT,
          author_id TEXT NOT NULL,
          author_name TEXT NOT NULL,
          author_is_bot INTEGER NOT NULL,
          content TEXT NOT NULL,
          reply_to_id TEXT,
          attachments_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_channel_time
          ON messages (channel_id, created_at, message_id);
        CREATE INDEX IF NOT EXISTS idx_messages_created
          ON messages (created_at);
        CREATE TABLE IF NOT EXISTS session_aliases (
          session_id TEXT PRIMARY KEY,
          box_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS session_bindings (
          box_id TEXT PRIMARY KEY,
          current_session_id TEXT UNIQUE NOT NULL,
          enabled INTEGER NOT NULL,
          channels_json TEXT NOT NULL,
          default_channel_id TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cursors (
          box_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          last_presented_ts INTEGER NOT NULL,
          last_presented_id TEXT NOT NULL,
          PRIMARY KEY (box_id, channel_id)
        );
        CREATE TABLE IF NOT EXISTS self_sent_messages (
          message_id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      this.ensureColumn("messages", "mentions_self", "INTEGER NOT NULL DEFAULT 0");
      this.ensureColumn("messages", "reply_to_self", "INTEGER NOT NULL DEFAULT 0");
      this.ensureColumn("session_bindings", "mode", "TEXT NOT NULL DEFAULT 'passive'");
      this.ensureColumn("session_bindings", "allowed_kinds_json", `TEXT NOT NULL DEFAULT '["all"]'`);
      this.ensureColumn("session_bindings", "consecutive_bot_turns", "INTEGER NOT NULL DEFAULT 0");
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (cols.some((c) => c.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  recordSelfSentMessage(messageId: string, channelId: string, createdAt = Date.now()): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO self_sent_messages (message_id, channel_id, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(messageId, channelId, createdAt);
  }

  isSelfSentMessage(messageId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM self_sent_messages WHERE message_id = ?")
      .get(messageId);
    return Boolean(row);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  upsertChannel(channel: StoredChannel): void {
    this.db
      .prepare(
        `INSERT INTO channels (channel_id, guild_id, name, type, parent_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET
           guild_id = excluded.guild_id,
           name = excluded.name,
           type = excluded.type,
           parent_id = excluded.parent_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        channel.channelId,
        channel.guildId,
        channel.name,
        channel.type,
        channel.parentId ?? null,
        channel.updatedAt,
      );
  }

  listChannels(allowedChannelIds?: string[]): StoredChannel[] {
    const rows = this.db
      .prepare("SELECT channel_id, guild_id, name, type, parent_id, updated_at FROM channels ORDER BY name ASC")
      .all() as Array<Record<string, unknown>>;
    const all = rows.map(rowToChannel);
    if (!allowedChannelIds || allowedChannelIds.length === 0) return all;
    const allowed = new Set(allowedChannelIds);
    return all.filter((c) => allowed.has(c.channelId) || (c.parentId !== undefined && allowed.has(c.parentId)));
  }

  getChannel(channelId: string): StoredChannel | undefined {
    const row = this.db
      .prepare("SELECT channel_id, guild_id, name, type, parent_id, updated_at FROM channels WHERE channel_id = ?")
      .get(channelId) as Record<string, unknown> | undefined;
    return row ? rowToChannel(row) : undefined;
  }

  resolveChannel(query: string, allowedChannelIds?: string[]): StoredChannel | undefined {
    const cleaned = query.trim().replace(/^#/, "");
    if (!cleaned) return undefined;
    const channels = this.listChannels(allowedChannelIds);
    const exactId = channels.find((c) => c.channelId === cleaned);
    if (exactId) return exactId;
    const exactName = channels.find((c) => c.name.toLowerCase() === cleaned.toLowerCase());
    return exactName;
  }

  insertMessage(msg: StoredMessage): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages
          (message_id, channel_id, thread_id, author_id, author_name, author_is_bot, content, reply_to_id, attachments_json, mentions_self, reply_to_self, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.messageId,
        msg.channelId,
        msg.threadId ?? null,
        msg.authorId,
        msg.authorName,
        msg.authorIsBot ? 1 : 0,
        msg.content,
        msg.replyToId ?? null,
        JSON.stringify(msg.attachments ?? []),
        msg.mentionsSelf ? 1 : 0,
        msg.replyToSelf ? 1 : 0,
        msg.createdAt,
      );
    return Number(res.changes) > 0;
  }

  getHistory(channelId: string, options: { limit?: number; beforeId?: string } = {}): StoredMessage[] {
    const limit = Math.max(1, Math.min(50, options.limit ?? 20));
    let rows: Array<Record<string, unknown>>;
    if (options.beforeId) {
      const anchor = this.db
        .prepare("SELECT created_at, message_id FROM messages WHERE message_id = ? AND channel_id = ?")
        .get(options.beforeId, channelId) as { created_at: number; message_id: string } | undefined;
      if (anchor) {
        rows = this.db
          .prepare(
            `SELECT * FROM messages
             WHERE channel_id = ? AND (created_at < ? OR (created_at = ? AND message_id < ?))
             ORDER BY created_at DESC, message_id DESC LIMIT ?`,
          )
          .all(channelId, anchor.created_at, anchor.created_at, anchor.message_id, limit) as Array<Record<string, unknown>>;
      } else {
        rows = [];
      }
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE channel_id = ?
           ORDER BY created_at DESC, message_id DESC LIMIT ?`,
        )
        .all(channelId, limit) as Array<Record<string, unknown>>;
    }
    return rows.map(rowToMessage).reverse();
  }

  resolveBox(sessionId: string, previousSessionId?: string): string {
    return this.tx(() => {
      const existing = this.db
        .prepare("SELECT box_id FROM session_aliases WHERE session_id = ?")
        .get(sessionId) as { box_id: string } | undefined;
      if (existing) return existing.box_id;

      let inheritedBox: string | undefined;
      if (previousSessionId) {
        const parent = this.db
          .prepare("SELECT box_id FROM session_aliases WHERE session_id = ?")
          .get(previousSessionId) as { box_id: string } | undefined;
        inheritedBox = parent?.box_id;
      }

      const boxId = inheritedBox ?? sessionId;
      this.db.prepare("INSERT INTO session_aliases (session_id, box_id) VALUES (?, ?)").run(sessionId, boxId);
      if (inheritedBox) {
        this.db
          .prepare("UPDATE session_bindings SET current_session_id = ?, updated_at = ? WHERE box_id = ?")
          .run(sessionId, Date.now(), boxId);
      }
      return boxId;
    });
  }

  getSessionBinding(boxId: string): SessionBinding | undefined {
    const row = this.db
      .prepare(
        "SELECT box_id, current_session_id, enabled, mode, allowed_kinds_json, consecutive_bot_turns, channels_json, default_channel_id, updated_at FROM session_bindings WHERE box_id = ?",
      )
      .get(boxId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      boxId: String(row.box_id),
      currentSessionId: String(row.current_session_id),
      enabled: Number(row.enabled) === 1,
      mode: normalizeSessionMode(row.mode, DEFAULT_SESSION_MODE),
      allowedKinds: normalizeMessageKinds(parseStringArray(row.allowed_kinds_json)),
      consecutiveBotTurns: Math.max(0, Number(row.consecutive_bot_turns ?? 0) || 0),
      channelIds: parseStringArray(row.channels_json),
      defaultChannelId: row.default_channel_id ? String(row.default_channel_id) : undefined,
      updatedAt: Number(row.updated_at),
    };
  }

  setSessionBinding(
    boxId: string,
    sessionId: string,
    state: {
      enabled: boolean;
      channelIds: string[];
      defaultChannelId?: string;
      mode?: DiscordSessionMode;
      allowedKinds?: DiscordMessageKind[];
      consecutiveBotTurns?: number;
    },
  ): SessionBinding {
    const now = Date.now();
    const existing = this.getSessionBinding(boxId);
    const deduped = [...new Set(state.channelIds)];
    const defaultCh = state.defaultChannelId && deduped.includes(state.defaultChannelId)
      ? state.defaultChannelId
      : deduped[0];
    const mode = normalizeSessionMode(state.mode ?? existing?.mode, DEFAULT_SESSION_MODE);
    const allowedKinds = state.allowedKinds
      ? normalizeMessageKinds(state.allowedKinds)
      : existing?.allowedKinds ?? [...DEFAULT_ALLOWED_KINDS];
    const consecutiveBotTurns = Math.max(
      0,
      state.consecutiveBotTurns !== undefined ? state.consecutiveBotTurns : existing?.consecutiveBotTurns ?? 0,
    );
    this.db
      .prepare(
        `INSERT INTO session_bindings (box_id, current_session_id, enabled, mode, allowed_kinds_json, consecutive_bot_turns, channels_json, default_channel_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(box_id) DO UPDATE SET
           current_session_id = excluded.current_session_id,
           enabled = excluded.enabled,
           mode = excluded.mode,
           allowed_kinds_json = excluded.allowed_kinds_json,
           consecutive_bot_turns = excluded.consecutive_bot_turns,
           channels_json = excluded.channels_json,
           default_channel_id = excluded.default_channel_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        boxId,
        sessionId,
        state.enabled ? 1 : 0,
        mode,
        JSON.stringify(allowedKinds),
        consecutiveBotTurns,
        JSON.stringify(deduped),
        defaultCh ?? null,
        now,
      );
    return {
      boxId,
      currentSessionId: sessionId,
      enabled: state.enabled,
      mode,
      allowedKinds,
      consecutiveBotTurns,
      channelIds: deduped,
      defaultChannelId: defaultCh,
      updatedAt: now,
    };
  }

  setConsecutiveBotTurns(boxId: string, count: number): void {
    this.db
      .prepare("UPDATE session_bindings SET consecutive_bot_turns = ?, updated_at = ? WHERE box_id = ?")
      .run(Math.max(0, Math.floor(count)), Date.now(), boxId);
  }

  /**
   * Initializes cursors for newly authorized channels.
   * - Explicit backfillCount > 0: position cursor just before the last N messages in the channel.
   * - Explicit backfillCount === 0: position cursor at max(now, latest message across channel & child threads)
   *   so no historical parent or child-thread messages leak as unread.
   * - Default (backfillCount === undefined): if lookbackMs > 0, position cursor at (now - lookbackMs) so
   *   recent messages within the lookback window (parent + child threads) are included; preserves existing
   *   cursor if the channel was already initialized for this box.
   */
  initCursors(
    boxId: string,
    channelIds: string[],
    options: number | { backfillCount?: number; lookbackMs?: number } = {},
  ): void {
    const explicitBackfill = typeof options === "number" ? options : options.backfillCount;
    const lookbackMs =
      typeof options === "object" && typeof options.lookbackMs === "number" && options.lookbackMs > 0
        ? options.lookbackMs
        : 0;
    const now = Date.now();
    this.tx(() => {
      for (const chId of channelIds) {
        const existing = this.db
          .prepare("SELECT 1 FROM cursors WHERE box_id = ? AND channel_id = ?")
          .get(boxId, chId);
        if (existing && explicitBackfill === undefined) continue;

        let cursorTs = now;
        let cursorId = "";
        if (explicitBackfill !== undefined && explicitBackfill > 0) {
          const latestRows = this.db
            .prepare(
              "SELECT created_at, message_id FROM messages WHERE channel_id = ? ORDER BY created_at DESC, message_id DESC LIMIT ?",
            )
            .all(chId, explicitBackfill + 1) as Array<{ created_at: number; message_id: string }>;
          if (latestRows.length > explicitBackfill) {
            const anchor = latestRows[explicitBackfill]!;
            cursorTs = anchor.created_at;
            cursorId = anchor.message_id;
          } else {
            cursorTs = 0;
            cursorId = "";
          }
        } else if (explicitBackfill === undefined && lookbackMs > 0) {
          cursorTs = Math.max(0, now - lookbackMs);
          cursorId = "";
        } else {
          const scopeIds = this.expandWithChildThreads([chId]);
          const placeholders = scopeIds.map(() => "?").join(", ");
          const latest = this.db
            .prepare(
              `SELECT created_at, message_id FROM messages
               WHERE channel_id IN (${placeholders})
               ORDER BY created_at DESC, message_id DESC LIMIT 1`,
            )
            .get(...scopeIds) as { created_at: number; message_id: string } | undefined;
          if (latest && latest.created_at >= now) {
            cursorTs = latest.created_at;
            cursorId = latest.message_id;
          } else {
            cursorTs = now;
            cursorId = "";
          }
        }

        this.db
          .prepare(
            `INSERT INTO cursors (box_id, channel_id, last_presented_ts, last_presented_id)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(box_id, channel_id) DO UPDATE SET
               last_presented_ts = excluded.last_presented_ts,
               last_presented_id = excluded.last_presented_id`,
          )
          .run(boxId, chId, cursorTs, cursorId);
      }
    });
  }

  /**
   * Returns unread messages across bound channels (including any child threads under bound channels)
   * without advancing cursors.
   */
  peekUnread(boxId: string, boundChannelIds: string[]): StoredMessage[] {
    if (boundChannelIds.length === 0) return [];
    const targetIds = this.expandWithChildThreads(boundChannelIds);
    const out: StoredMessage[] = [];
    for (const chId of targetIds) {
      const cursor = this.getCursor(boxId, chId);
      const rows = this.db
        .prepare(
          `SELECT * FROM messages
           WHERE channel_id = ?
             AND (created_at > ? OR (created_at = ? AND message_id > ?))
           ORDER BY created_at ASC, message_id ASC`,
        )
        .all(chId, cursor.ts, cursor.ts, cursor.id) as Array<Record<string, unknown>>;
      for (const row of rows) {
        out.push(rowToMessage(row));
      }
    }
    return out.sort((a, b) =>
      a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.messageId.localeCompare(b.messageId),
    );
  }

  countUnread(boxId: string, boundChannelIds: string[]): number {
    return this.peekUnread(boxId, boundChannelIds).length;
  }

  advanceCursors(boxId: string, watermarks: Record<string, CursorWatermark>): void {
    this.tx(() => {
      for (const [channelId, wm] of Object.entries(watermarks)) {
        const cur = this.db
          .prepare("SELECT last_presented_ts, last_presented_id FROM cursors WHERE box_id = ? AND channel_id = ?")
          .get(boxId, channelId) as { last_presented_ts: number; last_presented_id: string } | undefined;
        if (
          cur &&
          (wm.ts < cur.last_presented_ts ||
            (wm.ts === cur.last_presented_ts && wm.id <= cur.last_presented_id))
        ) {
          continue;
        }
        this.db
          .prepare(
            `INSERT INTO cursors (box_id, channel_id, last_presented_ts, last_presented_id)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(box_id, channel_id) DO UPDATE SET
               last_presented_ts = excluded.last_presented_ts,
               last_presented_id = excluded.last_presented_id`,
          )
          .run(boxId, channelId, wm.ts, wm.id);
      }
    });
  }

  isChannelAuthorizedForBinding(channelId: string, boundChannelIds: string[]): boolean {
    if (boundChannelIds.includes(channelId)) return true;
    const ch = this.getChannel(channelId);
    return Boolean(ch?.parentId && boundChannelIds.includes(ch.parentId));
  }

  expandWithChildThreads(boundChannelIds: string[]): string[] {
    const result = new Set(boundChannelIds);
    const allChannels = this.listChannels();
    for (const ch of allChannels) {
      if (ch.parentId && result.has(ch.parentId)) {
        result.add(ch.channelId);
      }
    }
    return [...result];
  }

  pruneOldMessages(retentionDays: number): number {
    const cutoff = Date.now() - Math.max(1, retentionDays) * 86_400_000;
    const res = this.db.prepare("DELETE FROM messages WHERE created_at < ?").run(cutoff);
    this.db.prepare("DELETE FROM self_sent_messages WHERE created_at < ?").run(cutoff);
    return Number(res.changes);
  }

  private getCursor(boxId: string, channelId: string): CursorWatermark {
    const row = this.db
      .prepare("SELECT last_presented_ts, last_presented_id FROM cursors WHERE box_id = ? AND channel_id = ?")
      .get(boxId, channelId) as { last_presented_ts: number; last_presented_id: string } | undefined;
    if (row) return { ts: row.last_presented_ts, id: row.last_presented_id };
    // For a newly created child thread under a bound channel, inherit parent cursor if present, else 0.
    const ch = this.getChannel(channelId);
    if (ch?.parentId) {
      const parentRow = this.db
        .prepare("SELECT last_presented_ts, last_presented_id FROM cursors WHERE box_id = ? AND channel_id = ?")
        .get(boxId, ch.parentId) as { last_presented_ts: number; last_presented_id: string } | undefined;
      if (parentRow) return { ts: parentRow.last_presented_ts, id: parentRow.last_presented_id };
    }
    return { ts: 0, id: "" };
  }
}

function rowToChannel(row: Record<string, unknown>): StoredChannel {
  const rawType = String(row.type);
  const type = rawType === "text" || rawType === "thread" ? rawType : "other";
  return {
    channelId: String(row.channel_id),
    guildId: String(row.guild_id),
    name: String(row.name),
    type,
    parentId: row.parent_id ? String(row.parent_id) : undefined,
    updatedAt: Number(row.updated_at),
  };
}

function rowToMessage(row: Record<string, unknown>): StoredMessage {
  let attachments: StoredAttachment[] = [];
  try {
    const parsed = JSON.parse(String(row.attachments_json ?? "[]"));
    if (Array.isArray(parsed)) attachments = parsed as StoredAttachment[];
  } catch {
    attachments = [];
  }
  return {
    messageId: String(row.message_id),
    channelId: String(row.channel_id),
    threadId: row.thread_id ? String(row.thread_id) : undefined,
    authorId: String(row.author_id),
    authorName: String(row.author_name),
    authorIsBot: Number(row.author_is_bot) === 1,
    content: String(row.content),
    replyToId: row.reply_to_id ? String(row.reply_to_id) : undefined,
    attachments,
    mentionsSelf: Number(row.mentions_self ?? 0) === 1,
    replyToSelf: Number(row.reply_to_self ?? 0) === 1,
    createdAt: Number(row.created_at),
  };
}

function parseStringArray(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
