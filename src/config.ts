// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface DiscordConfig {
  botToken: string;
  guildIds?: string[];
  allowedChannelIds?: string[];
  defaultChannelId?: string;
  proxyUrl?: string;
  retentionDays?: number;
  maxInjectMessages?: number;
  maxInjectBytes?: number;
  defaultLookbackMinutes?: number;
}

export const DEFAULT_RETENTION_DAYS = 14;
export const DEFAULT_MAX_INJECT_MESSAGES = 25;
export const DEFAULT_MAX_INJECT_BYTES = 10_240;
export const DEFAULT_LOOKBACK_MINUTES = 60;

export function resolveBaseDir(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (override) return override;
  if (env.PI_DISCORD_HOME && env.PI_DISCORD_HOME.trim()) {
    return env.PI_DISCORD_HOME.trim();
  }
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  return join(agentDir, "pi-discord");
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.getuid) {
    chmodSync(dir, 0o700);
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
      throw new Error(`Unsafe pi-discord directory permissions: ${dir}`);
    }
  }
}

export function configPath(baseDir: string): string {
  return join(baseDir, "config.json");
}

export function loadConfig(baseDir: string): DiscordConfig | undefined {
  const file = configPath(baseDir);
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, "utf8").trim();
  if (!raw) return undefined;
  const parsed = JSON.parse(raw) as Partial<DiscordConfig>;
  if (!parsed || typeof parsed !== "object" || typeof parsed.botToken !== "string" || !parsed.botToken.trim()) {
    return undefined;
  }
  return {
    botToken: parsed.botToken.trim(),
    guildIds: normalizeStringArray(parsed.guildIds),
    allowedChannelIds: normalizeStringArray(parsed.allowedChannelIds),
    defaultChannelId: typeof parsed.defaultChannelId === "string" && parsed.defaultChannelId.trim()
      ? parsed.defaultChannelId.trim()
      : undefined,
    proxyUrl: typeof parsed.proxyUrl === "string" && parsed.proxyUrl.trim() ? parsed.proxyUrl.trim() : undefined,
    retentionDays: positiveInt(parsed.retentionDays, DEFAULT_RETENTION_DAYS),
    maxInjectMessages: positiveInt(parsed.maxInjectMessages, DEFAULT_MAX_INJECT_MESSAGES),
    maxInjectBytes: positiveInt(parsed.maxInjectBytes, DEFAULT_MAX_INJECT_BYTES),
    defaultLookbackMinutes: nonNegativeInt(parsed.defaultLookbackMinutes, DEFAULT_LOOKBACK_MINUTES),
  };
}

export function saveConfig(baseDir: string, config: DiscordConfig): void {
  ensurePrivateDir(baseDir);
  const file = configPath(baseDir);
  const sanitized: DiscordConfig = {
    botToken: config.botToken.trim(),
    ...(config.guildIds?.length ? { guildIds: normalizeStringArray(config.guildIds) } : {}),
    ...(config.allowedChannelIds?.length ? { allowedChannelIds: normalizeStringArray(config.allowedChannelIds) } : {}),
    ...(config.defaultChannelId?.trim() ? { defaultChannelId: config.defaultChannelId.trim() } : {}),
    ...(config.proxyUrl?.trim() ? { proxyUrl: config.proxyUrl.trim() } : {}),
    retentionDays: positiveInt(config.retentionDays, DEFAULT_RETENTION_DAYS),
    maxInjectMessages: positiveInt(config.maxInjectMessages, DEFAULT_MAX_INJECT_MESSAGES),
    maxInjectBytes: positiveInt(config.maxInjectBytes, DEFAULT_MAX_INJECT_BYTES),
    defaultLookbackMinutes: nonNegativeInt(config.defaultLookbackMinutes, DEFAULT_LOOKBACK_MINUTES),
  };
  writeFileSync(file, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600, encoding: "utf8" });
  if (process.getuid) {
    chmodSync(file, 0o600);
  }
}

export function resolveProxyUrl(config?: DiscordConfig, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (config?.proxyUrl) return config.proxyUrl;
  const candidate = env.PI_DISCORD_PROXY || env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy;
  return candidate?.trim() || undefined;
}

function normalizeStringArray(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const cleaned = [...new Set(input.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))];
  return cleaned.length > 0 ? cleaned : undefined;
}

function positiveInt(input: unknown, fallback: number): number {
  return typeof input === "number" && Number.isInteger(input) && input > 0 ? input : fallback;
}

function nonNegativeInt(input: unknown, fallback: number): number {
  return typeof input === "number" && Number.isInteger(input) && input >= 0 ? input : fallback;
}
