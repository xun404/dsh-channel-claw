# dsh-channel

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的 IM 通道与机器人工具集：

- **微信通道**：`weixin` 平台组件，让机器人出现在官方 **Bots** 页（扫码登录、收发文本/图片/文件、会话托管、自动应答兜底）。
- **Claw tools**：与机器人协作的工具集，当前提供**空闲自动压缩上下文**（静默窗口后自动 `/compact`）与**按机器人设置模型思考强度**（Low / High / Max，原生 Bots 页零改动），带独立配置页；后续在此扩展更多机器人配置与工具。

飞书通道由官方 `@deepseek-ai/dsh-im-bundle` 提供，本仓库不重复实现。所有代码只依赖 DSH 官方服务，不依赖 OpenClaw。

## 包

| 包 | 说明 |
|---|---|
| [`packages/im-adapter-weixin`](packages/im-adapter-weixin) | iLink 协议适配器：长轮询、发送、媒体 CDN（AES-128-ECB）、消息编解码、`text` 模式、状态持久化 |
| [`packages/im-connector-weixin`](packages/im-connector-weixin) | 向官方 `ctx.imConnector` 注册 `weixin` 平台：扫码 provision、就绪检查、回答 renderer |
| [`packages/dsh-weixin`](packages/dsh-weixin) | 可安装 Bundle：只插入 `im-connector-weixin` 行（独立于 Claw tools） |
| [`packages/dsh-channel-claw`](packages/dsh-channel-claw) | 可安装 Bundle：**Claw tools**（空闲压缩 + 机器人思考强度），含自己的配置页（独立于微信通道） |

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

**Claw tools**：Plugins → Claw tools → `dsh-channel-claw` → configure，页面分两组：**压缩策略**（静默窗口分钟数 / 最小上下文压力 tokens）与**机器人模型（思考强度）**（按机器人选择模型声明的思考强度，留空跟随模型默认）。保存后立即生效（volatile，无需重启）；压缩对所有飞书/微信托管会话生效、不触碰普通 Web 会话；思考强度只作用于机器人 dispatcher 会话，原生 Bots 页保持原样。

## 开发与检查

```sh
pnpm install
pnpm test            # 24 个离线用例（假 iLink 后端 + 真实 Cordis 挂载）
pnpm check           # 密钥扫描 + 无 OpenClaw 审计 + 测试
pnpm hooks:install   # 启用 .githooks/pre-commit 密钥扫描
```

- 官方 DSH 开发 skill（`dsh-doc`、`dsh-upgrade-plugin`）已内置于 [`.dsh/skills/`](.dsh/skills)，刷新：`pnpm sync:dsh-skills --from "$DSH_INSTALL_DIR"`。
- 仓库约定与协作指南见 [AGENTS.md](AGENTS.md)；完整规划与实施记录见 [docs/PLAN.md](docs/PLAN.md)。

## 安全

- 仓库公开，**任何真实凭据都不能提交**：bot token、飞书 App Secret、API Key、Cookie 一律只存 DSH 凭据库或 `$DSH_HOME`，不进仓库。
- `.gitignore` 排除 `.env*`、凭据/密钥文件、`storages/`、`sessions/`、本地参考仓库与依赖目录。
- 提交前钩子（`.githooks/pre-commit`）与 CI 都会运行 `scripts/check-secrets.mjs`，按路径与高置信特征扫描；发现后直接阻断。
- 无 OpenClaw 依赖由 `scripts/audit-no-openclaw.mjs` 在 CI 中审计。
