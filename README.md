# wanda-feishu

Minimal, local-first Feishu / Lark bridge adapter built on `wanda/core` using the official `@larksuiteoapi/node-sdk` WebSocket long-connection mode (no public webhook URL required).

基于 `wanda/core` 的最小化飞书（Feishu/Lark）适配器，使用官方 `@larksuiteoapi/node-sdk` 的 WebSocket 长连接模式（无需公网 Webhook）。

## Feishu Open Platform Setup / 飞书开放平台配置

1. Create an **Enterprise Self-Built App** (企业自建应用) on Feishu Open Platform (`open.feishu.cn`) or Lark Open Platform (`open.larksuite.com`).
2. Under **Permissions & Scopes** (权限管理), enable:
   - `im:message` / `im:message:send_as_bot` (send messages & cards)
   - `im:message.p2p_msg:readonly` (receive private chat messages)
   - `im:message.group_at_msg:readonly` (receive group @ messages, optional)
   - `im:resource` (download inbound images/files and upload outbound files)
3. Under **Events & Callbacks** (事件与回调):
   - Select **Use long connection to receive events** (使用长连接接收事件).
   - Subscribe to event: `im.message.receive_v1` (接收消息).
   - Under **Callback configuration** (回调配置), select **Use long connection** and subscribe to `card.action.trigger` (卡片回传交互).
4. Publish an app version so permissions and event subscriptions take effect.
5. Copy `App ID`, `App Secret`, and your own `open_id` (`ou_...`).

## Configuration / 环境变量

Copy `.env.example` to `.env` and fill in:

| Variable | Required | Description |
| --- | --- | --- |
| `FEISHU_APP_ID` | Yes | Feishu / Lark App ID |
| `FEISHU_APP_SECRET` | Yes | Feishu / Lark App Secret (immediately registered for secret redaction) |
| `FEISHU_ALLOWED_OPEN_IDS` | Yes | Comma-separated allowlist of authorized `open_id`s (fail-closed) |
| `FEISHU_DOMAIN` | No | `feishu` (default) or `lark` |
| `FEISHU_STATE_FILE` | No | Overrides `STATE_FILE` for this adapter |

Standard `wanda/core` variables (`AGENT_BACKEND`, `DEFAULT_CWD`, `KNOWLEDGE_ROOT`, `ALLOWED_CWD_ROOTS`, `BOT_LOCALE`, etc.) are also supported.

## Commands / 命令

In Feishu chat / 在飞书会话中支持：

- `/help` — Show available commands
- `/new [cwd]` — Start a new session (optionally switch cwd)
- `/cancel` — Cancel the current turn
- `/status` — Show session status, cwd, backend, and active mode/model
- `/mode [default|auto|plan]` — View or switch approval mode
- `/note <text>` — Zero-token quick capture to `KNOWLEDGE_ROOT` inbox
- `/history <query>` — Search plain-text archived history

## Run & Test / 启动与测试

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm start
```

For local development without building `dist/`:

```bash
pnpm dev
```
