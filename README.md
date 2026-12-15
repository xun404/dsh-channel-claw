# dsh-channel

飞书（官方 IM 栈）与微信（本仓库自研平台组件）在 DeepSeek Harness 中的通道接入。

- **飞书**：直接使用官方 `@deepseek-ai/dsh-im-bundle`（`im-connector-lark` + `adapter-lark`），本仓库不重复实现；由使用者自行验证。
- **微信**：本仓库提供 `weixin` 平台组件，接入官方 IM 子系统（`@deepseek-ai/dsh-im` + `im-connector` + `im-core`），在官方 **Bots** 页扫码创建机器人。
- 全部代码不依赖 openclaw；`ref-openclaw-*` 两个目录只作协议参考，不随交付物发布（已加入 `.gitignore`）。

## 组成

| 包 | 作用 |
|---|---|
| `packages/dsh-channel-claw` | **Claw tools** 独立 Bundle：与机器人协作的工具集（当前含空闲自动压缩），带自己的 Plugins 配置页 |
| `packages/im-adapter-weixin` | IM 核心适配器：iLink HTTP 协议、`getupdates` 长轮询、`sendmessage`、媒体 CDN（AES-128-ECB）、入站解码、`text` 模式、`satori:` 资源读取 |
| `packages/im-connector-weixin` | `ctx.imConnector` 的 `weixin` 平台：扫码 provision、token 就绪检查、`adapterConfig` |
| `packages/dsh-weixin` | 可安装 Bundle：patch 插入 `im-connector-weixin` 行，带中英文标题/描述/详情与图标 |

消息流：

```
微信用户 ⇄ iLink(getupdates/sendmessage) ⇄ WeixinBot(adapter) ⇄ satori/im-core ⇄ dsh-im
      ⇄ im-connector 的准入规则 ⇄ dispatcher 会话 ⇄ Agent（用 im_reply/im_send/im_send_file 回复）
```

## 安装

前置：profile 已安装官方 IM Bundle（`@deepseek-ai/dsh-im-bundle@0.3.0-rc.1`），它提供 IM Host、Bots 页和飞书平台。

```sh
# 本地目录安装（当前 web profile 已安装两个独立 Bundle）
dsh plugin --profile web add /home/linux/workspace/dsh-channel/packages/dsh-weixin
dsh plugin --profile web add /home/linux/workspace/dsh-channel/packages/dsh-channel-claw
# 或者在 Web GUI 的 Plugins → Add plugin 分别选择两个目录
```

两个 Bundle 互相独立：`dsh-weixin` 只负责微信通道；`dsh-channel-claw` 是 Claw tools（与机器人协作的工具集），当前提供空闲自动压缩，飞书/微信机器人会话都生效，也可以单独安装。

安装后 Plugins 页出现「微信通道」，侧边栏 **Bots** 页的 Add bot 平台列表出现 **Weixin**。

## 使用

1. **Bots → Add bot** → 选 `Weixin` → 填名称 →（可选）选回答 Agent（preset / model / 工作目录）。
2. 连接方式选 **Scan QR code**：页面显示微信登录二维码，手机微信扫码并在手机上确认。
   也可选 **Use existing credentials**，填入已有的 `ilink_bot_id`（App ID）和 bot token（Secret）。
3. 创建后点 **Check setup** 确认 token 有效（`ready`）。
4. 在微信里给机器人发消息；Agent 通过 `im_reply` / `im_send` / `im_send_file` 回答。
5. 聊天内可用 `/help`、`/status`、`/new`、`/clear`、`/stop`、`/compact`。

> 机器人只有在 Bots 页配置了回答 Agent（dispatcher）后才会回答；只收不答通常是这里没配。
>
> **Only me** 准入使用扫码人的 `ilink_user_id`；若发现只收不答，可在 Edit 里改为 **Everyone** 或核对准入名单。

## 行为与限制

- 每个机器人一条 `getupdates` 长轮询；断线指数退避重连，成功轮询后状态为 `online`。
- 入站：文本、图片、文件、语音、视频、引用摘要；图片/文件可由 Agent 用 `im_read_image` / `im_read_file` 读取。
- 出站：纯文本 + 每个媒体一条消息；微信不支持编辑已发消息，所以回答是完成态消息，不是流式。
- **自动应答兜底**：Weixin 会话的 `output` 指向本插件的 `weixin-answer` renderer。Agent 正常调用 `im_reply`/`im_send` 时不会再重复发送；如果模型只在回复里写了答案、漏调发送工具，这一轮结束时 renderer 会把最终文本自动发到聊天，避免“没有回复”。
- **空闲自动压缩（Claw tools，独立 Bundle）**：`@dsh-channel/dsh-channel-claw` 跟踪每个飞书/微信托管会话，默认静默 30 分钟后在该会话的 Agent 作用域内执行 `/compact`（内部即 `compaction.compactNow()`），压缩历史并写入 `command/run`、`compaction/*` 事件；下一次消息从短且可缓存的前缀开始。正在运行的 turn 不会被中断（`busy` 时顺延一个窗口），上下文压力低于阈值的会话跳过。两个参数是 volatile 配置，在 **Plugins → Claw tools → dsh-channel-claw → configure** 页面直接修改并立即生效（无需重启）：静默窗口（分钟，默认 30）、最小上下文压力（tokens，默认 8000）。
- **独立配置页**：`Claw tools` 在 Plugins 页有自己的一行与配置页（`plugins.row.config`，key `@dsh-channel/dsh-channel-claw#dsh-channel-claw`），页面读取 Host 提供的配置表单快照，保存/恢复默认分别写用户层覆盖与清除覆盖，写入落在 profile 的 `cordis.patch.yml`；`settings.configure({ auto: false })` 关闭自动生成的设置页。
- **断点恢复**：`get_updates_buf` 游标和每个会话的 `context_token` 持久化在 `$DSH_HOME/storages/weixin_channel.json`（`weixin_channel` 域），重启后从原游标继续，不会重放或漏消息；token 失效时会清空该状态。
- **输入中提示**：收到消息后尽力发送微信 typing 状态，回答发出后取消；平台不支持 typing ticket 时静默跳过。
- token 失效（`errcode -14`）时机器人停止，Bots 页可感知；用 **Replace secret** 重新扫码恢复。
- 单进程独占 `$DSH_HOME`（官方 IM 限制）：不要同时运行两个 DSH 进程使用同一份数据。
- 媒体使用 AES-128-ECB 加密上传/下载；单个媒体默认上限 10 MiB。

## 与参考项目（openclaw-weixin）的功能对照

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
| 会话指令 | openclaw 自有 | ✅ `/stop` `/new` `/clear` `/status` `/help` `/compact` |
| 空闲自动压缩上下文 | ❌ | ✅（本仓库新增；经真实微信会话的 `/compact` 路径验证） |

## 开发

```sh
pnpm install
node --test tests/weixin.test.mjs tests/mount.test.mjs
```

- `tests/fake-ilink.mjs`：本地假 iLink 后端（协议、二维码、媒体 CDN）。
- `tests/weixin.test.mjs`：协议客户端、CDN 往返、解码、text 模式、扫码 provision、就绪检查、适配器收发。
- `tests/mount.test.mjs`：以真实 Cordis + Satori 服务挂载适配器并卸载（与 connector 的运行方式一致）。

修改代码后，本 profile 的本地安装是链接目录；调用 `set_plugin`（entryId `include:im-connector-weixin`）触发一次重载即可生效，无需重启。

## 安全

- bot token 由 IM connector 存入 profile 凭据库（`im-connector/<botId>`），浏览器永远拿不到明文。
- 准入在 Bots 页配置（用户/聊天名单、是否允许 Agent 向聊天发消息）。
- 建议保持 `writable` 只对必要聊天开启；高风险工具通过 dispatcher 的 `restrict` 或 profile 审批策略限制。
