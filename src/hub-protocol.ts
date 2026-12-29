// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { join } from "node:path";

export function hubSocketPath(baseDir: string): string {
  return join(baseDir, "hub.sock");
}

export function hubPidPath(baseDir: string): string {
  return join(baseDir, "hub.pid");
}

export function hubLogPath(baseDir: string): string {
  return join(baseDir, "hub.log");
}

export interface HubRpcRequest {
  id: string;
  method: "ping" | "status" | "channels" | "sync_history" | "send" | "shutdown";
  params?: Record<string, unknown>;
}

export interface HubRpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface HubStatusResult {
  connected: boolean;
  pid: number;
  botId?: string;
  botTag?: string;
  warnings: string[];
  startedAt: number;
}
