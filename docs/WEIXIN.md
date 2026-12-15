# 微信通道（Weixin channel）

本仓库自研的 `weixin` 平台组件，接入官方 IM 子系统（`@deepseek-ai/dsh-im` + `im-connector` + `im-core`），在官方 **Bots** 页扫码创建机器人、托管会话并由 Agent 回复。

## 消息流

```
微信用户 ⇄ iLink(getupdates/sendmessage) ⇄ WeixinBot(adapter) ⇄ satori/im-core ⇄ dsh-im
      ⇄ im-connector 的准入规则 ⇄ dispatcher 会话 ⇄ Agent（用 im_reply / im_send / im_send_file 回复）
```

## 安装与创建机器人

前置：profile 已安装官方 `@deepseek-ai/dsh-im-bundle@0.3.0-rc.1`（提供 IM Host、Bots 页与飞书平台），并已安装本仓库的 `packages/dsh-weixin`（见根 README）。安装后 Plugins 页出现「微信通道」，侧边栏 **Bots** 页的 Add bot 平台列表出现 **Weixin**。

1. **Bots → Add bot** → 选 `Weixin` → 填名称 →（可选）选回答 Agent（preset / model / 工作目录）。
2. 连接方式选 **Scan QR code**：页面显示微信登录二维码，手机微信扫码并在手机上确认。也可选 **Use existing credentials**，填入已有的 `ilink_bot_id`（App ID）与 bot token（Secret）。
3. 创建后点 **Check setup** 确认 token 有效（`ready`）。
4. 在微信里给机器人发消息；Agent 通过 `im_reply` / `im_send` / `im_send_file` 回答。
5. 聊天内可用 `/help`、`/status`、`/context`、`/whoami`、`/effort [级别|default]`、`/new`、`/clear`、`/stop`、`/compact`。其中 `/whoami`、`/context`、`/effort`（设置/恢复）与增强版 `/help` 由 Claw tools 提供；`/context` 只读显示当前会话的上下文窗口用量、消息节点与空闲压缩的可压缩历史；特权命令权限、管理员名单与按命令覆盖在 **Plugins → Claw tools → 命令与权限** 配置（默认与原生一致为所有人可执行，机器人所有者自动视为管理员）。
6. 角色 Agent 预设（Claw tools 默认启用）：管理员（所有者 + 管理员名单）进入 `claw-admin` 预设的独立会话，普通用户进入 `claw-user` 预设的独立会话；可在 **Plugins → Claw tools → Agent 预设** 为每个机器人分别改选其它预设或“跟随 Bots 页”。`/whoami` 会显示当前角色与生效预设，`/new`、`/clear`、`/stop`、`/status`、`/context`、`/compact` 只作用于发送者自己的角色会话（`/new`、`/status`、`/context`、`/compact` 需在主聊天，`/stop` 任意已绑定聊天均可）。管理员名单同时决定谁获得 `claw-admin`（shell/文件/子代理）工具，请只添加可信任的人。
7. 空闲自动压缩（Claw tools 默认启用）：IM 托管会话静默 30 分钟（可配置）后自动在会话内执行 `/compact`，让下一条消息从更短、可缓存的上下文开始；只有真实消息/回合会重新计时，压缩生成的 checkpoint 与 runtime-context 快照不算新活动；可压缩历史（去掉系统提示与最后保留节点后的会话内容）低于 8000 tokens（可配置）时不压缩。压缩失败（如摘要没有变小、模型流超时）只记录告警，不立即重试；下一条真实消息或手动 `/compact` 会再次触发。
8. 侧栏会话标题：Claw tools 会为飞书/微信会话补上可读标题与最新发送者 uid（默认会话如 `羊副市长-Wechat · o9cq_fake_user@im.wechat`；角色会话如 `管理员 · o9cq_fake_user@im.wechat · 羊副市长-Wechat`、`普通用户 · o9cq_fake_user@im.wechat · 羊副市长-Wechat`，角色与 uid 在前，窄侧栏也能看到 uid，完整标题见悬停卡片）。同一角色会话换人发言时 uid 会刷新；手动改名不会被覆盖；旧的会话日志在插件启动后自动补齐，新会话在首次打开时命名。

> 机器人只有在 Bots 页配置了回答 Agent（dispatcher）后才会回答；只收不答通常是这里没配。
>
> **Only me** 准入使用扫码人的 `ilink_user_id`；若发现只收不答，可在 Edit 里改为 **Everyone** 或核对准入名单。

## 行为与限制

- 每个机器人一条 `getupdates` 长轮询；断线指数退避重连，成功轮询后状态为 `online`。
- 入站：文本、图片、文件、语音、视频、引用摘要；图片/文件可由 Agent 用 `im_read_image` / `im_read_file` 读取。
- 出站：纯文本 + 每个媒体一条消息；微信不支持编辑已发消息，所以回答是完成态消息，不是流式。
- **自动应答兜底**：Weixin 会话的 `output` 指向本插件的 `weixin-answer` renderer。Agent 正常调用 `im_reply`/`im_send` 时不会再重复发送；如果模型只在回复里写了答案、漏调发送工具，这一轮结束时 renderer 会把最终文本自动发到聊天，避免“没有回复”。Claw tools 的角色会话会沿用既有原生会话的 `weixin-answer` 输出；若机器人从未建立原生会话，则使用 Claw 自带的最终回复兜底（`claw-role-answer`），同样避免漏回。
- **断点恢复**：`get_updates_buf` 游标和每个会话的 `context_token` 持久化在 `$DSH_HOME/storages/weixin_channel.json`（`weixin_channel` 域），重启后从原游标继续，不会重放或漏消息；token 失效时会清空该状态。
- **输入中提示**：收到消息后尽力发送微信 typing 状态，回答发出后取消；平台不支持 typing ticket 时静默跳过。
- token 失效（`errcode -14`）时机器人停止，Bots 页可感知；用 **Replace secret** 重新扫码恢复。
- 单进程独占 `$DSH_HOME`（官方 IM 限制）：不要同时运行两个 DSH 进程使用同一份数据。
- 媒体使用 AES-128-ECB 加密上传/下载；单个媒体默认上限 10 MiB。
- 角色 Agent 预设、侧栏会话标题、空闲自动压缩、机器人思考强度、命令权限与“机器人会话一键清除”属于独立的 Claw tools Bundle（见 [packages/dsh-channel-claw/docs/DETAIL.md](../packages/dsh-channel-claw/docs/DETAIL.md)），飞书/微信托管会话都生效，微信通道本身不依赖它。会话清除可在 **Plugins → Claw tools → 机器人会话** 按默认 / 管理员 / 普通用户会话操作（等同聊天内 `/new`；保留历史日志，不改动机器人配置与登录状态）。

## 与参考项目（openclaw-weixin）的功能对照

协议行为由 OpenClaw 的两个参考插件（`openclaw-lark`、`openclaw-weixin`）对照而来；交付代码不依赖它们（CI 有 `audit-no-openclaw` 审计），参考目录不入库。

| 能力 | 参考项目 | 本实现 |
|---|---|---|
| 二维码扫码登录 | ✅ | ✅（Bots 页 provision，`bot_type=3`） |
| 长轮询收消息/发消息 | ✅ | ✅ |
| 断线重连/退避 | ✅ | ✅ |
| 游标与 context_token 持久化 | ✅ | ✅（`weixin_channel` 存储域） |
| 文本回答自动送达 | ✅ | ✅（renderer 兜底；已发不重复） |
| 图片/文件/语音/视频收发 | ✅ | ✅（AES-128-ECB CDN） |
| 引用消息 | ✅ | 入站渲染引用摘要；出站不带引用（平台 sendmessage 无引用字段） |
| 输入中提示 | ✅ | ✅（尽力而为） |
| 多机器人/多账号 | ✅ | ✅（官方 connector 每 bot 一实例） |
| 会话指令 | openclaw 自有 | ✅ `/stop` `/new` `/clear` `/status` `/compact` + Claw tools 扩展 `/whoami` `/context` `/effort` `/help`（权限可配；角色会话内按发送者角色执行；`/context` 只读） |
| 管理员 / 普通用户角色预设 | ❌ | ✅（Claw tools 内置 `claw-admin` / `claw-user` 预设，按发送者角色路由到独立会话） |
| 空闲自动压缩上下文 | ❌ | ✅（Claw tools 新增；真实 IM 会话已验证自动触发、失败诊断与 checkpoint/可压缩历史防护） |

## 排障

- **只收不答**：检查 Bots 页该 bot 的 dispatcher 是否已配置、准入名单是否包含发送者；`Check setup` 应为 `ready`。`errcode -14` 表示 token 失效，用 Replace secret 重新扫码。
- **升级后插件不加载**：加载官方 `dsh-upgrade-plugin` skill（已在 `.dsh/skills/`）检查 `engines.dsh` 与行状态。
- **重复启动**：同一 `$DSH_HOME` 只能有一个 DSH 进程持有 IM Host。

## 安全

- bot token 由 IM connector 存入 profile 凭据库（`im-connector/<botId>`），浏览器永远拿不到明文。
- 准入在 Bots 页配置（用户/聊天名单、是否允许 Agent 向聊天发消息）。
- 建议保持 `writable` 只对必要聊天开启；高风险工具通过 dispatcher 的 `restrict` 或 profile 审批策略限制。
- 任何真实 token/secret 都不得写入本仓库（见根目录 `.gitignore` 与 `scripts/check-secrets.mjs`）。
