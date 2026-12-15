# dsh-channel

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的 IM 通道与机器人工具集：

- **微信通道**：`weixin` 平台组件，让机器人出现在官方 **Bots** 页（扫码登录、收发文本/图片/文件、会话托管、自动应答兜底）。
- **Claw tools**：与机器人协作的工具集，当前提供**管理员 / 普通用户两套 Agent 预设与角色路由**（内置 `claw-admin` 与 `claw-user`，按发送者身份进入各自独立的会话与上下文）、**飞书 / 微信会话的侧栏标题**（按机器人 + 角色 + 最新发送者 uid 命名，避免侧栏显示「未命名」，手动改名不覆盖）、**空闲自动压缩上下文**（静默窗口后自动 `/compact`；只在真实会话活动后计时，可压缩历史不足时跳过）、**按机器人设置模型思考强度**（Low / High / Max）、**内建聊天命令扩展与权限配置**（`/help`、`/whoami`、`/context`、`/effort`，特权命令可限制为管理员）以及**机器人会话一键清除**（按会话 / 机器人 / 全部清除 dispatcher 会话，等同 `/new`），原生 Bots 页与 IM 命令插件零改动，带独立配置页；后续在此扩展更多机器人配置与工具。

飞书通道由官方 `@deepseek-ai/dsh-im-bundle` 提供，本仓库不重复实现。所有代码只依赖 DSH 官方服务，不依赖 OpenClaw。

## 包

| 包 | 说明 |
|---|---|
| [`packages/im-adapter-weixin`](packages/im-adapter-weixin) | iLink 协议适配器：长轮询、发送、媒体 CDN（AES-128-ECB）、消息编解码、`text` 模式、状态持久化 |
| [`packages/im-connector-weixin`](packages/im-connector-weixin) | 向官方 `ctx.imConnector` 注册 `weixin` 平台：扫码 provision、就绪检查、回答 renderer |
| [`packages/dsh-weixin`](packages/dsh-weixin) | 可安装 Bundle：只插入 `im-connector-weixin` 行（独立于 Claw tools） |
| [`packages/dsh-channel-claw`](packages/dsh-channel-claw) | 可安装 Bundle：**Claw tools**（Agent 角色预设 + 会话侧栏标题 + 空闲压缩 + 机器人思考强度 + 命令权限 + 会话一键清除），含自己的配置页（独立于微信通道） |

## 前置

- DSH `0.3.0-rc.1`（web profile）
- 官方 IM Bundle 已安装：`@deepseek-ai/dsh-im-bundle`（提供 IM Host、Bots 页、飞书平台）

## 安装

```sh
# 两个 Bundle 互相独立，可只装其中一个
dsh plugin --profile web add /path/to/dsh-channel/packages/dsh-weixin
dsh plugin --profile web add /path/to/dsh-channel/packages/dsh-channel-claw
# 或在 Web GUI 的 Plugins → Add plugin 分别选择两个目录
```

## 使用

**微信机器人**：Bots → Add bot → 选 `weixin` → 填 Name → Show QR code → 微信扫码确认 → 在 Edit 里选回答 Agent（未选 Agent 时只收不答）→ 微信内发消息。详见 [docs/WEIXIN.md](docs/WEIXIN.md)。

**Claw tools**：Plugins → Claw tools → `dsh-channel-claw` → configure，页面为页签式布局，五个页签：**Agent 预设**（为管理员 / 普通用户分别选择预设，默认 `claw-admin` / `claw-user`，也可选择“跟随 Bots 页”；管理员 = 机器人所有者 + 命令与权限中的管理员名单；两者各自使用独立会话与上下文）、**思考强度**（按机器人选择模型声明的思考强度，留空跟随模型默认）、**机器人会话**（按机器人分组列出默认 / 管理员 / 普通用户 dispatcher 会话，清除单个、整个机器人或全部会话，等同 `/new`，保留历史日志）、**命令与权限**（特权命令权限、管理员发送者 ID、按命令覆盖）、**空闲压缩**（静默窗口分钟数 / 最小可压缩历史 tokens；压缩生成的 checkpoint 不算新活动，可压缩历史不足时跳过）。使用 Plugins 详情页整列宽度（960px），行式对齐标签与控件，窄屏自动单列、页签可换行，支持键盘左右/Home/End 切换；保存后立即生效（volatile，无需重启）；压缩对所有飞书/微信托管会话生效、不触碰普通 Web 会话；思考强度作用于机器人的 dispatcher（含管理员/普通用户角色会话），原生 Bots 页保持原样。

侧栏会话标题：Claw tools 会为每个 IM 机器人会话补上可读标题并带上最新发送者 uid（如 `羊副市长-feishu · ou_fake_user`、`羊副市长-Wechat · o9cq_fake_user@im.wechat`、`管理员 · o9cq_fake_user@im.wechat · 羊副市长-Wechat`；角色会话把角色与 uid 放在前面，让窄侧栏也能看到 uid，完整标题在悬停卡片中显示）。同一角色会话有新的用户发言时 uid 会刷新；手动改名（`user` 标题）与自动标题（`provider`）不会被覆盖；旧的飞书/微信会话日志也会在启动后自动补齐。

聊天内可用命令：`/help`、`/status`、`/context`、`/whoami`、`/effort [级别|default]`、`/stop`、`/new`、`/clear`、`/compact`。`/context` 只读显示当前会话的上下文窗口用量、消息节点与空闲压缩的可压缩历史（Web / 桌面会话也可用全局 `/context`）。只读命令始终所有人可用；`/stop`、`/new`、`/clear`、`/compact` 与 `/effort <级别>` 可由管理员权限控制（默认与原生一致为所有人，机器人所有者自动视为管理员；**管理员名单同时决定谁能使用 `claw-admin` 预设**，只添加可信任的人）。启用角色预设后，`/whoami` 显示你的角色与生效预设，`/new`、`/clear`、`/stop`、`/status`、`/context`、`/compact` 只作用于发送者自己的角色会话（管理员与普通用户互不影响；`/new`、`/status`、`/context`、`/compact` 需在该角色会话的主聊天，`/stop` 任意已绑定聊天均可）。详见 [docs/WEIXIN.md](docs/WEIXIN.md) 与 Claw tools 的 [docs/DETAIL.md](packages/dsh-channel-claw/docs/DETAIL.md)。

## 开发与检查

```sh
pnpm install
pnpm test            # 90 个离线用例（假 iLink 后端 + 真实 Cordis 挂载）
pnpm check           # 密钥扫描 + 无 OpenClaw 审计 + 测试
pnpm hooks:install   # 启用 .githooks/pre-commit 密钥扫描
```

- 官方 DSH 开发 skill（`dsh-doc`、`dsh-upgrade-plugin`）已内置于 [`.dsh/skills/`](.dsh/skills)，刷新：`pnpm sync:dsh-skills --from "$DSH_INSTALL_DIR"`。
- 仓库约定与协作指南见 [AGENTS.md](AGENTS.md)。

## 安全

- 仓库公开，**任何真实凭据都不能提交**：bot token、飞书 App Secret、API Key、Cookie 一律只存 DSH 凭据库或 `$DSH_HOME`，不进仓库。
- `.gitignore` 排除 `.env*`、凭据/密钥文件、`storages/`、`sessions/`、本地参考仓库与依赖目录。
- 提交前钩子（`.githooks/pre-commit`）与 CI 都会运行 `scripts/check-secrets.mjs`，按路径与高置信特征扫描；发现后直接阻断。
- 无 OpenClaw 依赖由 `scripts/audit-no-openclaw.mjs` 在 CI 中审计。
