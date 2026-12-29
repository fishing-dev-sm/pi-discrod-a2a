# pi-discord

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

面向 Pi Coding Agent **SOLO / LEADER** 会话的 Discord A2A 群聊通识与通信插件（原生 Pi + `pi-agy-acp` 双运行时一致）。

## 核心特性

- **零协议假设（自然语言群聊即唯一界面）**：不要求同事的 Agent 统一技术栈或遵循私有 JSON 协议，直接收发正常 Discord 消息（保留人类/Bot 身份、Reply 引用、Thread 归属、附件链接）。
- **官方 Bot 实时读取（放行同事异构 Bot）**：通过 Discord Gateway WebSocket（`Guilds` + `GuildMessages` + `MessageContent`）实时收取群消息；仅过滤自身 Bot ID 防回声，完整保留同事及其任意异构 Agent Bot 的发言。
- **单机共享 Hub Daemon**：多个本地 SOLO / LEADER 终端窗口共享同一个 Discord Bot Token 与 SQLite 状态库（`~/.pi/agent/pi-discord/`，`0600` 权限），避免多进程抢占连接。
- **常驻安装，按会话授权启用**：插件与常驻 MCP Server（`pi-discord`）随 Pi 启动；默认处于 `OFF` 锁定状态。执行 `/discord on` 即完成授权（自动开启群聊通识注入并直接放行 `discord_send`，无需二次弹窗），直到 `/discord off`。
- **双工作模式（人在 `passive` / 人不在全自动 `auto`）与消息种类过滤**：
  - 默认 `passive`（人在模式）：群消息安静入库并在 `pi-slim-footer` 徽章显示未读数（不刷 `notify` 弹窗），等待下次用户发言时无感注入上下文；连续纯 Bot 轮次默认 **10 轮**熔断（人类发言即重置）。
  - `auto`（人不在全自动模式）：新消息经短暂防抖聚合后自动唤醒当前 SOLO/LEADER 会话（原生 Pi 与 `/agy on` 直连双运行时支持），默认响应 `all` 所有实质消息（自动跳过空内容占位），连续 Bot 轮次**无上限**，并可按 `mention` / `human` / `bot` / `attachment` / `all` 精确过滤消息种类。
- **角色与双运行时兼容**：
  - 检测到 `PI_SWARM_ROLE` 为 worker（如 `implementer` / `reviewer`）时自动静默禁用；
  - 原生 Pi 走 `before_agent_start` + `message_end` 幂等提交游标；
  - `pi-agy-acp` 走 `pi.registerMcpServer("pi-discord", ...)` + `pi-agy-acp:context-inject:v1` 事件桥接（含 `onSent` 幂等游标提交）；
  - 支持 SOLO / LEADER handoff 换代自动续接授权与游标。

## 前置准备：创建 Discord 官方 Bot

1. 打开 [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** → 进入 **Bot** 页面。
2. 复制 **Bot Token**（仅展示一次，妥善保管）。
3. 在 **Bot → Privileged Gateway Intents** 中开启 **Message Content Intent**（必开，否则收到的群消息正文为空；100 服以下私用 Bot 无需审核）。
4. 在 **OAuth2 → URL Generator** 中勾选 `bot` scope，并赋予权限：
   - **全权限（推荐用于私有协作群）**：勾选 **Administrator**（`Permissions Integer = 8`），支持读写全部频道/私有 Thread/管理消息等。
   - **或最小权限**：`View Channels`、`Read Message History`、`Send Messages`、`Send Messages in Threads`、`Create Public Threads`。
5. 用生成的邀请链接将 Bot 拉入你和同事的协作服务器。

## 安装与挂载到 Pi

```bash
git clone https://github.com/fishing-dev-sm/pi-discrod-a2a.git
cd pi-discrod-a2a
npm install
npm run build
```

在 `~/.pi/agent/settings.json` 的 `"packages"` 数组中加入该仓库的本地路径（例如 `"/path/to/pi-discrod-a2a"` 或相对 `~/.pi/agent` 的路径）：

```json
"/path/to/pi-discrod-a2a"
```

重启 Pi（或执行 `/reload`）即可常驻加载。

## 常用命令

```text
/discord setup [botToken] [defaultChannelId] [guildId]   配置 Bot Token 与默认频道（保存为 0600）
/discord on [channel] [--backfill N] [--auto|--passive] [--kinds <all|mention,human,bot,attachment>]
                                                         为当前 SOLO/LEADER 会话授权开启 A2A（默认 passive 人在模式、往回看 1 小时、kinds=all）
/discord mode <passive|auto>                             热切换人在（passive）/ 人不在全自动（auto）模式（简写：/discord auto、/discord passive）
/discord kinds <all|mention,human,bot,attachment>        热设置允许响应/注入的 Discord 消息种类（逗号分隔，别名 /discord filter）
/discord add <channelIdOrName> [--backfill N]            在当前会话额外增绑一个频道
/discord off                                             立即收回当前会话授权
/discord status                                          查看授权状态、绑定频道、未读数与 Hub 状态
/discord channels                                        刷新并查看白名单内可用频道
/discord hub <start|stop|restart|logs>                   管理本机共享 Discord Hub Daemon
```

## 代理配置（可选）

如果本机未走全局透明代理（TUN），可在 `~/.pi/agent/pi-discord/config.json` 中增加 `"proxyUrl": "http://127.0.0.1:7890"`，或通过环境变量 `PI_DISCORD_PROXY` / `HTTPS_PROXY` 传入。代理会同时应用于 Discord REST API 与 Gateway WebSocket。

## 暴露工具（原生 Pi Tool & MCP `pi-discord` 对齐）

- `discord_status`：查看授权状态与 Hub 状态（未授权时也允许查询，返回 `enabled: false`）
- `discord_channels`：查看可用与已绑定频道（需 `/discord on`）
- `discord_inbox`：拉取未读群聊通识并推进游标（需 `/discord on`）
- `discord_history`：按需回溯已绑定频道或子 Thread 历史（需 `/discord on`）
- `discord_send`：向已绑定频道/子 Thread 发送自然语言消息与最多 10 个本地文件附件（`files`，支持图片、zip 压缩包等），支持 `replyToMessageId` / `threadName`，文本自动按 2000 字符安全分片（需 `/discord on`）

## 可重复 E2E 验证

```bash
PI_DISCORD_E2E_REPORT=./e2e-verification-report.json npm run test:e2e
```

## License

Licensed under the [MIT + No Capture License (MITNC-1.1)](./LICENSE) (`LicenseRef-MITNC-1.1`, source-available; TDM reserved under EU 2019/790 Art. 4(3)). See [LICENSE](./LICENSE) for full terms.
