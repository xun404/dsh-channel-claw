# DSH 飞书 / 微信通道接入规划（dsh-channel）

> 状态：**已实施**（2026-12-14）。微信平台组件已开发、安装并离线验证；飞书通道复用官方 IM 栈，由使用者自行验证。
> 运行环境：DeepSeek Harness `0.3.0-rc.1`（web profile，GUI `http://192.168.11.105:3080`）
> 参考仓库：`ref-openclaw-lark/`、`ref-openclaw-weixin/`（仅作协议与行为参考，**不随交付物发布**）

---

## 0. 实施结果摘要（先看这里）

| 项 | 结果 |
|---|---|
| 官方 IM 栈 | 已安装 `@deepseek-ai/dsh-im-bundle@0.3.0-rc.1`（IM Host、Bots 页、飞书/QQ 平台），`application: applied`，全部行 `fiberPhase: active` |
| 微信适配器 | `@dsh-channel/im-adapter-weixin`：iLink 协议、长轮询、发送、媒体 CDN（AES-128-ECB）、入站解码、`text` 模式、`satori:` 资源 |
| 微信平台 | `@dsh-channel/im-connector-weixin`：`ctx.imConnector` 注册 `weixin`、扫码 provision、`getconfig` 就绪检查 |
| 可安装 Bundle | `@dsh-channel/dsh-weixin`：已安装进 web profile，行 `include:im-connector-weixin` 为 `active` |
| 配置页面 | 官方 **Bots** 页（独立页面）：Add bot（扫码/凭据）、Edit 准入与回答 Agent、Check setup、Replace secret、Remove；密钥存凭据库 |
| 离线验证 | `node --test tests/weixin.test.mjs tests/mount.test.mjs` → **12/12 通过**（含真实 Cordis+Satori 挂载） |
| 真实接口验证 | 已对 `ilinkai.weixin.qq.com` 实测：二维码接口返回登录 URL（`bot_type=3`），provision 通知与取消正常；无效 token 的 `getconfig` 返回 `errcode -14`，就绪检查识别为 `auth` |
| 待使用者完成 | 在 Bots 页点 Add bot → Weixin → 扫码 → 选回答 Agent → 微信内发消息验证；飞书通道由使用者用官方 bundle 自行验证 |
| openclaw | 交付代码零依赖、零引用（`grep -ri openclaw packages/` 为空） |

---

## 1. 目标与非目标

### 1.1 目标

1. **飞书通道**：DSH 能正常收发飞书自建应用的消息——单聊、群聊 @ 机器人、文本/富文本/图片/文件、流式卡片回复、多机器人（多应用）并存。
2. **微信通道**：把腾讯 iLink 微信机器人渠道接入 DSH，能力对齐飞书：扫码登录、收发消息、图片/文件、断线重连、多账号。
3. **融合为一个项目、一套插件**：同一仓库内提供 `dsh-feishu`、`dsh-weixin` 两个平台实现，最终安装为**一个融合 Bundle**，在 Plugins 页统一管理。
4. **彻底移除 openclaw**：交付代码不依赖 `openclaw`、`openclaw/plugin-sdk` 或 openclaw 的配置文件/运行时；两个参考仓库只用于协议对照。
5. **独立配置页面**：每个通道的配置（凭据、准入名单、回答机器人/模型/工作目录）在 GUI 内完成，不再手改配置文件。

### 1.2 非目标（首版）

- 不移植 openclaw-lark 的 38 个飞书业务工具（文档/多维表格/日历/任务等）。飞书文档类能力已由官方 `@deepseek-ai/dsh-feishu`（`lark-cli` + skills）提供，按需叠加即可。
- 不做飞书 Webhook 事件回调（官方 IM 方案是长连接 WebSocket；Webhook 作为后续可选项）。
- 不做个人微信号协议（违反平台条款、极不稳定）；只对接腾讯官方机器人（iLink `bot`）。
- 不做历史消息回填（官方 bundle 同样不支持自动回填）。

---

## 2. 调研结论

### 2.1 参考仓库现状

| 仓库 | 规模 | 与 openclaw 的耦合 | 可复用部分 |
|---|---|---|---|
| `larksuite/openclaw-lark` | ~47k 行 TS，200 文件 | 108 个文件 `import 'openclaw/plugin-sdk'`；ChannelPlugin、runtime.reply/routing/session、agent tools 全依赖 openclaw | 飞书协议行为、卡片流式渲染、消息解析/去重、权限策略、媒体处理 |
| `Tencent/openclaw-weixin` | ~20k 行 TS，99 文件 | 25 个文件依赖 openclaw；`api/`、`cdn/`、`auth/` 基本独立 | iLink HTTP 协议、二维码登录、AES-128-ECB 媒体上传/下载、context_token、消息类型 |

结论：**不能直接“搬代码”**。openclaw 的 Channel 抽象（routing/reply/session/agent 调度）在 DSH 中并不存在同名层，硬搬需要写一个 openclaw 兼容层，违背“完全移除 openclaw”。

### 2.2 关键发现：DSH 已有官方 IM 子系统

DSH 上游（`deepseek-ai/deepseek-harness` master）自带一套通用 IM 子系统，且已发布到 npm：

| 包 | 版本 | 作用 |
|---|---|---|
| `@deepseek-ai/cordis-plugin-im-core` | 5.0.1 | Satori 风格的 `satori` 服务、`Bot`/`Adapter` 抽象、元素树、模式（mode）渲染、流式调度、媒体资源 |
| `@deepseek-ai/satori-element` | 4.0.1 | 类型化消息元素树（text/markdown/image/quote/at/button…） |
| `@deepseek-ai/cordis-plugin-im-markdown` | 4.0.1 | `<markdown>` 元素渲染 |
| `@deepseek-ai/cordis-plugin-im-adapter-lark` | 4.0.1 | **飞书适配器**：长连接 WS、`post`/`card` 两种模式、卡片流式、`card.action.trigger`、租户 token、媒体上传 |
| `@deepseek-ai/dsh-im` | 0.3.0-rc.1 | IM Host：准入规则、消息入库（每会话 seq）、托管 Agent 会话、dispatcher、`im_*` 工具、`im/activity` |
| `@deepseek-ai/dsh-im-connector` | 0.3.0-rc.1 | 运行期机器人：平台上注册 → 存储机器人记录/密钥 → 每机器人一个适配器实例 → 提供准入规则 |
| `@deepseek-ai/dsh-im-connector-lark` | 0.3.0-rc.1 | `lark` 平台：**扫码创建飞书应用**、就绪检查（scope/事件/回调） |
| `@deepseek-ai/dsh-im-connector-qq` | 0.3.0-rc.1 | `qq` 平台（本项目不需要） |
| `@deepseek-ai/dsh-client-ui-im-connector` | 0.3.0-rc.1 | **Bots 配置页**（侧边栏独立页面）：扫码/凭据建机器人、编辑准入与回答 Agent、检查、换密钥、删除 |
| `@deepseek-ai/dsh-im-session-commands` | 0.3.0-rc.1 | 聊天内斜杠命令 `/stop` `/clear` `/new` `/status` `/help` `/compact` |
| `@deepseek-ai/dsh-im-bundle` | 0.3.0-rc.1 | 上述行的一个 Bundle（实验性，需手动安装） |

安装版本与当前 DSH 完全匹配（`0.3.0-rc.1`，peer `@deepseek-ai/cordis ~4.2.0`），且 web profile 已具备其前置服务：`credentials`、`authorization`、`storage-domain`、`session-persistence`、`attachment-local`、`agent-preset-registry`。

**这意味着：飞书通道无需移植 openclaw-lark，直接复用官方 IM 栈即可；真正要写的是微信平台/适配器，以及把两者融合成一个 Bundle。**

### 2.3 openclaw 概念 → DSH 对照

| openclaw 概念 | DSH 对应 |
|---|---|
| `ChannelPlugin`（channel/plugin.ts） | `ImConnectorPlatform` + `Adapter`（core） |
| `ChannelPlugin.monitor`（WS 收消息） | `Adapter.connect()` / `WsClientBase`（adapter-lark 已实现） |
| `dispatchInboundMessage` / `runtime.channel.reply` | `ctx.im` 准入 → `im/message` → dispatcher → 托管 Session |
| channel account/config | `ctx.imConnector` 机器人记录 + `ctx.credentials` 密钥记录 |
| openclaw agent/tool 注册 | DSH `ctx.agents` / `ctx.tools`（`im_*` 工具由 `dsh-im` 全局挂载） |
| 卡片流式回复 | adapter `card` 模式 + core `stream` 调度（官方已实现） |
| 渠道配置文件（openclaw.json） | Bots 页 + 每平台 `plugins.row.config` 配置页 |
| `ChannelPlugin` 的 onboarding/pairing | `ImConnectorPlatform.provision()`（扫码）+ `access.users/chats` 准入 |

---

## 3. 目标架构

### 3.1 总体结构

```mermaid
flowchart LR
  subgraph 飞书
    F[飞书开放平台<br/>自建应用] -->|长连接 im.message.receive_v1| LA[adapter-lark 官方]
    LA -->|卡片/文本| F
  end
  subgraph 微信
    W[腾讯 iLink<br/>ilinkai.weixin.qq.com] -->|getupdates 长轮询| WA[adapter-weixin 自研]
    WA -->|sendmessage / CDN| W
  end

  subgraph DSH Host
    LA --> CORE[satori / im-core]
    WA --> CORE
    CORE --> IM[dsh-im<br/>准入·入库·Session·im_* 工具]
    IM --> AG[Agent Session<br/>preset+model+cwd]
    AG -->|im_reply / im_send / im_send_file| IM
    CONN[im-connector] -->|每机器人一个适配器实例| LA
    CONN -->|每机器人一个适配器实例| WA
    CONN -->|准入规则 im.sources| IM
    UI[Bots 配置页] -->|Remote imConnector| CONN
  end
```

### 3.2 消息流（入站）

1. 平台事件到达适配器：飞书 WS 帧 / 微信 `getupdates` 长轮询返回。
2. 适配器 `decode` 为 Satori `Session`（`message` 事件），调用 `bot.receive(session)`。
3. `ctx.emit('satori/receive')` → `dsh-im` 的 intake：按机器人准入规则判断是否入库；写 `im_messages`（含 eventId 去重、每会话递增 `seq`），然后 ACK 平台。
4. `im/message` waterfall：先跑 `im-session-commands`（`/stop` 等），未命中则交给该机器人 `access.dispatch` 配置的 dispatcher。
5. dispatcher 通过 `ctx.im.sessions.ensure()` 找到/创建托管 Session，把格式化后的消息（`<im-message seq=… from=…>`）投递为 `steer|followup|inject`。
6. Agent 回复：调用 `im_reply`/`im_send`/`im_send_file` → `ctx.im.send` → 适配器 `sendPayload` → 平台。`operationId` 保证重试幂等。

> ⚠️ 官方 bundle 不挂 turn renderer：**模型必须显式调用 `im_reply`/`im_send` 才会把内容发到聊天**。这是 IM 里的“回答姿势”，Web 端流式渲染不参与 IM 回复。

### 3.3 消息流（出站/流式）

- 飞书：`card` 模式原生流式（`cardStreaming: true`，原地 PATCH 卡片），可显示工具调用/推理状态。
- 微信：iLink 只支持普通消息发送；首版**只做 final 发送**（模型用 `im_reply` 回复），不做原地编辑/流式（`modeOrder: ['text']`，无 `streamDriver`）。若后续确认平台支持编辑，可再加 `editPayload`。

### 3.4 仓库/包结构（实际交付）

```
dsh-channel/
├── package.json / pnpm-workspace.yaml
├── packages/
│   ├── im-adapter-weixin/       # @dsh-channel/im-adapter-weixin
│   │   ├── src/index.js         # 导出适配器类与协议工具
│   │   ├── src/bot.js           # Adapter：connect/disconnect、sendPayload、getResource、classify
│   │   ├── src/api.js           # iLink HTTP 客户端（getupdates/sendmessage/qrcode/uploadurl）
│   │   ├── src/cdn.js           # AES-128-ECB 媒体上传/下载
│   │   ├── src/decode.js        # 入站消息 → IM core Session（结构化元素树）
│   │   ├── src/modes/text.js    # 文本模式 + 每媒体一条消息
│   │   └── src/config.js        # schemastery Config
│   ├── im-connector-weixin/     # @dsh-channel/im-connector-weixin
│   │   ├── src/index.js         # apply: ctx.imConnector.registerPlatform(weixinPlatform)
│   │   ├── src/platform.js      # options / satoriId / adapterConfig / provision / check
│   │   ├── src/login-qr.js      # 扫码登录（get_bot_qrcode + get_qrcode_status）
│   │   └── src/readiness.js     # getconfig 就绪检查
│   └── dsh-weixin/              # @dsh-channel/dsh-weixin（可安装 Bundle）
│       ├── cordis.patch.yml     # 只插入 im-connector-weixin 行
│       ├── index.js             # 转出平台插件 apply
│       ├── locale/{zh,en}.json  # 插件页标题/描述/详情
│       ├── docs/DETAIL.md
│       └── icon.svg
├── tests/                       # 离线测试（假 iLink 服务 + 真实 Cordis 挂载）
└── docs/PLAN.md                 # 本文件
```

命名与融合方式：飞书由官方 `@deepseek-ai/dsh-im-bundle` 提供；本仓库的 `dsh-weixin` 作为独立 Bundle 叠加安装（只插入 `weixin` 平台行），两者共用同一个 IM Host 和同一个 Bots 页，达到“一套 IM、两个通道”的融合效果，且不存在重复行冲突。

命名策略（同时满足“dsh-feishu / dsh-weixin 融合成一个插件”）：

- **平台插件**：`@dsh-channel/im-connector-weixin`（微信平台）、复用官方 `@deepseek-ai/dsh-im-connector-lark`（飞书平台）。
- **融合 Bundle**：`@dsh-channel/dsh-im-channels`，Plugins 页显示为「飞书 / 微信通道」，一次安装同时提供两个通道与统一 Bots 页。
- 如需“单通道安装”，后续可再加 `dsh-feishu` / `dsh-weixin` 两个薄 Bundle，仅插入各自平台行；它们与融合 Bundle 二选一安装（共用行 id 冲突，文档会写清楚）。

---

## 4. 飞书通道方案（复用官方 IM 栈）

### 4.1 安装与启用

安装融合 Bundle（或先单独装官方 `@deepseek-ai/dsh-im-bundle` 做基线验证）：

```sh
# 方式一（推荐，最终形态）
dsh plugin --profile web add ./packages/dsh-im-channels
# 方式二（仅基线验证）
dsh plugin --profile web add @deepseek-ai/dsh-im-bundle
```

启用后 GUI 侧边栏出现 **Bots** 页；Plugins 页出现「飞书 / 微信通道」Bundle。

### 4.2 创建飞书机器人

1. Bots → Add bot → 选 `Feishu / Lark` → 填写名称 → 选产品 `feishu`/`lark` → 选回答 Agent（preset/model/工作目录，可稍后补）。
2. 连接方式选 **Scan QR code**：页面展示飞书授权页二维码；手机飞书扫码 → 确认创建应用。
   - 平台自动为应用添加所需权限：`im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:resource`；
   - 自动订阅事件 `im.message.receive_v1` 与回调 `card.action.trigger`；
   - 创建者 open_id 自动写入准入名单（`admitOwner`）。
3. 也可选 **Use existing credentials**：填写已有应用的 App ID / App Secret（密钥进凭据库，不进配置文件）。
4. 创建完成后点 **Check setup**，按提示补齐：版本未发布、权限未批、事件未订阅、回调未订阅。

### 4.3 回答与群聊

- 每个机器人 = 一个飞书应用 = 一条长连接；单聊/群聊都可，群聊需把机器人拉进群并 `@` 它。
- 消息 → dispatcher 会话 → 模型用 `im_reply` / `im_send` / `im_send_file` 回答。
- 支持飞书交互卡片回调（按钮点击回到会话）；支持引用回复（quote）、图片/文件、合并转发读取。
- 卡片流式：`cardStreaming: true`（默认）原地更新卡片；不需要可在机器人 options 关掉。

### 4.4 验收标准（飞书）

- [ ] 扫码创建应用成功，Bots 页状态 `running`。
- [ ] 单聊发送“你好”，模型回复出现在飞书；`/help`、`/status`、`/new` 生效。
- [ ] 群聊中 @机器人 可回答；未 @ 时不触发（按准入规则）。
- [ ] 发送图片/文件，`im_read_image` / `im_read_file` 可读。
- [ ] 长回答以卡片流式/完整消息呈现，不截断、无乱码。
- [ ] 重启 DSH 后机器人自动恢复，会话历史可继续（`$DSH_HOME` 持久化）。
- [ ] `Check setup` 报告 `ready`。
- [ ] 全仓 `grep -r openclaw` 在交付包中为 0。

---

## 5. 微信通道方案（自研平台 + 适配器）

### 5.1 协议要点（来自 `ref-openclaw-weixin`，已核对源码）

| 能力 | 端点 / 机制 |
|---|---|
| 基础地址 | 默认 `https://ilinkai.weixin.qq.com`（登录成功后服务端可能下发 `baseurl`，需持久化） |
| 请求头 | `Authorization: Bearer <bot_token>`、`AuthorizationType: ilink_bot_token`、`X-WECHAT-UIN`（随机 uint32 的 base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`（版本编码）、可选 `SKRouteTag` |
| 公共体 | `base_info: { channel_version, bot_agent }` |
| 扫码登录 | `GET /ilink/bot/get_bot_qrcode?bot_type=bot` → `{ qrcode, qrcode_img_content }`；`GET /ilink/bot/get_qrcode_status?qrcode=…` 长轮询直到 `confirmed` → `{ bot_token, ilink_bot_id, ilink_user_id, baseurl }` |
| 收消息 | `POST /ilink/bot/getupdates`（长轮询，默认 35s；带同步游标）→ 消息列表（TEXT/IMAGE/VOICE/FILE/VIDEO） |
| 发消息 | `POST /ilink/bot/sendmessage`（文本内容 + 该消息的 `context_token`） |
| 媒体上传 | `POST /ilink/bot/getuploadurl` 拿上传参数 → AES-128-ECB 加密后 PUT 到 CDN |
| 媒体下载 | CDN URL + AES 解密（图片/文件/语音/视频） |
| 会话保活 | `POST /ilink/bot/msg/notifystart` / `notifystop`；`getConfig` 拉取服务端配置 |
| 失效 | 特定 errcode（如 token 过期）→ 暂停会话、要求重新扫码 |

### 5.2 适配器设计（`@dsh-channel/im-adapter-weixin`）

实现 IM core 的 `Adapter<WeixinConfig, { text: Mode }>`：

```ts
export interface WeixinConfig {
  baseUrl: string            // 默认 https://ilinkai.weixin.qq.com
  cdnBaseUrl?: string
  token: string              // bot_token（由 connector 以 secret 传入）
  routeTag?: string          // SKRouteTag
  botType: 'bot'
  longPollTimeoutMs: number  // 默认 35_000
  reconnect: { retryTimes: number; retryInterval: number; retryLazy: number }
  media: { download: boolean; maxBytes: number }
}
```

| 成员 | 实现 |
|---|---|
| `id` / `platform` / `adapterName` | `weixin:<ilink_bot_id>` / `weixin` / `weixin` |
| `connect()` / `disconnect()` | 启动/停止 `getupdates` 长轮询循环：成功 → 处理消息、更新游标；连续失败 3 次 → 退避 30s 重连；收到关停信号 → 停止并 `notifystop` |
| `decode` | `WeixinMessage` → `InboundMessage`：text（含被 @ 判定）、image/file/voice/video 元素（`satori:weixin/<botId>/…` 资源 URL）、引用（`ref_msg` + quote store）、合并/转发（如平台提供） |
| `modes.text` | 注册 `text`/`markdown`/`br`/`image`/`file` 等元素；`serialize` → `sendmessage` 请求体；markdown 降级为纯文本（首版不做富文本） |
| `upload` | `getuploadurl` + AES-128-ECB 加密上传；`resourceScope` 用 `bot id` |
| `sendPayload` | `sendmessage`（文本/媒体），带 `context_token`、`idempotencyKey`（作为客户端消息 id） |
| `editPayload` / `deletePart` | 首版不实现（微信不支持可靠编辑）；core 自动退化为 final 策略 |
| `classify` | 把 HTTP/业务 errcode 映射到 `PlatformError`：`retryable`（网络/5xx/限流）、`auth`（token 失效 → 通知 connector 重新登录）、`limit`（超长文本切分）、`invalid`、`fatal` |
| `receive` 去重 | 同一条消息重投递按 `message_id` 去重（im host 也按 eventId 去重，双保险） |

### 5.3 平台插件设计（`@dsh-channel/im-connector-weixin`）

```ts
ctx.effect(() => ctx.imConnector.registerPlatform({
  id: 'weixin',
  options: z.object({ baseUrl: z.string().default(DEFAULT_BASE_URL), routeTag: z.string() }),
  adapter: WeixinBot,                       // 适配器插件（default export）
  satoriId: appId => `weixin:${appId}`,     // appId = ilink_bot_id
  adapterConfig: (bot, options, secret) => ({ ...options, token: secret }),
  provision: async (session) => { /* 扫码流程 */ },
  check: async (bot, options, secret, signal) => { /* token 健康检查 */ },
}))
```

**扫码流程（provision）**：

1. `get_bot_qrcode?bot_type=bot` → `qrcode_img_content`（登录 URL）。
2. `session.notify({ message: '请用微信扫码登录机器人', url: qrcodeImgContent })` → Bots 页把它渲染成二维码（URL 必须是 HTTPS；微信域名满足）。
3. 循环 `get_qrcode_status` 长轮询：`wait`/`scaned` 继续；`need_verifycode` → `session.prompt({ type: 'text', ... })` 让用户输入手机 PIN 后继续（该能力 Bots 页当前会拒绝 prompt 并结束流程——因此首版遇到 `need_verifycode` 直接返回“请重试/换扫码人”，后续再评估）；`scaned_but_redirect` → 切换 host；`expired` → 抛错（页面显示“重新获取二维码”）；`confirmed` → 拿到 `bot_token`、`ilink_bot_id`、`ilink_user_id`、`baseurl`。
4. 返回 `{ appId: ilink_bot_id, secret: bot_token, owner: ilink_user_id, options: { baseUrl, routeTag } }`；connector 存机器人记录 + 凭据记录，`admitOwner` 把扫码人加入准入名单。

**check（就绪检查）**：用 token 调一次轻量 API（如 `getConfig` 或不带消息的 `getupdates` 短超时）→ `ready`；token 失效 → `incomplete`（code `auth`，提示重新扫码）；网络错误 → `unknown`。

### 5.4 微信验收标准

- [ ] Bots → Add bot 出现 `weixin` 平台；扫码后机器人创建成功、状态 `running`。
- [ ] 微信里给机器人发“你好”，模型回复到微信；`/help`、`/status` 生效。
- [ ] 发图片/文件可读（`im_read_image`/`im_read_file`），回复可带文件（`im_send_file`）。
- [ ] 机器人进程重启后自动恢复长轮询，不丢消息（同步游标持久化）。
- [ ] token 失效后 Bots 页状态可感知，重新扫码（Replace secret）恢复。
- [ ] Bots 页 Check setup 能区分 `ready` / token 失效 / 网络不可达。

---

## 6. 配置页面设计（“独立配置页面”）

### 6.1 首选：官方 Bots 页（每个机器人一页配置）

侧边栏 **Bots** 是官方独立页面，按平台动态列出机器人，提供：

| 功能 | 说明 |
|---|---|
| Add bot | 选平台（`Feishu / Lark`、`weixin`）→ 扫码建应用 或 填 AppID/Secret |
| 机器人列表 | 名称、平台、运行状态、准入范围、回答 Agent；开关启停 |
| Edit | 名称、准入（仅我 / 所有人 / 保留名单）、回答 Agent（preset + model + 工作目录） |
| Check setup | 平台就绪检查，列出缺失项与修复链接 |
| Replace secret | 换密钥/重新扫码 |
| Remove | 删除机器人（保留平台应用） |

密钥走 `ctx.credentials` 记录（`im-connector/<botId>`），浏览器永远拿不到明文。

### 6.2 增强：每平台“通道配置页”（按需）

如需要“飞书通道”“微信通道”各自一页（默认参数、连接状态、二维码入口），在融合 Bundle 中增加：

- Host 行导出 `Config`（schemastery）：`{ enabled, defaults: { baseUrl, routeTag, longPollTimeoutMs, cardStreaming } }`
- Client 模块注册 `plugins.row.config`（key = `<bundle 包名>#<row id>`），通过 `ctx.configForms.get(entryId)` 读写；
- 页面用 `--dsw-alias-*` 主题变量自绘表单（不依赖 primitives 模块），文案走 `ctx.locale`；
- 机器人级配置仍在 Bots 页（凭据/准入/回答 Agent 不在配置页里，避免双写）。

页面形态（微信）：

```
┌ 微信通道 ─────────────────────────────┐
│ 服务地址  [https://ilinkai.weixin.qq.com] │
│ 路由标签  [____________]               │
│ 长轮询超时 [35 s]                      │
│ 媒体下载   [开]                        │
│                    [保存] [重置]        │
│ ─ 机器人 ────────────────────────────  │
│ 2 个机器人 · 去 Bots 页管理 →          │
└───────────────────────────────────────┘
```

飞书通道页同理（默认 `platform=feishu`、`cardStreaming` 等），机器人级仍在 Bots 页。

### 6.3 待确认

官方 Bots 页是否满足“独立配置页面”的要求？是否需要额外的每通道专用页（6.2）？见第 10 节问题 Q3。

---

## 7. 会话、权限与安全

| 主题 | 设计 |
|---|---|
| 会话归属 | 每个机器人 × 每个聊天 = 一个托管 Session（`im.sessions.ensure`，key 由浏览器/平台 chat 派生）；`/new` 重置 generation |
| 回答 Agent | Bots 页选 `agentPreset` + `provider/model` + 绝对 `cwd`；未配置则机器人只收不发 |
| 准入 | `access.users`（发送者）、`access.chats`（群/会话）、`writable`（是否允许托管会话向该聊天发消息）；默认“仅扫码人” |
| 工具限制 | dispatcher 支持 `restrict.allow/deny`；建议 IM 场景默认 `deny` 高危工具或配合审批 |
| 审批 | profile 的 approval 策略生效；无人值守场景建议在机器人 dispatcher 用只读/受限工具集 |
| 密钥 | 飞书 App Secret / 微信 bot_token 只存 `ctx.credentials` 记录，配置文件与日志不落明文 |
| 多实例 | IM Host 单进程独占 `$DSH_HOME`（官方限制，写入文档） |
| openclaw 清理 | 交付包依赖与源码不出现 openclaw；参考仓库仅本地留存并加入 `.gitignore` |

---

## 8. 实施阶段与验收

| 阶段 | 内容 | 交付物 | 验收 |
|---|---|---|---|
| **P0 基线（0.5 天）** | 安装官方 `@deepseek-ai/dsh-im-bundle@0.3.0-rc.1` 到 web profile；确认 Bots 页、IM 行加载、无版本冲突 | 环境验证记录 | Bots 页可打开，`ctx.im` 存活，Plugins 页显示 IM Bundle |
| **P1 飞书跑通（0.5 天）** | 扫码创建飞书应用 → 配 dispatcher → 单聊/群聊收发 → 媒体 → 命令 → 重启恢复 | 飞书验收清单（4.4） | 全部打勾 |
| **P2 微信适配器（3–5 天）** | `im-adapter-weixin`：api/cdn/decode/text mode/bot/classify；离线单测（mock iLink）；本地长轮询联调 | 包 + 单测 | 单元测试全绿；真实扫码后能收消息、`im_reply` 能发回 |
| **P3 微信平台插件（1–2 天）** | `im-connector-weixin`：平台注册、扫码 provision、check、adapterConfig | 包 + 手工验收 | Bots 页出现 `weixin`，扫码建机器人成功 |
| **P4 融合 Bundle（0.5–1 天）** | `dsh-im-channels`：patch 插入官方行 + 两平台；locale/icon/DETAIL；`engines.dsh` | 可安装 Bundle | `install_bundle` 成功；Plugins 页标题/描述/图标正确；两平台同时可用 |
| **P5 增强与收尾（1 天）** | （可选）每通道配置页 6.2；错误提示与重连优化；文档；删除 ref 仓库、清理 `.npm` 缓存 | 配置页 + 文档 | 页面可保存并生效；交付仓库无 openclaw |
| **P6 回归与交付（0.5 天）** | 全量验收：飞书 + 微信 + Web 会话 + 重启 + 密钥轮换 | 验收报告 | 所有清单通过 |

合计约 **7–11 个工作日**（不含飞书应用审核等待时间）。

### 关键路径

1. P0 安装验证（决定后续所有 API 是否可用）。
2. P2 微信适配器（唯一需要从零写的核心；协议细节已核对）。
3. P1 飞书真机验证（依赖用户提供飞书账号扫码/管理员权限）。

---

## 9. 风险与限制

| 风险 | 影响 | 应对 |
|---|---|---|
| 官方 IM 栈标记为 experimental | 升级 DSH 可能破坏兼容 | 固定 `0.3.0-rc.1` 版本 + `engines.dsh`；升级前跑验收 |
| 微信 iLink 为腾讯内部/机器人接口，无公开稳定文档 | 字段/错误码漂移 | 以参考仓库源码为准做协议层隔离（`api/` 单文件），错误码集中分类；保留 `baseUrl/routeTag` 配置便于切换 |
| Bots 页拒绝 provision 中的 `prompt` | 微信扫码若要求手机 PIN 验证会失败 | 首版明确提示“换扫码人/重试”；后续在微信配置页内做专用二维码流程（自带页面可支持 PIN 输入） |
| 群聊默认入库策略 | IM Host 对已准入聊天默认 `store: all`，群消息多会占存储 | 用 `access.chats` 精确限定允许的群；依赖 `maxRecords`/`retentionMs` 上限；后续可给平台 default 增加 addressed 选项 |
| Agent 不调用 `im_*` 工具就不回复 | 用户以为机器人坏了 | dispatcher guidance 中明确要求“必须用 im_reply 回答”；验收覆盖 |
| 飞书卡片流式依赖应用权限/版本 | 卡片不更新 | `cardStreaming: false` 回退为一次性卡片；Check setup 提示 |
| 单进程独占 | 多开 DSH 会抢事件 | 文档写明；不做多实例共享 |
| 微信媒体 AES/CDN 细节多 | 图片/文件收发失败 | 先文本，媒体按 P2 增量验收；失败降级为“文件已收到但无法下载”的占位提示 |

---

## 10. 待确认问题

1. **飞书通道实现方式**：是否接受直接复用官方 `@deepseek-ai/dsh-im-bundle` / `dsh-im-connector-lark`（推荐，零移植、原生卡片流式），还是要求把 openclaw-lark 的通道逻辑自行重写一遍（工作量大、收益低）？
2. **微信目标平台**：确认只对接腾讯 iLink 微信机器人（参考仓库同款，`ilinkai.weixin.qq.com`），不做个人微信协议？
3. **“独立配置页面”口径**：官方 Bots 页（每机器人独立配置，已内置二维码/密钥/准入/Agent）是否满足？还是必须额外做“飞书通道”“微信通道”两个专用页面（6.2 增强项）？
4. **安装方式**：确认将该融合 Bundle 安装进当前 `web` profile（会改动 profile 的插件列表，需要重启/重载）？是否允许先装官方 `dsh-im-bundle` 做 P0 基线验证？
5. **飞书验证资源**：是否有可扫码创建自建应用的飞书账号（或已有 App ID/Secret + 管理后台权限）？微信侧是否有可登录的机器人账号？
6. **工具范围**：首版是否只做消息通道（文本/图片/文件/命令/会话），文档/多维表格/日历等继续用现有 `dsh-feishu`（lark-cli）？

---

## 11. 验证方法（交付时执行）

1. `pnpm -r build && pnpm -r test`：适配器离线单测（mock iLink 响应、AES 往返、模式序列化）。
2. `plugin_manager` `install_bundle` 本地目录 → 检查返回 `application: applied`、`warnings` 为空。
3. `cordis_inspect` 确认 `im`/`imConnector`/`weixin` 平台已注册、`Config.listConfigs` 可见平台行。
4. 浏览器：Bots 页新增/编辑/检查；飞书扫码；微信扫码；发消息验证回答。
5. 重启 DSH 进程后确认机器人恢复、待投递消息不重复。
6. 交付包审计：`grep -ri openclaw packages/ && echo FAIL`；`pnpm list --depth 0` 无 openclaw。
7. 记录未验证项（如需真实飞书/微信账号的项）并如实报告。

---

## 12. 实施记录与最终状态（增量）

本节记录计划落地后的实际交付与验证证据，早期章节保留为当时的方案推演。

### 12.1 已交付

- **微信通道**（独立 Bundle `@dsh-channel/dsh-weixin`）：iLink 适配器（长轮询、发送、AES-128-ECB CDN、入站解码、`text` 模式、`weixin_channel` 游标/context_token 持久化）、`weixin` 平台注册（扫码 provision、就绪检查）、自动应答 renderer（`weixin-answer`，漏调发送工具时按轮兜底）。
- **Claw tools**（独立 Bundle `@dsh-channel/dsh-channel-claw`）：与机器人协作的工具集。当前包含：
  - **管理员 / 普通用户 Agent 预设与角色路由**：Claw tools 在自身 bundle patch 中声明两套普通 `@deepseek-ai/dsh-agent-preset` 预设——`claw-admin`（镜像 `standard`：shell/文件/网络/技能/子代理/计划/定时/压缩，去掉 Web profile 管理工具与 document 工具）与 `claw-user`（镜像 `chat`：安全对话 + 网页查询 + 压缩）。角色判定复用命令层管理员身份（机器人所有者 + `commandAdmins`）；默认管理员用 `claw-admin`、其余发送者用 `claw-user`，每 bot 可用 volatile `botAdminPreset` / `botUserPreset` 改选，缺省=内置预设（不是原生）、空字符串=跟随 Bots 页预设。消息由 prepended 角色路由进入 `im:dispatcher:<source>:admin|user` 两个独立会话（owner `claw-role`，各自上下文/绑定/预设；provider/model/cwd/restrict 复制 bot dispatch）；跟随原生/有效预设等于原生时透传原生。配置的预设缺失/损坏时先回退该角色内置预设，内置也不可用时管理员回退原生、普通用户失败关闭（回复错误，绝不回退到可能含管理工具的原生预设）；投递尝试后的失败也不回退原生以免重复。命令层先于角色路由执行，对角色路由的发送者按角色执行 `/new`、`/clear`、`/stop`、`/status`、`/compact` 等（`/new`、`/status`、passthrough 需主聊天，`/stop` 任意绑定聊天；未知斜杠命令由角色路由送入本人角色会话，不再泄漏到原生会话）；当聊天内已有角色会话时，跟随原生的发送者的 `/status` 与特权命令被限定到原生会话并镜像原生行 `allow`/`admins`；`/whoami` 显示角色、生效/当前预设、回退与不可用状态，`/help` 增加角色会话说明；角色命令使用进程内回执重放（`/new`/`/clear` 另带持久 operationId）。输出渲染选择：bot dispatch 非 `none` 输出 → 原生会话输出原样（含 `none`，保留 Lark 不自动兜底；含 `weixin-answer`）→ 仅当无原生记录时使用 Claw 兜底 `claw-role-answer`（新微信机器人）；角色会话通过独立 `systemPrompt` section（order 82）获取 dispatcher 引导。`botEffort` 通过 `roleSessionInfo` 同时作用于管理员/普通用户角色会话；空闲压缩覆盖所有托管会话；会话清除页列出并可分别清除默认/管理员/普通用户会话。监听器注册后在 `internal/status` 监测原生 `session-commands` fiber 激活并重新 prepend 两个 Claw 监听器，消除加载并发/原生重挂导致的顺序漂移。
  - **飞书 / 微信会话侧栏标题（含最新发送者 uid）**：DSH 只为 `source.kind:'user'` 的 `user/message` 自动生成标题，IM 投递是 `{kind:'im', form:'relay'}`，因此飞书/微信（含角色会话）在侧栏显示为「未命名」。Claw tools 在 `titles.js` 里按连接器 bot 记录 + 角色 key + 最新发送者 uid 生成标题：原生 `<bot> · <uid>`，角色会话 `管理员 · <uid> · <bot>` / `普通用户 · <uid> · <bot>`（角色与 uid 前置，避免被窄侧栏截断；完整标题含 bot 在悬停卡片显示；标签不含平台时 bot 前加 `飞书/微信/QQ · `；80 字节预算先截断 bot 名，不截角色与 uid）。标题通过 `session.append('session/title', { source: { kind: 'fallback' } })` 写入，因此可在共享角色会话换人发言时刷新 uid；手动改名（`user` 源）与自动标题（`provider` 源）永不覆盖；无 uid 时仍显示 `管理员 · <bot>`。uid 来源：最前置 Claw `im/message` 监听器记录每聊天 `sender.id`（`observeMessage`），`session/event` 的 `user/message` 用 `observeSessionMessage` 刷新；冷会话/旧日志回退到首/尾 64 条事件里的 `<im-message from>`（仅在形如 uid 时采用，CJK/显示名忽略）。`agent/created` 与挂载时命名 live 会话；冷会话经可选 `sessionController.list` 判断是否已有标题，仅对未命名者 `resolveAgent` 后补写（无模型请求）；对已失去 `im_sessions` 记录的旧 IM 会话日志读取首条 `<im-chat source=...>` 归属到当前 bot 的原生会话补标题；空白日志、无 envelope、已删除 bot 跳过；无 `sessionController`/`sessionTitle` 时退化为下次打开时命名。实测先把截图中的三个「未命名」补成 `羊副市长-Wechat · 管理员`、`羊副市长-Wechat`、`羊副市长-feishu`，再迁移为带 uid 的最终格式（示例：`管理员 · o9cq_fake_user@im.wechat · 羊副市长-Wechat`、`羊副市长-Wechat · o9cq_fake_user@im.wechat`、`羊副市长-feishu · ou_fake_user`；真实 uid 不写入公开文档），并清掉本会话早前诊断残留的两个空白临时会话日志。
  - **空闲自动压缩**：跟踪所有 IM 托管会话，静默窗口（默认 30 分钟）后在该 Agent 作用域执行 `/compact`。只有真实会话活动（`user/message` 中 source 非 `compact-checkpoint`/`runtime-context`，以及 `turn/start`/`turn/end`）重新计时；压缩生成的 checkpoint 与 runtime-context 快照不算活动，避免成功压缩后 30 分钟再次只重压自己的 checkpoint。`minTokens`（默认 8000）按**可压缩历史**判断：取自 `tokenMeter.measure(session).nodes`，去掉开头 `system/message` 与最后一条保留节点（即 DSH `selectCompactableRange(..., 0)` 实际会 shadow 的范围），`measure` 不可用时才回退 `contextPressure`；可压缩历史为 0 也跳过。`busy` 顺延，其它失败只告警并在下一次真实活动或手动 `/compact` 时再触发，不立即重试；`idleMs`/`minTokens` 为 volatile 配置。
  - **机器人模型思考强度**（按机器人设置，原生 Bots 页/IM 插件零改动）：`botEffort` volatile 映射（key 为 IM source id）；在 `agent/created`、插件挂载与 `loader/volatile-update` 时读取 dispatcher 的 `provider/model`，用 `ctx.llm.resolveModelInfo` 校验级别后调用 `agent.model.select({provider, model, reasoningEffort})`；尊重手动切换的模型路由，清空时只回退本插件在当前进程内设置过的级别；配置页通过 `remote.imConnector` 列出机器人、`remote.models` 目录列出模型声明的思考强度（Low/High/Max）。
  - **内建聊天命令与权限**：Claw tools 以 `prepend` 的 `im/message` 监听器挂在原生 `im-session-commands` 之前（不替换原生）：新增 `/whoami`（发送者/聊天/机器人身份与权限）、`/effort [级别|default]`（查看/设置/恢复机器人思考强度，经 `ctx.configEditor` 写入 `botEffort` 并实时生效）、增强版 `/help`（完整命令与权限标记）；对 `/stop`、`/new`、`/clear`、原生配置的 passthrough（默认 `/compact`）及 `/effort <级别>` 施加可配置权限（`commandAccess`、`commandAdmins`、`commandRules`）；只读命令始终开放；机器人所有者自动为管理员；放行的原生命令经 `next()` 交还原生插件执行与回执；未知命令原样透传。
  - **机器人会话一键清除**：Claw tools Host 插件通过认证的同源 Connection 路由（`GET/POST /api/claw-tools/sessions`）列出当前机器人的 dispatcher 会话（会话 ID、代数、在线/冷状态、绑定聊天数），配置页“机器人会话”分区支持按机器人或“一键清除全部”清除；清除调用原生 `ctx.im.sessions.reset`（等同 `/new`：取消运行中回合、销毁在线 Agent、代数 +1，下一条消息新上下文）；仅当前 connector 机器人可达，未知 source 404，带 `expectedGeneration` 防并发重复重置；旧会话日志保留在会话存储，不改动配置/凭据/准入。
  - 后续机器人相关工具与配置在此扩展。
- **独立配置页**（取代 6.2 的“每通道配置页”设想，按“插件自己的配置页”落地）：`plugins.row.config`，key `@dsh-channel/dsh-channel-claw#dsh-channel-claw`，读取 Host 表单快照（`state`/`mutate`），支持保存/覆盖标记/恢复默认；`settings.configure({auto:false})` 关闭自动生成页。实测保存写入 profile 的 `cordis.patch.yml` 并即时生效，重置清除覆盖。
- **配置页布局重做**：使用 Plugins 详情页整列宽度（`max-width: 960px`），改为 ARIA 页签（现为五个：Agent 预设 / 思考强度 / 机器人会话 / 命令与权限 / 空闲压缩），只渲染当前面板；每组为单卡片，行式排版（身份/说明在左、控件在右、底部保存/重置与状态行）；组件内 `<style>` + `.claw-*` 命名空间 + Theme 变量实现 hover/focus/disabled 与 760px 以下单列响应式；支持左右/Home/End 键盘切换；`data-claw-tab`/`data-claw-panel`/`data-claw-clear`/`data-claw-preset-*` 等属性用于稳定定位；同时更新 locale meta 描述。
- **仓库工程化**：GitHub 仓库 `xun404/dsh-channel-claw`（main）；加固 `.gitignore`；`scripts/check-secrets.mjs`（pre-commit + CI，路径与高置信特征扫描）；`scripts/audit-no-openclaw.mjs`（CI 禁止 OpenClaw import/依赖）；`.github/workflows/ci.yml`；`AGENTS.md`、精简版 `README.md` + `docs/WEIXIN.md`；内置官方 DSH 开发 skill（`.dsh/skills/dsh-doc`、`dsh-upgrade-plugin`，`scripts/sync-dsh-skills.mjs` 可刷新）；全部源码模块补充“为什么这样设计”的注释。

### 12.2 验证证据

| 项 | 结果 |
|---|---|
| 离线测试 `pnpm test` | 86/86 通过（协议/CDN/解码/text/扫码/就绪/适配器挂载/answer/claw 监听、思考强度、命令权限、会话清除、角色预设与角色命令、会话标题与 uid/刷新/fallback 源、空闲压缩的可压缩历史阈值与 checkpoint/runtime-context 不重新计时；含评审修复的未知命令路由、角色预设回退/失败关闭、原生跟随作用域、home 限制、回执重放、输出选择、会话清除校验与原生重挂重排） |
| 密钥扫描 / 无 OpenClaw 审计 | 干净（pre-commit 与 CI 同脚本） |
| 真实微信收发 | 用户消息入库、Agent 经 `im_reply` 回复成功；会话 `output` 为 `weixin-answer` |
| 空闲压缩真实路径 | 对真实微信托管会话执行 `/compact`：`Compacted 28 history items (~2538 tokens)`；会话日志含 `command/run`、`compaction/start|summary|end`、`command/done` |
| 空闲自动压缩故障诊断与修复实测（会话日志 + 临时 `diag-compaction`） | 2026-12-15 日志显示：飞书旧会话 `im-3ff5…` 在 19:58/20:29 成功压缩后，因压缩生成的 `compact-checkpoint` 是 `user/message` 被 Claw 当成活动重新计时，30 分钟后（20:59）再次压缩且范围只有上一个 checkpoint（`234..234`），随后 20:59/10:23/12:11 三次失败 `summary is not smaller than the shadowed content (1323>=1315 / 1309>=1281 / 1296>=1281)`；微信原生旧会话 19:29 成功；微信管理员会话 `im-c030…` 在 16:29 自动压缩启动、16:34 结束于 `pi-ai stream idle timeout after 300000ms`（provider `opencode-go/deepseek-v4.1-flash`，300s 无流），其 `command/done` 文本正是用户看到的 “Compaction could not produce a useful summary...”。当前 Web 会话 4 次自动压缩（13:47、16:10、18:06→18:08，最后一次 119s）全部成功；日志中没有失败的手动 `/compact` 记录。临时 `diag-compaction` 读取 `tokenMeter.measure`：管理员会话 `totalTokens=33896, surfaceTokens=17897, nodes=56, compactable=15700`，说明总 prompt pressure 与可压缩历史差异很大。修复：`session/event` 不再用 `compact-checkpoint`/`runtime-context` 重新计时；`minTokens` 改为比较可压缩历史（排除 system head 与最后保留节点，`measure` 缺失时回退），可压缩历史为 0 跳过。新增 2 个回归测试（阈值按可压缩历史、checkpoint/runtime-context 不重新计时），`pnpm check` 86/86；诊断包/报告已删除，profile patch 仍只有 `botEffort` 两项。注意：运行中 host 仍是旧 Claw 模块，修复需重启 DSH 或重载 Claw 后生效；管理员会话的 5 分钟 provider timeout 属外部模型调用失败，Claw 不立即重试，下一条真实消息或手动 `/compact` 会再触发 |
| 角色 Agent 预设实测（HTTP 触发的真实 `ctx.waterfall('im/message')`，临时测试机器人） | 临时机器人（原生 `chat`）+ 临时 `commandAdmins: diag-admin`：管理员消息进入 `:admin` 会话（预设 `claw-admin`、owner `claw-role`、输出 `claw-role-answer`、绑定 home、模型路由复制），普通用户消息进入 `:user` 会话（预设 `claw-user`）；`/whoami` 分别显示“管理员（独立会话 · 预设 claw-admin）/普通用户（独立会话 · 预设 claw-user）”；`/status` 分别返回各自会话 ID、角色/预设、模型、状态；普通用户 `/new` 只重置 user 会话（gen 0→1，admin 保持 gen 0），管理员 `/new` 只重置 admin 会话；`/stop` 返回“没有正在运行的会话。”；`/help` 含角色会话说明；两个真实机器人会话 ID/代数完全未变。测试后恢复 `commandAdmins`、删除临时 bot 与 3 条临时会话存储行，profile patch 仅回剩 `botEffort` 两项 |
| 角色会话组成/思考强度/输出实测（HTTP 触发的临时诊断） | 用临时机器人分别创建 `:admin`（`claw-admin`）与 `:user`（`claw-user`）会话并打开 Agent：两者均成功进入 idle，未报预设激活/组合错误；`ctx.im.outputs.get('claw-role-answer')` 已注册；临时把该 bot 的 `botEffort` 设为 `high` 后，两个角色 Agent 的 `agent.model.current()` 均为 `{provider:'opencode-go', model:'deepseek-v4.1-flash', reasoningEffort:'high'}`（验证 `roleSessionInfo` 映射覆盖角色会话）；随后恢复 `botEffort`、删除临时会话行与临时 bot |
| 角色预设配置页实测（无头 Chromium，英文/中文） | 默认页签为 **Agent presets**，五个页签可见且无横向溢出（中文页签：Agent 预设 / 思考强度 / 机器人会话 / 命令与权限 / 空闲压缩）；每个机器人两个下拉默认显示 `Claw 管理员` / `Claw 普通用户`（含“Follow Bots page (chat)”及 7 个预设选项）；将 bot A 管理员改为“Follow Bots page（`''`）”、bot B 普通用户改为 `standard`：切换页签后草稿保留，保存后 `cordis.patch.yml` 写入 `botAdminPreset`/`botUserPreset` 两键、页面出现 2 个覆盖徽标；点击底部“全部恢复默认”后两键移除、下拉恢复默认、徽标消失；另用临时机器人 + 三条会话行验证“机器人会话”分组（Default/Admin/User 徽标），点击 `data-claw-clear="<source>|admin"` 仅重置 admin 会话、点击 `data-claw-clear="<source>"` 清除该 bot 三条会话（页面提示 `Cleared 3 bot session(s)`），真实机器人会话未变；临时 bot/会话行随后清理 |
| 代码评审（3 个只读 subagent：host/UI/需求文档）+ 修复后回归 | 评审发现并修复：未知斜杠命令绕过角色路由进入原生预设（阻塞级）；混合/陈旧角色会话下原生 `/stop`/`/status`/`/compact` 跨角色越权；原生插件重挂导致 prepend 顺序漂移；缺失预设回退原生造成普通用户权限升级及投递失败重复；角色命令无回执；多聊天 `/new` 误清共享角色上下文；会话清除空 `sourceId` 触发全清及空 bot 列表回退暴露陈旧记录；`/status`/`/whoami` 在预设切换后显示待生效而非当前预设；客户端 roster loading 显示为 fallback、全损坏 roster 误判 ready、清除部分失败误报、无 dispatcher 机器人可编辑、重复控件缺少可区分可访问名、inactive tab 悬空 `aria-controls`、升级默认文案错误；文档/测试补齐。修复后 `pnpm check` 74/74 通过；下文保留首轮实测记录。遗留并在 DETAIL/PLAN 记录：并发角色回合共享聊天级兜底追踪、进程内回执/切换标记在重启后的窄窗口、管理员名单同时授予 claw-admin 工具 |
| 会话标题实测（临时诊断调用同一 `titles.js` + 无头 Chromium） | 第一轮：运行中 host 通过 HTTP 诊断直接调用 `createClawTitles`：live 会话已命名 `羊副市长-Wechat · 管理员`；`backfill` 解析 `sessionController.list`（22 个会话，22 条中 5 个 `im-*`），补写旧日志 `im-c030a…`（已有标题跳过）、`im-3ff5…` → `羊副市长-feishu`、`im-621116…` → `羊副市长-Wechat`（`resolved=2, renamed=2`），两个空 diagnostic 会话 `im-842…`/`im-a5f4…` 因 `blank` 跳过；随后删除这两个临时会话日志。第二轮（补充 uid 与角色前置格式）：用 `session.append('session/title', {source:{kind:'fallback'}})` 将三条迁移为带 uid 的最终格式 `管理员 · <微信 uid> · 羊副市长-Wechat`、`羊副市长-Wechat · <微信 uid>`、`羊副市长-feishu · <飞书 uid>`（`refreshed: admin renamed, 2 orphans titled`；真实 uid 不写入公开文档），`source` 均为 `fallback`；无头浏览器刷新后展开「未分组」看到 `管理员 · <微信 uid 前缀>…`、`羊副市长-Wechat · <微信 uid 前缀>…`、`羊副市长-feishu · <飞书 uid 前缀>…`，三行均可见 uid 前缀（完整标题在悬停卡片）。诊断包/报告与浏览器临时目录已删除，profile patch 仍只有 `botEffort` 两项；运行中 host 仍是评审前加载的 Claw 模块，自动标题/uid 刷新 hook 与评审修复需下次重启 DSH 后生效；现有会话标题已即时写入 |
| 机器人会话一键清除实测（临时诊断机器人 + 无头 Chromium） | 诊断插件临时创建禁用状态测试机器人及 dispatcher 会话，`GET /api/claw-tools/sessions` 列出 3 个机器人；未登录访问返回 401，伪造 source 返回 404，坏 JSON 返回 400；配置页“Bot sessions”分区逐行显示会话与清除按钮，点击测试机器人的“Clear session”后其会话 ID 变化且代数 0→1、页面提示 `Cleared 1 bot session(s)`，该测试机器人随后删除、其 `im_sessions` 行已清理，微信机器人会话保持不变 |
| 命令权限配置页实测（无头 Chromium） | 页面显示三组配置；将特权权限设为仅管理员、管理员名单填 owner 与 `weixin:test-admin`、`/compact` 覆盖为所有人后保存 → 三个权限字段显示覆盖徽标、`settings.describe` 的 `value/user` 与 profile patch 更新；点击“恢复默认权限”后权限字段回到 `all`/`[]`/`{}`、徽标消失、`botEffort: max` 保持不变 |
| 配置页实测（无头 Chromium） | Plugins → Claw tools → configure：改 `2` 分钟/`9000` tokens 保存 → 页面显示已保存与覆盖徽标，`settings.describe` 的 `value/user` 与 profile patch 均更新；恢复默认后 `user` 清空、patch 覆盖移除 |
| 配置页布局重做实测（无头 Chromium，英文/中文 locale） | 页面占满 960px 详情列，页签齐全（当时四个，现扩展为五个：Agent 预设 / 思考强度 / 机器人会话 / 命令与权限 / 空闲压缩，机器人会话页签显示会话数），英文与中文截图均无横向溢出；键盘左右/Home/End 可切换并聚焦页签；在空闲压缩输入 `31` 后切页签返回仍保留，保存→恢复默认后回到 `30` 且 profile patch 无残留；命令权限改“仅管理员 + test-admin + /compact 所有人”保存→恢复默认，patch 最终只剩 `botEffort`（两个机器人 max）；按 bot/角色精确清除测试会话，仅目标会话 ID 变化且两个真实机器人会话 ID 不变；700px 宽度下 `flex-direction: column`、页签换行、无横向滚动；浏览器无异常/报错 |
| 思考强度配置页实测（无头 Chromium） | 页面从 Bots 页读到两个机器人（lark/weixin），按模型目录显示 Low/High/Max；把 Weixin 机器人设为 High 保存 → `settings.describe.user` 仅 `botEffort` 一项，profile patch 仅写 `botEffort`；清除后 `user` 为空、patch 覆盖移除、徽标消失 |
| 命令与权限实测（真实 `ctx.waterfall('im/message')`，Weixin 真实 source/会话，假 sender 与回复采集） | 权限模式 `admins`+空名单时：陌生人 `/whoami` 显示“仅管理员与机器人所有者；你不是管理员”；`/help` 带“（需管理员）”标记；`/stop`、`/compact`、`/effort high` 均由 `claw-commands` 直接拒绝（未到达原生，证明前置顺序）；`/status` 由原生 `session-commands` 返回真实会话信息；`/effort` 查看显示 `max（已覆盖）` 与可用 `low / high / max`；机器人所有者（自动管理员）的 `/whoami` 为管理员、`/stop` 交原生返回“没有正在运行的会话。”；所有者 `/effort high` 使配置与在线 Agent 变为 `high`，`/effort max` 恢复 `max`（配置与 Agent 均确认） |
| 思考强度真实生效（诊断插件打开 Weixin dispatcher 会话） | 打开会话 Agent 后 `agent.model.current()` = `{provider:'opencode-go', model:'deepseek-v4.1-flash', reasoningEffort:'high'}`；会话进行中把配置改为 `low` → 实时变为 `low`；恢复默认后回退为无显式 effort。会话日志确认 3 条 `model/selection`（high → low → 无 effort） |

### 12.3 未验证 / 边界

- 自动应答兜底的“模型漏调 `im_reply`”场景尚未做时限内的端到端观测；空闲自动压缩的 30 分钟计时已在真实 IM 会话上多次观测到触发（含上述失败与修复），命令路径/定时逻辑分别有实机与单测覆盖。
- 思考强度的实时生效通过“打开真实 dispatcher Agent + 会话进行中改配置”验证了 `agent.model.select` 写入与实时切换；未在真实下一轮模型请求的 `request/header` 中核对实际发送的 `reasoningEffort`（需真实消息触发，可在下一条微信消息后查看会话日志确认）。
- 命令层通过真实 `ctx.waterfall('im/message')` 与真实 Weixin source/会话验证了前置顺序、拒绝、放行、`/whoami`、`/help`、`/effort`（含配置写入与在线 Agent 切换）与权限配置页；尚未由真实微信用户消息触发一次端到端聊天回复（可在微信里发 `/whoami`、`/help`、`/effort` 验证展示与投递）。诊断用的假消息键会在 `im_session_commands` 留下少量 `/status`、`/stop` 回执（按保留期自动清理）。
- `/effort <level>` 写入配置经由 `ctx.configEditor.edit`，在真实 HTTP 请求上下文中验证成功；若在 HMR 事务内调用会报 “HMR transactions cannot be nested”，正常聊天消息路径不在该上下文中。
- 会话清除验证期间，第一次无头浏览器脚本的选择器误命中外层容器，真实清除了 **lark 机器人**（`bot-e8da1cc76ecb`）的 dispatcher 会话：代数 0→1，新会话 ID `im-cd218f355bcef9500155548afe31d1ac`，旧会话日志 `im-3ff5bca358fb8912f85daf4edc597a62` 仍保留在 `$DSH_HOME/sessions/` 中；微信机器人会话（`im-62111644…`，代数 0）未受影响。旧 lark 上下文目前不在 IM 活跃记录里；如需恢复需停服后把 `im_sessions.json` 中该记录改回旧 sessionId/代数（未自动执行）。
- “一键清除全部机器人会话”按钮的批量重置逻辑由单测覆盖（多机器人、无会话、并发变更、单点失败）；未在真实环境点击该按钮（会同时清除现有两个真实机器人的会话）。布局重做实测只清除了临时诊断机器人的会话，未触碰两个真实机器人；测试完成后临时机器人及其 `im_sessions` 行均已清理。
- 角色预设升级即默认启用：`botAdminPreset` / `botUserPreset` 缺省时解析为 `claw-admin` / `claw-user`，因此安装/升级后所有既有机器人都会走角色路由；第一次消息会为对应角色新建独立会话，原默认会话保留在存储中但不再被使用（除非把该角色设为“跟随 Bots 页”）。实测仅用临时机器人触发了角色会话与角色命令，未向两个真实机器人投递真实消息；两者现有默认会话保持不变（lark `im-1ad19a…` gen 2、weixin `im-2a7ea9…` gen 1）。真实下一条消息起将分别创建 `:admin`/`:user` 会话。
- 角色预设只改变能力组合，模型路由/思考强度/工作目录/`restrict` 仍来自 bot dispatcher；管理员与普通用户使用同一模型路由（若需不同模型需另做角色模型配置，本次不含）。
- 角色会话输出回退：有原生会话记录的微信机器人沿用 `weixin-answer`；有原生会话记录的飞书机器人保留 `output:'none'`（不自动兜底）；只有尚无原生记录的机器人（如新建微信机器人）临时使用 Claw 自带 `claw-role-answer`，因此全新飞书机器人若首条消息即走角色路由，仍会临时自动兜底，直到其建立原生会话；若希望保持原生无兜底行为，可把该角色设为“跟随 Bots 页”或禁用角色预设。
- 角色命令的幂等回执与“跟随原生后切回”标记仅保存在进程内：同一进程内重投会重放回复、切换后首次路由会重置旧角色会话；进程重启后，重投的 `/stop`/passthrough 可能再次执行、切回路由可能恢复切换前角色上下文（`/new`/`/clear` 仍由原生 operationId 保证幂等；可在主聊天 `/new` 或会话页清除）。
- 角色会话在群聊中同样按发送者身份路由（管理员进管理员会话、普通用户进普通用户会话），这正是双会话方案避免上下文重置与串扰的原因；如果运营者希望群聊统一使用普通预设，可把管理员预设改为“跟随 Bots 页”并按需调整，当前没有“群聊专属预设”开关。
- 角色会话按 bot 共享（不是按用户或聊天隔离）：同一 bot 的所有普通用户共用 user 会话、所有管理员共用 admin 会话；会话首个聊天为 home，`/new`、`/clear`、`/status`、`/compact` 需在 home 聊天执行，`/stop` 可在任一绑定聊天执行。同一群聊两个角色回合并发时，兜底渲染器的自发消息追踪按聊天统计，若另一角色在 2 秒内用 `im_reply` 发送过消息，本回合的兜底可能被跳过（模型正常调用 `im_reply` 不受影响）。
- 管理员名单同时是 `claw-admin` 名单：为 `/new`、`/effort` 权限加入 `commandAdmins` 的人也会获得 shell/文件/子代理工具并共享管理员会话；本次未拆分“命令管理员”与“预设管理员”两份名单，文档与页面已明确警告。
- 空闲自动压缩只在真实活动后计时；插件挂载/配置保存仍会对在线托管会话重新 arm 一次计时器，但受可压缩历史阈值约束，不会重复压缩只剩旧 checkpoint 的会话。压缩失败（摘要无法变小、provider 超时等）不自动重试，只记录告警；下一条真实消息或手动 `/compact` 才会再次触发。`minTokens` 现在表示“可压缩历史”（去掉 system prompt 与最后保留节点，默认 8000），不再表示总 prompt pressure；升级后原本很小但 prompt 压力高（系统提示/工具占大头）的会话不再触发空闲压缩，需积累更多对话后才会压缩。手动 `/compact` 仍遵循 DSH 原生规则（保留最后节点、摘要必须严格小于被 shadow 内容），对只剩 checkpoint 的小历史也可能报 “could not produce a useful summary”，真实原因见会话日志 `compaction/end.error`。
- 会话标题以 `fallback` 源写入；同一会话换人发言时会刷新 uid，但改机器人名/改角色预设不会重写已有标题（需要时手动改名）；手动改名（`user` 源）与自动标题（`provider` 源）永不被 Claw 覆盖，也意味着手动改名后不再刷新 uid。标题按 80 字节预算优先截断机器人名，角色与 uid 保留；侧栏每行约 190px，因此角色会话把角色与 uid 放在前面，完整标题（含 bot 名）靠悬停卡片查看；如果运营者更希望 bot 名在前、接受 uid 被截断，可只改 `titleForSession` 的拼接顺序。旧 IM 日志失去 `im_sessions` 记录时按 `<im-chat source>` 归为当前 bot 的原生会话（角色信息只存在于当时的记录中；存活期间已命名的角色会话不受影响）；空白日志、无 envelope、已删除 bot 的日志保持未命名。旧日志的 uid 只能取自 `<im-message from>`（显示名/ CJK 会被忽略；当前两个真实适配器把 uid 写在 `from`，因此旧日志也带 uid；若某适配器写的是显示名，旧会话标题可能没有 uid，直到出现新的 live 发言）。冷会话补标题需要 `sessionTitle` 与 `sessionController` 两个可选服务；缺服务时该会话在下次打开时命名。补写旧未命名 IM 日志会一次性 `resolveAgent` 这些会话（不发起模型请求，但会恢复为 live idle）；大量历史 IM 日志会在首次挂载时逐个恢复。
- 预设能力分层为本次选定的镜像方案（`claw-admin` ≈ standard 去掉插件市场/ Cordis 调用/交付物工具；`claw-user` ≈ chat）；运营者可在 Web 预设编辑器中继续调整这两个声明或其它的自定义预设，Claw 页也可为每个 bot 选择任一声明。
- 飞书通道复用官方 `dsh-im-bundle`，未在本仓库内实现，也未做端到端验证。
- group 聊天的出站引用与多 bot 并发仅按协议/官方 connector 行为推演与单测覆盖。
