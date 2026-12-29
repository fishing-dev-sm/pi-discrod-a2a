// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

export interface RegisteredToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
}

export interface RegisteredTool {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    update?: unknown,
    ctx?: ExtensionContext,
  ) => Promise<RegisteredToolResult> | RegisteredToolResult;
}

export interface RegisteredMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
  description?: string;
}

export interface SessionManagerLike {
  getSessionId: () => string;
  getSessionFile?: () => string | undefined;
  getSessionName?: () => string | undefined;
  getBranch: () => Array<{
    type?: string;
    customType?: string;
    details?: Record<string, unknown>;
  }>;
}

export interface ExtensionUiLike {
  notify: (message: string, level?: "info" | "warning" | "error") => void;
  setStatus?: (key: string, text: string | undefined) => void;
  select?: (title: string, items: string[]) => Promise<string | undefined>;
  input?: (title: string, placeholder?: string) => Promise<string | undefined>;
}

export interface ExtensionContext {
  cwd: string;
  hasUI: boolean;
  mode?: string;
  sessionManager: SessionManagerLike;
  ui: ExtensionUiLike;
}

export interface ExtensionCommandDefinition {
  description: string;
  getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
  handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

export interface ExtensionEventsBus {
  on: (event: string, handler: (payload: unknown) => void) => void;
  emit: (event: string, payload: unknown) => void;
}

export interface ExtensionAPI {
  registerTool: (tool: RegisteredTool) => void;
  registerCommand: (name: string, definition: ExtensionCommandDefinition) => void;
  registerMcpServer?: (name: string, config: RegisteredMcpServer) => void;
  unregisterMcpServer?: (name: string) => void;
  sendMessage?: (
    message: { customType: string; content: string; display?: boolean; details?: unknown },
    options?: { deliverAs?: "followUp" | "steer"; triggerTurn?: boolean },
  ) => void;
  on: (event: string, handler: (...args: any[]) => any) => void;
  events?: ExtensionEventsBus;
}
