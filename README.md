# dsh-channel

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的 IM 通道与机器人工具集，两个可独立安装的 Bundle：

- **微信通道**（`dsh-weixin`）：官方 **Bots** 页的 `weixin` 平台，支持扫码登录、收发文本/图片/文件、会话托管与自动应答兜底。
- **Claw tools**（`dsh-channel-claw`）：机器人增强工具集，含管理员/普通用户两套 Agent 预设与角色路由、带最新发送者 uid 的侧栏会话标题、空闲自动压缩、按机器人思考强度、扩展聊天命令（`/help` `/status` `/context` `/whoami` `/effort`）与权限配置、会话一键清除，自带配置页；不修改原生 Bots 页与 IM 命令插件。

飞书平台由官方 `@deepseek-ai/dsh-im-bundle` 提供；本仓库不实现飞书，也不依赖 OpenClaw。

## 包

| 包 | 说明 |
|---|---|
| [`packages/im-adapter-weixin`](packages/im-adapter-weixin) | iLink 协议适配器：长轮询、发送、媒体 CDN、编解码、`text` 模式、状态持久化 |
| [`packages/im-connector-weixin`](packages/im-connector-weixin) | 注册官方 `weixin` 平台：扫码 provision、就绪检查、回答 renderer |
| [`packages/dsh-weixin`](packages/dsh-weixin) | 微信通道 Bundle（只插入 `im-connector-weixin` 行） |
| [`packages/dsh-channel-claw`](packages/dsh-channel-claw) | Claw tools Bundle（角色预设、会话标题、空闲压缩、命令/权限、会话清除） |

## 安装

前置：DSH `0.3.0-rc.1`（web profile）及官方 `@deepseek-ai/dsh-im-bundle`。

```sh
# 两个 Bundle 互相独立，可只装其中一个
dsh plugin --profile web add /path/to/dsh-channel/packages/dsh-weixin
dsh plugin --profile web add /path/to/dsh-channel/packages/dsh-channel-claw
# 或在 Web GUI 的 Plugins → Add plugin 分别选择两个目录
```

## 使用

- **微信机器人**：Bots → Add bot → 选 `weixin` → 扫码确认 → Edit 里选回答 Agent → 微信内发消息。详见 [docs/WEIXIN.md](docs/WEIXIN.md)。
- **Claw tools**：Plugins → Claw tools → configure，包含 **Agent 预设**、**思考强度**、**机器人会话**、**命令与权限**、**空闲压缩** 五个页签；保存即生效，不触碰普通 Web 会话。
- **侧栏会话标题**：按「机器人 + 角色 + 最新发送者 uid」命名（如 `管理员 · o9cq_fake_user@im.wechat · 羊副市长-Wechat`），手动改名不覆盖，旧日志启动时自动补齐。
- **IM 聊天命令**：`/help`、`/status`、`/context`、`/whoami`、`/effort [级别|default]`、`/stop`、`/new`、`/clear`、`/compact`。`/context` 只读显示上下文窗口用量；只读命令所有人可用，特权命令可按管理员名单/按命令配置；角色会话里的 `/new`、`/clear`、`/stop`、`/status`、`/context`、`/compact` 只作用于发送者自己的角色会话。详见 [Claw tools 文档](packages/dsh-channel-claw/docs/DETAIL.md)。

## 开发

```sh
pnpm install
pnpm test            # 91 个离线用例
pnpm check           # 密钥扫描 + 无 OpenClaw 审计 + 测试
pnpm hooks:install   # 启用 .githooks/pre-commit
```

- 协作约定见 [AGENTS.md](AGENTS.md)；官方 DSH 开发 skill 位于 [`.dsh/skills/`](.dsh/skills)。

## 安全

- 仓库公开，**禁止提交任何真实凭据**：bot token、App Secret、API Key、Cookie 只存 DSH 凭据库或 `$DSH_HOME`。
- `.gitignore` 排除 `.env*`、凭据/密钥、`storages/`、`sessions/`、本地参考仓库与依赖目录；提交前钩子与 CI 会运行 `scripts/check-secrets.mjs`，`scripts/audit-no-openclaw.mjs` 负责审计无 OpenClaw 依赖。
