/**
 * Client half of dsh-channel-claw: the row's own configuration page on the Plugins page.
 *
 * ## Why this file exists, and why it looks like this
 *
 * Claw tools ships its own configuration page instead of relying on the Settings-generated form. The Plugins page
 * owns the row's page chrome (title, icon, breadcrumb), the accepted configuration values and the ordered write call,
 * and hands them to a `plugins.row.config` entry as the `form` prop:
 *
 *     form.state  — { status, value, base, user, revision, writable }: the Host's accepted values, the user override
 *                   layer (presence marks an override), and the revision that fences the next write.
 *     form.mutate — atomically apply path ops against that revision and resolve `true` only when the Host accepted.
 *
 * That contract is deliberate: the page never imports `@deepseek-ai/dsh-client-ui-settings` (cross-plugin value
 * imports are forbidden and would couple the bundle to one UI build), never talks to the settings RPC itself, and
 * therefore keeps working when the Host's form moves to another client package. It also means the page cannot drift
 * from the form validation the Host performs on write.
 *
 * ## Layout: one focused panel per tab, rows instead of a narrow stacked form
 *
 * The Plugins detail page offers a wide content column (about 960px in the shipped web shell), but the settings
 * groups are independent tasks. Stacking all of them as narrow 640px cards made the page very long, left dead space
 * on the right and stretched selects across the full width of the card. The page therefore uses the available width
 * (`max-width: 960px`) and a tab bar: Agent presets, Reasoning effort, Bot sessions, Commands & permissions, Idle
 * compaction. Only the selected group renders, keeping each task short; drafts live in the page component, so
 * switching tabs keeps unsaved edits. Each group is one card whose rows align identity/description on the left and
 * the control on the right; the action footer (save/reset/status) stays inside the card. Small screens collapse rows
 * to a single column. The tab list is a real ARIA tablist (arrow/Home/End keys move between tabs) and uses
 * `data-claw-tab` attributes so automated checks can address tabs/panels/controls deterministically.
 *
 * ## Agent presets section
 *
 * The first tab chooses the two role presets Claw tools ships: `claw-admin` for admins (the bot owner plus
 * `commandAdmins`) and `claw-user` for everyone else. Each bot row has two dropdowns fed by the optional
 * `remote.agentPresets` roster (the same roster the Bots page uses), with "Follow Bots page" (`''`) as the first
 * option and a free-text fallback when the roster cannot be read. Absent map entries mean the built-in defaults;
 * entries equal to a default are omitted on save so returning to defaults leaves no empty override in the profile
 * patch. The Host routes messages by sender role into independent dispatcher sessions using the chosen presets; the
 * `presetHint` copy and the docs explain that commands then act only on the sender's own role session.
 *
 * ## Why all settings are edited live
 *
 * The Host plugin declares `idleMs` and `minTokens` as volatile. A volatile write commits the new values into the
 * running plugin and emits `loader/volatile-update`; the plugin re-arms its timers, so saving here takes effect on the
 * next idle window without remounting the plugin and without dropping the timers of other sessions. The copy under the
 * Save button says so; keep that promise true if the Host fields ever stop being volatile.
 *
 * ## Bot model effort section
 *
 * The effort tab lists the bots from the official Bots page (via the `imConnector` Remote's `watch` stream) and
 * lets the user pick a reasoning effort for each bot's answering agent. Bot data is not part of this row's form, so
 * it is read through the optional `remote.imConnector` / `remote.models` child injection and cached in the page's
 * local state; the read-only model catalog supplies the exact levels the bot's provider/model advertises. The
 * selected levels are stored in this row's volatile `botEffort` map keyed by source id (`im-connector:bot-…`), and
 * the Host plugin applies them to the dispatcher agents without changing the native Bots page. When the Bots page or
 * model catalog is not mounted, the tab explains why it cannot list bots and still allows clearing overrides.
 *
 * ## Commands & permissions section
 *
 * The commands tab edits the command policy consumed by the host's prepended `im/message` listener: the global
 * access mode for privileged commands, the admin sender ids (one per line; `/whoami` exposes the id) and optional
 * per-command overrides for `/stop`, `/new`, `/clear`, `/compact` and `/effort <level>`. These fields are volatile
 * row configuration like the others, so saving reconfigures the running command gate without a remount. Admin
 * entries and rule values are free-form ids/levels from the operator; the host validates nothing here because
 * matching happens against real message senders, and an unknown rule key is ignored by the command layer.
 *
 * ## Bot-sessions section
 *
 * The sessions tab groups each connector bot with its native, admin and normal-user dispatcher sessions (role
 * presets create independent admin/user sessions). Each session, each bot and all bots can be cleared in one click.
 * Listing and clearing go through the Host's authenticated same-origin connection route
 * `GET/POST /api/claw-tools/sessions` rather than a generated Remote: the row is plain ESM, and the browser already
 * holds an authenticated same-origin connection. The Host resets sessions with the native `im.sessions.reset`
 * (equivalent to `/new`); this page only confirms the result and reloads the list. Clear buttons carry
 * `data-claw-clear="<sourceId>|<role>"` (one session), `data-claw-clear="<sourceId>"` (all sessions of one bot) or
 * `data-claw-clear="all"` so the target is explicit in tests and tooling. When the route is absent (a non-web
 * composition) or the request fails, the tab explains the failure instead of hiding the button.
 *
 * ## Units and drafts
 *
 * The Host stores `idleMs` in milliseconds while a person thinks in minutes. The page converts at the boundary
 * (minutes × 60000 on save, ms / 60000 on load) and validates the integer range itself so a bad value is caught before
 * a round trip. Inputs hold strings because React's controlled number inputs otherwise swallow partial input
 * ("1" → backspace → ""). The draft resets whenever the accepted revision changes, including after a save, reset or
 * an external write: the form always shows what the Host actually accepted, never a stale edit.
 *
 * ## Styling and localisation
 *
 * Styles use the documented Theme CSS variables (`--dsw-alias-*`) so light/dark themes apply without a stylesheet
 * import. They live in one component-local `<style>` element rendered with the page root, which gives hover,
 * focus-visible, disabled and responsive rules the module loader's CSS-less bundle otherwise cannot express; the
 * element is owned by React and disappears when the page unmounts. All selectors are scoped under `.claw-` class
 * names so nothing leaks into other Plugins pages. Both dictionaries are registered under the `channelClaw` locale
 * namespace; `props.t` comes from the slot's `locale` option and falls back to the built-in Chinese dictionary if a
 * deployment runs without a locale service.
 */
window.__ModuleLoader__.load({
  id: '@dsh-channel/dsh-channel-claw',
  factory(require) {
    // Only `react` is imported: the client module loader resolves it from the page's shared module table, which is
    // also why `require` is used here instead of ESM imports.
    const React = require('react')
    const h = React.createElement

    /** Slot locale namespace; must match the `locale: NS` registration option. */
    const NS = 'channelClaw'
    /** Defaults mirror the Host plugin's Config defaults so the page renders sensibly before the form arrives. */
    const DEFAULT_IDLE_MS = 30 * 60 * 1000
    const DEFAULT_MIN_TOKENS = 8000
    /** Matches the Host schema's 7-day sanity bound; minutes rather than ms because the field is minutes. */
    const MAX_MINUTES = 7 * 24 * 60
    /** Built-in Claw presets (declared in cordis.patch.yml); absent map entries resolve to these on the Host. */
    const DEFAULT_ADMIN_PRESET = 'claw-admin'
    const DEFAULT_USER_PRESET = 'claw-user'

    // Flat dictionaries with `{name}` placeholders: the locale service interpolates values, and the `format` fallback
    // below uses the same syntax so both paths behave identically.
    const zh = {
      summary: '静默 {minutes} 分钟后压缩 · 可压缩历史低于 {tokens} tokens 不压缩',
      summaryDefault: '静默 30 分钟后压缩 · 可压缩历史低于 8000 tokens 不压缩',
      pageIntro: '所有保存均立即生效，无需重启插件。',
      tabsLabel: 'Claw tools 设置分区',
      tabPresets: 'Agent 预设',
      tabEffort: '思考强度',
      tabSessions: '机器人会话',
      tabPermissions: '命令与权限',
      tabCompaction: '空闲压缩',
      presetIntro: '为管理员和普通用户分别选择 Agent 预设。默认管理员用 claw-admin（shell、文件、网络、技能、子代理等），普通用户用 claw-user（安全对话与网页查询）；两者各自使用独立会话与上下文，按发送者身份自动路由。选择「跟随 Bots 页」则使用该机器人在 Bots 页的当前预设。管理员 = 机器人所有者 + 命令与权限中的管理员发送者 ID。',
      presetRefresh: '刷新',
      presetLoading: '正在读取机器人与预设列表…',
      presetUnavailable: '未挂载 Bots 页（IM 连接器界面），无法列出机器人；仍可恢复默认。',
      presetError: '读取机器人失败：{message}',
      presetNoBots: '还没有机器人；请先在 Bots 页创建。',
      presetAdminLabel: '管理员预设',
      presetUserLabel: '普通用户预设',
      presetNativeLabel: 'Bots 页预设：{preset}',
      presetFollowNative: '跟随 Bots 页（{preset}）',
      presetFallbackPlaceholder: '预设 id（留空跟随 Bots 页）',
      presetHint: '预设只决定 Agent 的能力组合；模型路由与思考强度仍按本页「思考强度」和 Bots 页配置。角色会话里 /new、/clear、/stop、/status、/context、/compact 只作用于发送者自己的角色会话；缺省条目使用内置 claw-admin / claw-user，只有明确选择「跟随 Bots 页」的角色保持原生分发与命令行为。',
      presetFallbackHint: '预设列表不可用时可直接填写 preset id；留空表示跟随 Bots 页当前预设。',
      presetNoDispatcher: '该机器人尚未在 Bots 页配置回答 Agent（dispatcher），角色预设暂不生效；请先在 Bots 页选择回答 Agent。',
      presetSave: '保存 Agent 预设',
      presetReset: '全部恢复默认',
      presetSaved: '已保存，立即生效',
      intro: '当 IM 机器人会话在一段时间内没有新消息时，自动在会话内执行 /compact 压缩历史，让下一次消息从更短、可缓存的上下文开始。只作用于 IM 托管会话（飞书 / 微信等机器人），不触碰普通 Web 会话。',
      idleLabel: '静默窗口',
      idleHint: '一条消息之后，多久没有任何新活动触发压缩。正在运行的对话不会被中断，会顺延一个窗口。',
      tokensLabel: '最小可压缩历史',
      tokensHint: '可压缩历史（当前会话去掉系统提示与最后一条保留消息）小于该值时不做压缩，避免对很小的历史重做摘要。',
      unitMinutes: '分钟',
      unitTokens: 'tokens',
      overridden: '已覆盖',
      save: '保存',
      reset: '恢复默认',
      saving: '正在保存…',
      saved: '已保存，立即生效（无需重启）',
      refused: '保存被拒绝，已恢复为 Host 上的当前值',
      failed: '保存失败：{message}',
      invalidMinutes: '请输入 1–{max} 之间的整数分钟',
      invalidTokens: '请输入不小于 0 的整数',
      loading: '正在读取配置…',
      unavailable: '当前 Host 未提供该插件的配置表单。',
      readonly: '当前配置为只读，无法从页面修改。',
      noForm: '该配置页缺少 Host 表单数据。',
      effortSection: '思考强度',
      effortIntro: '为每个机器人的回答 Agent 选择思考强度（如 Low / High / Max）。留空表示跟随模型默认（原生行为）。Host 会按该机器人 dispatcher 的模型路由校验；保存后对已打开的会话立即生效，并在每次会话创建或恢复时应用。',
      effortDefault: '跟随模型默认',
      effortNone: '该模型未声明思考强度，无法设置。',
      effortNoDispatcher: '未配置回答 Agent（dispatcher），暂无可设置的模型。',
      effortPlaceholder: '如 high / max（留空跟随模型默认）',
      effortSave: '保存思考强度',
      effortReset: '全部恢复默认',
      effortSaved: '已保存，立即生效',
      effortHint: '无法读取模型目录时可手动填写 effort id；Host 会校验，不支持的级别会被跳过并记录警告。',
      effortLoading: '正在读取机器人与模型目录…',
      effortUnavailable: '未挂载 Bots 页（IM 连接器界面），无法列出机器人；仍可恢复默认。',
      effortError: '读取机器人与模型失败：{message}',
      effortRefresh: '刷新',
      effortNoBots: '还没有机器人；请先在 Bots 页创建。',
      permSection: '命令与权限',
      permIntro: '内建命令只响应已 @ 机器人的斜杠命令。只读命令（/help、/status、/whoami、/effort 查看）始终所有人可用；特权命令（/stop、/new、/clear、/compact、/effort 设置）按以下规则控制，不修改原生 IM 命令插件。',
      permAccessLabel: '特权命令权限',
      permAccessAll: '所有人可执行（原生默认）',
      permAccessAdmins: '仅管理员与机器人所有者',
      permAdminsLabel: '管理员发送者 ID（每行一个）',
      permAdminsHint: '支持用户 ID（ou_xxx、o9cq…@im.wechat）、平台:用户ID（weixin:o9cq…）或 botId|用户ID；聊天里发 /whoami 可查看发送者 ID。机器人所有者（Bots 页记录）自动视为管理员。注意：管理员发送者 ID 同时决定谁使用 claw-admin 预设（shell、文件、子代理等管理工具），请只添加可信任的人。',
      permRulesLabel: '按命令覆盖（可选）',
      permRulesHint: '留空跟随上面的全局权限；也可按命令单独放宽或收紧。',
      permRuleFollow: '跟随全局',
      permRuleAll: '所有人',
      permRuleAdmins: '仅管理员',
      permCmdStop: '停止会话 /stop',
      permCmdNew: '新建会话 /new',
      permCmdClear: '清除会话 /clear',
      permCmdCompact: '压缩上下文 /compact',
      permCmdEffort: '设置思考强度 /effort <级别>',
      permSave: '保存命令权限',
      permReset: '恢复默认权限',
      permSaved: '已保存，立即生效',
      permHint: '管理员名单与权限规则即时生效；清空名单时请先确认机器人所有者可用（或保留一条管理员 ID）。',
      sessionSection: '机器人会话',
      sessionIntro: '一键清除机器人对话的会话上下文（dispatcher）：默认、管理员、普通用户各自独立，清除后相当于在聊天里发送 /new，下一次消息会开启全新的上下文。不会删除历史日志，也不会改动机器人配置、登录凭据或聊天准入。',
      sessionLoading: '正在读取机器人会话…',
      sessionLoadError: '读取机器人会话失败：{message}',
      sessionRefresh: '刷新会话状态',
      sessionIdLabel: '会话',
      sessionChats: '绑定 {chats} 个聊天',
      sessionNoSession: '暂无会话（机器人还没有收到过消息，或尚未配置回答 Agent）。',
      sessionStatusRunning: '运行中',
      sessionStatusIdle: '在线空闲',
      sessionStatusCold: '未连接（冷会话）',
      sessionRoleNative: '默认',
      sessionRoleAdmin: '管理员',
      sessionRoleUser: '普通用户',
      sessionBotClear: '清除此机器人全部会话',
      sessionClearOne: '清除此会话',
      sessionClearAll: '一键清除全部机器人会话',
      sessionClearing: '正在清除…',
      sessionCleared: '已清除 {count} 个机器人会话，下一轮消息将使用新上下文。',
      sessionNothing: '没有可清除的会话。',
      sessionClearError: '清除会话失败：{message}',
      sessionClearPartial: '已清除 {count} 个会话，但有 {failed} 个未能清除（可能已在别处更新或重置失败）',
      sessionClearFailed: '有 {failed} 个会话未能清除（可能已在别处更新或重置失败）',
      sessionHint: '清除按钮只作用于当前机器人列表中的 dispatcher 会话（默认、管理员、普通用户各自独立），等同原生 /new；正在运行的回合会被取消。',
      sessionNoBots: '当前没有机器人。',
    }
    const en = {
      summary: 'Compacts after {minutes} min idle · skips compactable history below {tokens} tokens',
      summaryDefault: 'Compacts after 30 min idle · skips compactable history below 8000 tokens',
      pageIntro: 'All saves apply immediately, with no plugin restart.',
      tabsLabel: 'Claw tools sections',
      tabPresets: 'Agent presets',
      tabEffort: 'Reasoning effort',
      tabSessions: 'Bot sessions',
      tabPermissions: 'Commands & permissions',
      tabCompaction: 'Idle compaction',
      presetIntro: 'Pick an Agent preset for admins and normal users separately. By default admins use claw-admin (shell, files, web, skills, subagents, …) and everyone else uses claw-user (safe chat and web lookup); each role gets its own session and context, routed by sender identity. Choosing "Follow Bots page" uses the bot\'s current Bots-page preset. Admins are the bot owner plus the admin sender IDs from Commands & permissions.',
      presetRefresh: 'Refresh',
      presetLoading: 'Reading bots and preset roster…',
      presetUnavailable: 'The Bots page (IM connector UI) is not mounted, so bots cannot be listed; overrides can still be reset.',
      presetError: 'Reading bots failed: {message}',
      presetNoBots: 'No bots yet; create one on the Bots page first.',
      presetAdminLabel: 'Admin preset',
      presetUserLabel: 'Normal user preset',
      presetNativeLabel: 'Bots page preset: {preset}',
      presetFollowNative: 'Follow Bots page ({preset})',
      presetFallbackPlaceholder: 'Preset id (empty follows Bots page)',
      presetHint: 'Presets only choose an agent\'s capability composition; model route and reasoning effort still come from the Reasoning effort tab and the Bots page. In role sessions /new, /clear, /stop, /status, /context and /compact only act on the sender\'s own role session; absent entries use the built-in claw-admin / claw-user, and only roles explicitly set to Follow Bots page keep native dispatch and command behaviour.',
      presetFallbackHint: 'When the preset roster is unavailable, type a preset id manually; empty follows the Bots page preset.',
      presetNoDispatcher: 'This bot has no answering agent (dispatcher) on the Bots page yet, so role presets do not apply; choose an answering agent there first.',
      presetSave: 'Save agent presets',
      presetReset: 'Reset all to default',
      presetSaved: 'Saved; takes effect immediately',
      intro: 'When an IM bot conversation sees no new message for a while, /compact runs inside the session so the next message starts from a shorter, cacheable context. Only hosted IM sessions (Feishu / Weixin bots) are touched; ordinary Web sessions are never compacted.',
      idleLabel: 'Idle window',
      idleHint: 'How long a conversation waits without any new activity before compaction. A running turn is never interrupted; the attempt is deferred by one window.',
      tokensLabel: 'Minimum compactable history',
      tokensHint: 'Compactable history (the conversation minus its system prompt and the retained last message) below this value is left alone: re-summarising a tiny history cannot shrink it and only costs a summary request.',
      unitMinutes: 'min',
      unitTokens: 'tokens',
      overridden: 'Overridden',
      save: 'Save',
      reset: 'Reset to default',
      saving: 'Saving…',
      saved: 'Saved; takes effect immediately without a restart',
      refused: 'Save was refused; restored the value currently on the Host',
      failed: 'Save failed: {message}',
      invalidMinutes: 'Enter a whole number of minutes between 1 and {max}',
      invalidTokens: 'Enter a whole number of tokens at least 0',
      loading: 'Reading configuration…',
      unavailable: 'This Host does not serve a configuration form for the plugin.',
      readonly: 'Configuration is read-only on this Host.',
      noForm: 'This configuration page received no Host form.',
      effortSection: 'Reasoning effort',
      effortIntro: 'Pick a thinking level (for example Low / High / Max) for each bot\'s answering agent. Leave it empty to follow the model default (native behaviour). The Host validates the level against the bot dispatcher\'s model route; a save applies to open sessions immediately and to every session creation or resume.',
      effortDefault: 'Model default',
      effortNone: 'This model advertises no reasoning levels.',
      effortNoDispatcher: 'No answering agent (dispatcher) configured; no model to set an effort for.',
      effortPlaceholder: 'e.g. high / max (empty follows the model default)',
      effortSave: 'Save reasoning effort',
      effortReset: 'Reset all to default',
      effortSaved: 'Saved; takes effect immediately',
      effortHint: 'When the model catalog is unavailable, type the effort id manually; the Host validates it and skips unsupported levels with a warning.',
      effortLoading: 'Reading bots and model catalog…',
      effortUnavailable: 'The Bots page (IM connector UI) is not mounted, so bots cannot be listed; overrides can still be reset.',
      effortError: 'Reading bots and models failed: {message}',
      effortRefresh: 'Refresh',
      effortNoBots: 'No bots yet; create one on the Bots page first.',
      permSection: 'Commands & permissions',
      permIntro: 'Built-in commands only answer addressed slash commands. Read-only commands (/help, /status, /whoami, viewing /effort) stay open to everyone; privileged commands (/stop, /new, /clear, /compact, setting /effort) follow the rules below. The native IM commands plugin is not modified.',
      permAccessLabel: 'Privileged command access',
      permAccessAll: 'Everyone (native default)',
      permAccessAdmins: 'Admins and the bot owner only',
      permAdminsLabel: 'Admin sender IDs (one per line)',
      permAdminsHint: 'Accepts a bare user id (ou_xxx, o9cq…@im.wechat), platform:userId (weixin:o9cq…), or botId|userId. Send /whoami in the chat to see your sender id. The bot owner recorded on the Bots page always counts as an admin. Note: admin sender IDs also decide who gets the claw-admin preset (shell, files, subagents and other operator tools); only add people you trust.',
      permRulesLabel: 'Per-command overrides (optional)',
      permRulesHint: 'Empty follows the global access above; use an override to open or restrict one command.',
      permRuleFollow: 'Follow global',
      permRuleAll: 'Everyone',
      permRuleAdmins: 'Admins only',
      permCmdStop: 'Stop sessions /stop',
      permCmdNew: 'New session /new',
      permCmdClear: 'Clear session /clear',
      permCmdCompact: 'Compact history /compact',
      permCmdEffort: 'Set effort /effort <level>',
      permSave: 'Save command permissions',
      permReset: 'Reset command permissions',
      permSaved: 'Saved; takes effect immediately',
      permHint: 'The admin list and rules apply immediately. When clearing the list, keep at least one admin id unless the bot has a recorded owner.',
      sessionSection: 'Bot sessions',
      sessionIntro: 'Clear one or all bot conversation contexts (dispatcher sessions) in one click. Native, admin and normal-user sessions are independent; clearing is equivalent to sending /new in the chat: the next message starts a fresh context. History logs are kept; bot configuration, credentials and chat access are untouched.',
      sessionLoading: 'Reading bot sessions…',
      sessionLoadError: 'Reading bot sessions failed: {message}',
      sessionRefresh: 'Refresh sessions',
      sessionIdLabel: 'Session',
      sessionChats: '{chats} chat(s) bound',
      sessionNoSession: 'No session yet (the bot has not received a message, or has no answering agent configured).',
      sessionStatusRunning: 'running',
      sessionStatusIdle: 'online, idle',
      sessionStatusCold: 'cold (not connected)',
      sessionRoleNative: 'Default',
      sessionRoleAdmin: 'Admin',
      sessionRoleUser: 'User',
      sessionBotClear: 'Clear all sessions of this bot',
      sessionClearOne: 'Clear session',
      sessionClearAll: 'Clear all bot sessions',
      sessionClearing: 'Clearing…',
      sessionCleared: 'Cleared {count} bot session(s); the next message starts a new context.',
      sessionNothing: 'Nothing to clear.',
      sessionClearError: 'Clearing sessions failed: {message}',
      sessionClearPartial: 'Cleared {count} session(s), but {failed} did not clear (changed elsewhere or reset failed)',
      sessionClearFailed: '{failed} session(s) did not clear (changed elsewhere or reset failed)',
      sessionHint: 'Clear buttons only touch dispatcher sessions of the listed bots (native, admin and normal-user sessions are independent), equivalent to native /new; a running turn is cancelled.',
      sessionNoBots: 'No bots.',
    }

    /** Interpolate one dictionary entry; unknown keys stay visible so a missing translation is noticeable in review. */
    function format(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match))
    }

    /**
     * Map the accepted Host section into the two string drafts the inputs hold.
     *
     * Absent or non-numeric values fall back to the plugin defaults rather than "0": the Host may be mid-load or a
     * deployment may compose a schema without defaults, and an empty form is worse than the documented default.
     */
    function syncFrom(state) {
      const value = state && state.value && typeof state.value === 'object' ? state.value : {}
      const idleMs = Number.isFinite(value.idleMs) ? value.idleMs : DEFAULT_IDLE_MS
      const minTokens = Number.isFinite(value.minTokens) ? value.minTokens : DEFAULT_MIN_TOKENS
      return {
        minutes: String(Math.max(1, Math.round(idleMs / 60000))),
        minTokens: String(Math.max(0, Math.round(minTokens))),
      }
    }

    /** Structural equality for plain JSON values (the form values are plain data). */
    function sameJson(left, right) {
      if (left === right) return true
      try {
        return JSON.stringify(left) === JSON.stringify(right)
      } catch {
        return false
      }
    }

    /**
     * Whether the user layer overrides `field` with a value that differs from the inherited base.
     *
     * The Host marks a field overridden by its presence in `form.state.user`, even when the value equals the default.
     * The settings write path can leave such equal-to-base entries behind after resetting one field while another
     * override remains (it serializes the whole next section), so the page additionally compares with `state.base` to
     * badge only real changes; otherwise a freshly reset field would still read "Overridden". The Reset button follows
     * the same predicate, because resetting a field already equal to its default is a no-op.
     */
    function overridden(state, field) {
      const user = state && state.user && typeof state.user === 'object' ? state.user : {}
      if (!Object.prototype.hasOwnProperty.call(user, field)) return false
      const base = state && state.base && typeof state.base === 'object' ? state.base : {}
      return !sameJson(user[field], base[field])
    }

    /**
     * Readers for the bot-dependent sections, filled by the optional `remote.imConnector` / `remote.models` /
     * `remote.agentPresets` child injections in `apply`. Kept in one module-scoped object because
     * `plugins.row.config` passes the component only the Host form; a single page instance exists per browser page,
     * and each reader is cleared when its optional child is disposed.
     */
    const pageServices = {
      loadBots: undefined,
      loadCatalog: undefined,
      loadPresets: undefined,
    }

    /** Authenticated same-origin route the Host plugin registers for bot-session listing/clearing. */
    const SESSIONS_PATH = '/api/claw-tools/sessions'

    /** Fetch the bot-session list from the Host route; non-2xx and protocol errors reject with a readable message. */
    async function fetchBotSessions() {
      const response = await fetch(SESSIONS_PATH, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = await response.json()
      if (!body || body.ok !== true || !Array.isArray(body.bots)) throw new Error('unexpected response')
      return body.bots
    }

    /**
     * Ask the Host to clear sessions: `{}` clears all, `{ sourceId }` all sessions of one bot, and
     * `{ sourceId, role }` one dispatcher session. Resolves the result body.
     */
    async function clearBotSessions(payload = {}) {
      const response = await fetch(SESSIONS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok !== true) throw new Error(body && body.error ? body.error : `HTTP ${response.status}`)
      return body
    }

    /** Reject after `ms` so the page never hangs on a stream that does not answer. */
    function withTimeout(promise, ms, message) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), ms)
        promise.then(
          (value) => { clearTimeout(timer); resolve(value) },
          (error) => { clearTimeout(timer); reject(error) },
        )
      })
    }

    /**
     * Read the current bot list from the IM connector's `watch` stream.
     *
     * `watch` is a stream method: the first snapshot already carries every stored bot, so the stream is cancelled
     * and disposed right after that snapshot. A timeout/error rejects so the page can show the reason instead of an
     * empty list that would look like "no bots".
     */
    async function readBots(remote) {
      const controller = new AbortController()
      let handle
      try {
        handle = remote.imConnector.watch(controller.signal)
        const snapshot = await withTimeout((async () => {
          for await (const value of handle) return value
          return undefined
        })(), 6000, 'IM bots stream did not answer')
        return Array.isArray(snapshot?.bots) ? snapshot.bots : []
      } finally {
        controller.abort()
        try { handle?.dispose?.() } catch {}
      }
    }

    /** Read the Host model catalog, or null when the catalog call is not available/refused. */
    async function readCatalog(remote) {
      const result = await withTimeout(remote.models.catalog(), 6000, 'model catalog did not answer')
      return result && result.ok ? result.value : null
    }

    /**
     * Read the Agent preset roster (the same roster the Bots page uses), or null when unavailable.
     *
     * Broken declarations are filtered out like the Bots page does; the page still offers a free-text fallback when
     * the whole roster cannot be read, so an operator can type a preset id manually.
     */
    async function readPresets(remote) {
      const result = await withTimeout(remote.agentPresets.list(), 6000, 'agent preset roster did not answer')
      if (!result || result.ok !== true || !result.value || !Array.isArray(result.value.presets)) return null
      const usable = result.value.presets
        .filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.broken === undefined)
        .map(row => ({ id: row.id, name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id }))
      // An all-broken/empty roster is as unusable as an unreadable one: switch to text ids and say why, instead of
      // presenting an empty select that hides the misconfiguration.
      return usable.length === 0 ? null : usable
    }

    /** Source id of one bot, the key of its admission rule and of its `botEffort` override. */
    function sourceIdOf(bot) {
      return `im-connector:${bot.id}`
    }

    /** Draft of the per-bot effort map from the accepted Host section (empty strings omitted). */
    function effortDraftFrom(state) {
      const raw = state && state.value && typeof state.value === 'object' ? state.value.botEffort : undefined
      const draft = {}
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw)) {
          if (typeof value === 'string' && value.trim() !== '') draft[key] = value.trim()
        }
      }
      return draft
    }

    /** Raw user-layer `botEffort` map, used to mark per-bot overrides. */
    function userEffortMap(state) {
      const user = state && state.user && typeof state.user === 'object' ? state.user.botEffort : undefined
      return user && typeof user === 'object' && !Array.isArray(user) ? user : {}
    }

    /** Command names that can carry a per-command permission override (mirrors GUARDED_COMMANDS on the host). */
    const PERMISSION_COMMANDS = ['stop', 'new', 'clear', 'compact', 'effort']

    /** Draft of the command-permission section from the accepted Host values. `rules[name] === ''` follows global. */
    function permissionDraftFrom(state) {
      const value = state && state.value && typeof state.value === 'object' ? state.value : {}
      const access = value.commandAccess === 'admins' ? 'admins' : 'all'
      const admins = Array.isArray(value.commandAdmins)
        ? value.commandAdmins.filter(entry => typeof entry === 'string')
        : []
      const rawRules = value.commandRules && typeof value.commandRules === 'object' && !Array.isArray(value.commandRules)
        ? value.commandRules
        : {}
      const rules = {}
      for (const name of PERMISSION_COMMANDS) {
        const rule = rawRules[name]
        rules[name] = rule === 'all' || rule === 'admins' ? rule : ''
      }
      return { access, adminsText: admins.join('\n'), rules }
    }

    /** Read one role-preset map, keeping explicit empty strings (they mean "follow the Bots-page preset"). */
    function presetMapFrom(raw) {
      const map = {}
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [sourceId, value] of Object.entries(raw)) {
          if (typeof value === 'string') map[sourceId] = value.trim()
        }
      }
      return map
    }

    /** Draft of the two role-preset maps from the accepted Host values (absent entries fall back at render time). */
    function presetDraftFrom(state) {
      const value = state && state.value && typeof state.value === 'object' ? state.value : {}
      return {
        admin: presetMapFrom(value.botAdminPreset),
        user: presetMapFrom(value.botUserPreset),
      }
    }

    /** Built-in default preset of one role; an absent map entry uses it. */
    function defaultPresetOf(role) {
      return role === 'admin' ? DEFAULT_ADMIN_PRESET : DEFAULT_USER_PRESET
    }

    /**
     * Whether one bot's role preset differs from the inherited base in the user layer.
     *
     * The map is compared per key instead of whole-dict so one bot's override does not badge every bot; an explicit
     * `''` (follow Bots page) is an override when the base has no such entry.
     */
    function presetOverridden(state, role, sourceId) {
      const field = role === 'admin' ? 'botAdminPreset' : 'botUserPreset'
      const user = state && state.user && typeof state.user === 'object' ? presetMapFrom(state.user[field]) : {}
      if (!Object.prototype.hasOwnProperty.call(user, sourceId)) return false
      const base = state && state.base && typeof state.base === 'object' ? presetMapFrom(state.base[field]) : {}
      return user[sourceId] !== base[sourceId]
    }

    /**
     * Advertised reasoning choices for one bot route from the model catalog.
     *
     * Three outcomes: `ready` with concrete levels; `none` when the model is known but advertises no reasoning
     * metadata; `unavailable` when the catalog failed, lacks the provider/model, or the route is not configured —
     * the page then falls back to a free-text effort id, and the Host still validates it.
     */
    function effortChoices(catalog, provider, model) {
      if (!catalog || !Array.isArray(catalog.groups)) return { status: 'unavailable', efforts: [] }
      const group = catalog.groups.find(entry => entry.id === provider)
      const entry = group && Array.isArray(group.models) ? group.models.find(item => item.id === model) : undefined
      if (!entry) return { status: 'unavailable', efforts: [] }
      const reasoning = entry.reasoning
      if (!reasoning || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) return { status: 'none', efforts: [] }
      return { status: 'ready', efforts: reasoning.efforts }
    }

    /**
     * Component-local stylesheet for the page.
     *
     * Why a `<style>` element instead of inline style objects: the previous inline-only version could not express
     * hover, focus-visible, disabled or responsive rules, so every control looked flat and rows could not reflow on
     * narrow screens. A single `<style>` child of the root is owned by React (removed with the page) and is accepted
     * by the bundle loader, which has no CSS pipeline. Every class is namespaced `.claw-*` so styles cannot leak into
     * the Plugins shell or other plugin pages. Colours are Theme CSS variables only, so light/dark themes work
     * unchanged.
     */
    const PAGE_CSS = `
.claw-page { display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 960px; min-width: 0; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.6; }
.claw-topline { display: flex; align-items: flex-start; gap: 8px; margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; }
.claw-status-dot { flex: 0 0 auto; width: 6px; height: 6px; margin-top: 6px; border-radius: 50%; background: var(--dsw-alias-state-success-primary); }
.claw-notice { margin: 0; padding: 8px 12px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; }
.claw-tabs { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.claw-tab { display: inline-flex; align-items: center; gap: 6px; appearance: none; margin: 0 0 -1px; padding: 9px 12px; border: none; border-bottom: 2px solid transparent; border-radius: 8px 8px 0 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; transition: color .12s ease, background .12s ease, border-color .12s ease; }
.claw-tab:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); }
.claw-tab[aria-selected="true"] { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-brand-primary); font-weight: 600; }
.claw-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.claw-tab-count { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 500; line-height: 1; }
.claw-panel { display: flex; flex-direction: column; min-width: 0; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.claw-panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 14px 18px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.claw-panel-desc { margin: 0; max-width: 760px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.65; }
.claw-rows { display: flex; flex-direction: column; min-width: 0; }
.claw-row { display: flex; align-items: center; gap: 24px; min-width: 0; padding: 14px 18px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.claw-row:last-child { border-bottom: none; }
.claw-row-main { display: flex; flex: 1 1 auto; flex-direction: column; gap: 4px; min-width: 0; }
.claw-row-title { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0; }
.claw-row-label { color: var(--dsw-alias-label-primary); font-weight: 500; overflow-wrap: anywhere; }
.claw-row-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.55; }
.claw-row-control { display: flex; flex: 0 0 auto; align-items: center; gap: 8px; }
.claw-field-block { display: flex; flex-direction: column; gap: 7px; padding: 14px 18px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.claw-field-block .claw-textarea { width: 100%; max-width: 720px; }
.claw-empty { padding: 22px 18px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.claw-empty--error { color: var(--dsw-alias-state-error-primary); }
.claw-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.claw-invalid { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.claw-badge { display: inline-flex; align-items: center; height: 20px; padding: 0 7px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 500; white-space: nowrap; }
.claw-badge--override { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); color: var(--dsw-alias-brand-primary); }
.claw-route { min-width: 0; padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; overflow-wrap: anywhere; }
.claw-meta { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.claw-code { color: var(--dsw-alias-label-secondary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; overflow-wrap: anywhere; }
.claw-pill { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 500; white-space: nowrap; }
.claw-pill--ok { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, transparent); color: var(--dsw-alias-state-success-primary); }
.claw-pill--warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); color: var(--dsw-alias-state-warn-primary); }
.claw-input, .claw-select, .claw-textarea { box-sizing: border-box; font: inherit; font-size: 13px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; transition: border-color .12s ease, box-shadow .12s ease; }
.claw-input { width: 150px; height: 34px; padding: 0 10px; }
.claw-input--num { width: 110px; text-align: right; font-variant-numeric: tabular-nums; }
.claw-input--effort { width: 230px; }
.claw-select { min-width: 200px; max-width: 100%; height: 34px; padding: 0 8px; cursor: pointer; }
.claw-select--sm { min-width: 150px; height: 32px; font-size: 12.5px; }
.claw-select--wide { min-width: 0; width: 100%; }
.claw-textarea { width: 100%; min-height: 76px; padding: 8px 10px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.55; }
.claw-input:hover:not(:disabled), .claw-select:hover:not(:disabled), .claw-textarea:hover:not(:disabled) { border-color: var(--dsw-alias-label-secondary); }
.claw-input:focus, .claw-select:focus, .claw-textarea:focus { outline: none; border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent); }
.claw-input:disabled, .claw-select:disabled, .claw-textarea:disabled { opacity: .55; cursor: not-allowed; }
.claw-input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
.claw-unit { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.claw-subhead { display: flex; flex-direction: column; gap: 2px; padding: 13px 18px 8px; border-top: 1px solid var(--dsw-alias-border-l1); }
.claw-subtitle { color: var(--dsw-alias-label-primary); font-size: 12.5px; font-weight: 600; }
.claw-rules { display: flex; flex-direction: column; padding: 0 18px; }
.claw-rule-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 7px 0; border-bottom: 1px dashed var(--dsw-alias-border-l1); }
.claw-rule-row:last-child { border-bottom: none; padding-bottom: 12px; }
.claw-rule-label { color: var(--dsw-alias-label-primary); font-size: 12.5px; }
.claw-panel-foot { display: flex; flex-direction: column; gap: 8px; padding: 13px 18px 14px; border-top: 1px solid var(--dsw-alias-border-l1); background: color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent); }
.claw-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.claw-status { font-size: 12px; line-height: 1.5; }
.claw-status--ok { color: var(--dsw-alias-state-success-primary); }
.claw-status--error { color: var(--dsw-alias-state-error-primary); }
.claw-foot-hint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.55; }
.claw-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 13px; box-sizing: border-box; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12.5px; font-weight: 500; white-space: nowrap; cursor: pointer; transition: background .12s ease, border-color .12s ease, color .12s ease, opacity .12s ease; }
.claw-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.claw-btn:disabled { cursor: not-allowed; opacity: .5; }
.claw-btn--primary { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.claw-btn--primary:hover:not(:disabled) { filter: brightness(1.06); }
.claw-btn--secondary { background: var(--dsw-alias-bg-base); border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
.claw-btn--secondary:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.claw-btn--ghost { color: var(--dsw-alias-label-secondary); }
.claw-btn--ghost:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.claw-btn--danger { background: transparent; border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.claw-btn--danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.claw-btn--sm { height: 28px; padding: 0 10px; border-radius: 7px; font-size: 12px; }
.claw-role-controls { display: flex; flex: 0 0 auto; align-items: flex-end; gap: 12px; }
.claw-role-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.claw-role-field-head { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
.claw-role-field .claw-select { min-width: 190px; }
.claw-bot-group { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 13px 18px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.claw-bot-group:last-child { border-bottom: none; }
.claw-bot-head { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0; }
.claw-bot-head .claw-btn { margin-left: auto; }
.claw-session-line { display: flex; align-items: center; gap: 10px; min-width: 0; padding-top: 4px; }
.claw-session-line-main { display: flex; flex: 1 1 auto; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.claw-session-line > .claw-btn { flex: 0 0 auto; }
@media (max-width: 760px) {
  .claw-role-controls { flex: none; flex-direction: column; align-items: stretch; width: 100%; }
  .claw-role-field .claw-select { width: 100%; min-width: 0; }
  .claw-bot-head .claw-btn { margin-left: 0; }
  .claw-session-line { flex-wrap: wrap; }
  .claw-row { flex-direction: column; align-items: stretch; gap: 10px; }
  .claw-row-control { flex: none; flex-wrap: wrap; }
  .claw-input, .claw-input--num, .claw-input--effort, .claw-select { width: 100%; max-width: none; }
  .claw-panel-head { flex-direction: column; gap: 10px; }
}
`

    /** Tab keys in display order; each key maps to its tab label dictionary key. */
    const TAB_ORDER = ['presets', 'effort', 'sessions', 'permissions', 'compaction']
    const TAB_LABELS = {
      presets: 'tabPresets',
      effort: 'tabEffort',
      sessions: 'tabSessions',
      permissions: 'tabPermissions',
      compaction: 'tabCompaction',
    }

    return {
      // `slots` renders the page; `locale` serves the `channelClaw` namespace through `props.t`. The Host form comes
      // from the slot props, so the settings service is not a dependency of the page.
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }))
        // Optional child: the bot list comes from the official Bots page's `imConnector` Remote and the model catalog
        // from the model-selection Remote. Without them the page stays registered and the effort tab explains
        // why it cannot list bots; the plugin never requires those UI packages to load.
        ctx.inject(['remote', 'remote.imConnector', 'remote.models'], (scope) => {
          pageServices.loadBots = () => readBots(scope.remote)
          pageServices.loadCatalog = () => readCatalog(scope.remote)
          scope.effect(() => () => {
            pageServices.loadBots = undefined
            pageServices.loadCatalog = undefined
          }, 'dsh-channel-claw: bot readers')
        })
        // Optional child: the preset roster feeds the Agent presets tab's dropdowns; without it the tab falls back to
        // preset-id text inputs, so the page never depends on the Bots/Agent-preset UI packages to load.
        ctx.inject(['remote', 'remote.agentPresets'], (scope) => {
          pageServices.loadPresets = () => readPresets(scope.remote)
          scope.effect(() => () => { pageServices.loadPresets = undefined }, 'dsh-channel-claw: preset reader')
        })
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: '@dsh-channel/dsh-channel-claw#dsh-channel-claw',
          locale: NS,
        }, ConfigPage)))
      },
    }

    /**
     * The configuration page component, rendered for both `view: 'page'` and `view: 'summary'`.
     *
     * Hooks are called before any early return so the hook order stays stable across status transitions; the summary
     * branch is an ordinary `if` after the hooks for that reason. The selected tab is component state so switching
     * groups keeps every draft; only the selected panel is rendered.
     */
    function ConfigPage(props) {
      const form = props.form
      const state = form && form.state
      // Prefer the slot-provided translator; fall back to the built-in Chinese dictionary when a deployment runs the
      // page without a locale service. `t` must always return a string for `format` to interpolate safely.
      const t = (key, values) => {
        const raw = props.t ? props.t(key, values) : format(zh[key] ?? key, values ?? {})
        return typeof raw === 'string' ? raw : format(zh[key] ?? key, values ?? {})
      }
      const revision = state ? state.revision : undefined
      const [draft, setDraft] = React.useState(() => syncFrom(state))
      const [status, setStatus] = React.useState('idle')
      const [message, setMessage] = React.useState('')
      // Bot-effort section state: the bot list and model catalog are read asynchronously through the optional
      // remote child; the effort draft mirrors the accepted `botEffort` map and is saved separately from compaction.
      const [bots, setBots] = React.useState([])
      const [catalog, setCatalog] = React.useState(null)
      const [botsState, setBotsState] = React.useState('loading')
      const [botsError, setBotsError] = React.useState('')
      const [effortDraft, setEffortDraft] = React.useState(() => effortDraftFrom(state))
      const [effortStatus, setEffortStatus] = React.useState('idle')
      const [effortMessage, setEffortMessage] = React.useState('')
      const [reloadTick, setReloadTick] = React.useState(0)
      // Role Agent preset section state: the preset roster (from remote.agentPresets), the two role maps draft and the
      // save/status line, mirroring the effort section's volatile save pattern.
      const [presets, setPresets] = React.useState(null)
      const [presetsState, setPresetsState] = React.useState('loading')
      const [presetDraft, setPresetDraft] = React.useState(() => presetDraftFrom(state))
      const [presetStatus, setPresetStatus] = React.useState('idle')
      const [presetMessage, setPresetMessage] = React.useState('')
      // Command-permission section state; same draft/save pattern as the other sections.
      const [permDraft, setPermDraft] = React.useState(() => permissionDraftFrom(state))
      const [permStatus, setPermStatus] = React.useState('idle')
      const [permMessage, setPermMessage] = React.useState('')
      // Bot-session section state: list loaded from the Host route, plus the id/state of an in-flight clear.
      const [sessionsState, setSessionsState] = React.useState('loading')
      const [botSessions, setBotSessions] = React.useState([])
      const [sessionsError, setSessionsError] = React.useState('')
      const [sessionBusy, setSessionBusy] = React.useState('')
      const [sessionStatus, setSessionStatus] = React.useState('idle')
      const [sessionMessage, setSessionMessage] = React.useState('')
      const [sessionsTick, setSessionsTick] = React.useState(0)
      // Active tab: the new Agent presets tab leads; switching never unmounts the page, so drafts and status lines
      // survive tab changes.
      const [tab, setTab] = React.useState('presets')

      // Re-sync the drafts whenever the Host accepts a new revision: under the page's serial write queue every
      // accepted write (this page's save/reset or another surface's edit) bumps the revision, so this is the single
      // source of truth. Depending on `revision` rather than the whole `state` object avoids clobbering typing on
      // unrelated snapshot updates. Other tabs' status lines are reset too, so a stale "Saved" does not linger.
      React.useEffect(() => {
        setDraft(syncFrom(state))
        setEffortDraft(effortDraftFrom(state))
        setStatus('idle')
        setMessage('')
        setEffortStatus('idle')
        setEffortMessage('')
        setPermDraft(permissionDraftFrom(state))
        setPermStatus('idle')
        setPermMessage('')
        setPresetDraft(presetDraftFrom(state))
        setPresetStatus('idle')
        setPresetMessage('')
      }, [revision])

      // Read the bot list and model catalog once per mount/refresh. A missing remote child (no Bots page in this
      // deployment) becomes an explanatory state, never an empty list that looks like "no bots".
      React.useEffect(() => {
        let cancelled = false
        const services = pageServices
        if (typeof services.loadBots !== 'function') {
          setBotsState('unavailable')
          return undefined
        }
        setBotsState('loading')
        setBotsError('')
        void (async () => {
          try {
            const [list, modelCatalog] = await Promise.all([
              services.loadBots(),
              typeof services.loadCatalog === 'function' ? services.loadCatalog().catch(() => null) : Promise.resolve(null),
            ])
            if (cancelled) return
            setBots(Array.isArray(list) ? list : [])
            setCatalog(modelCatalog)
            setBotsState('ready')
          } catch (error) {
            if (cancelled) return
            setBotsError(error && error.message ? error.message : String(error))
            setBotsState('error')
          }
        })()
        return () => { cancelled = true }
      }, [reloadTick])

      // Read the preset roster once per mount/refresh. A missing remote child (or a refused list call) becomes an
      // explanatory state and switches the preset controls to free-text ids, never hiding the role configuration.
      React.useEffect(() => {
        let cancelled = false
        if (typeof pageServices.loadPresets !== 'function') {
          setPresets(null)
          setPresetsState('unavailable')
          return undefined
        }
        setPresetsState('loading')
        void (async () => {
          try {
            const roster = await pageServices.loadPresets()
            if (cancelled) return
            setPresets(roster)
            setPresetsState(roster === null || roster === undefined ? 'unavailable' : 'ready')
          } catch {
            if (cancelled) return
            setPresets(null)
            setPresetsState('unavailable')
          }
        })()
        return () => { cancelled = true }
      }, [reloadTick])

      // Load the bot-session list from the authenticated Host route. The tick reloads it after a clear or a manual
      // refresh; the previous result is replaced on success, while a load failure shows the error line in the tab.
      React.useEffect(() => {
        let cancelled = false
        setSessionsState('loading')
        setSessionsError('')
        void (async () => {
          try {
            const list = await fetchBotSessions()
            if (cancelled) return
            setBotSessions(list)
            setSessionsState('ready')
          } catch (error) {
            if (cancelled) return
            setSessionsError(error && error.message ? error.message : String(error))
            setSessionsState('error')
          }
        })()
        return () => { cancelled = true }
      }, [sessionsTick])

      // The row's one-liner in list views: derive it from the accepted values, not the draft, so a summary never
      // shows unsaved edits. A summary rendered while the form is still loading uses the documented defaults.
      if (props.view === 'summary') {
        if (!state || state.status !== 'ready') return t('summaryDefault')
        const value = state.value && typeof state.value === 'object' ? state.value : {}
        return t('summary', {
          minutes: Math.max(1, Math.round((Number.isFinite(value.idleMs) ? value.idleMs : DEFAULT_IDLE_MS) / 60000)),
          tokens: Number.isFinite(value.minTokens) ? value.minTokens : DEFAULT_MIN_TOKENS,
        })
      }
      // Degrade honestly: no Host form, still loading, or the Host does not serve this namespace. Each message says
      // which condition holds instead of rendering empty fields that would save defaults while looking editable.
      if (!state) {
        return h('p', { className: 'claw-page claw-topline' }, t('noForm'))
      }
      if (state.status === 'loading') {
        return h('div', { className: 'claw-page' }, h('style', null, PAGE_CSS), h('p', { className: 'claw-topline' }, t('loading')))
      }
      if (state.status === 'unavailable') {
        return h('div', { className: 'claw-page' }, h('style', null, PAGE_CSS), h('p', { className: 'claw-topline' }, t('unavailable')))
      }

      // Client-side validation mirrors the Host schema's bounds. It exists for immediate feedback; the Host still
      // validates the write, and a refusal surfaces through the same `status` message path.
      const minutes = Number(draft.minutes)
      const tokens = Number(draft.minTokens)
      const minutesValid = Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES
      const tokensValid = Number.isInteger(tokens) && tokens >= 0
      const valid = minutesValid && tokensValid
      const writable = state.writable !== false
      const busy = status === 'saving'
      const disabled = !writable || busy
      const hasOverride = overridden(state, 'idleMs') || overridden(state, 'minTokens')

      // Save sends both fields in one mutation fused to the revision the page rendered. Both ops share a revision
      // fence, so a concurrent external write refuses the whole pair instead of half-applying it; `ok === false`
      // means the Host refused (usually a stale revision) and the snapshot now reflects the Host's truth.
      const save = async () => {
        if (!valid || disabled) return
        setStatus('saving')
        setMessage('')
        try {
          const ok = await form.mutate([
            { op: 'set', path: ['idleMs'], value: Math.round(minutes * 60000) },
            { op: 'set', path: ['minTokens'], value: Math.round(tokens) },
          ], state.revision)
          setStatus(ok ? 'saved' : 'refused')
          if (!ok) setMessage(t('refused'))
        } catch (error) {
          setStatus('failed')
          setMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      // Reset clears both user-layer overrides so the values fall back to the Host's `base` layer (the bundle
      // defaults or a profile-level declaration). Unsetting an absent field is harmless and keeps the operation
      // idempotent.
      const reset = async () => {
        if (disabled) return
        setStatus('saving')
        setMessage('')
        try {
          const ok = await form.mutate([
            { op: 'unset', path: ['idleMs'] },
            { op: 'unset', path: ['minTokens'] },
          ], state.revision)
          setStatus(ok ? 'saved' : 'refused')
          if (!ok) setMessage(t('refused'))
        } catch (error) {
          setStatus('failed')
          setMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      const effortBusy = effortStatus === 'saving'
      const effortDisabled = !writable || effortBusy
      const hasEffortOverride = Object.keys(userEffortMap(state)).length > 0

      // Saving effort replaces the whole `botEffort` map with the non-empty draft entries in one mutation. Sending
      // the map as one value avoids nested-path semantics for an arbitrary map and keeps the write atomic with the
      // revision fence; the Host commits it as a volatile update and re-applies it to live bots.
      const saveEffort = async () => {
        if (effortDisabled || botsState !== 'ready') return
        setEffortStatus('saving')
        setEffortMessage('')
        const next = {}
        for (const [sourceId, value] of Object.entries(effortDraft)) {
          const trimmed = String(value ?? '').trim()
          if (trimmed !== '') next[sourceId] = trimmed
        }
        try {
          const ok = await form.mutate([{ op: 'set', path: ['botEffort'], value: next }], state.revision)
          setEffortStatus(ok ? 'saved' : 'refused')
          if (!ok) setEffortMessage(t('refused'))
        } catch (error) {
          setEffortStatus('failed')
          setEffortMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      // Clearing the whole map returns every bot to the model default; live agents revert only efforts this plugin
      // applied itself (see the host module header).
      const resetEffort = async () => {
        if (effortDisabled) return
        setEffortStatus('saving')
        setEffortMessage('')
        try {
          const ok = await form.mutate([{ op: 'unset', path: ['botEffort'] }], state.revision)
          setEffortStatus(ok ? 'saved' : 'refused')
          if (!ok) setEffortMessage(t('refused'))
        } catch (error) {
          setEffortStatus('failed')
          setEffortMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      const permBusy = permStatus === 'saving'
      const permDisabled = !writable || permBusy
      const hasPermOverride = overridden(state, 'commandAccess') || overridden(state, 'commandAdmins') || overridden(state, 'commandRules')

      // Saving normalizes the admin list (one id per line, trimmed, blank lines dropped) and keeps only known
      // per-command overrides with valid values; everything else falls back to the global mode on the host.
      const savePermissions = async () => {
        if (permDisabled) return
        setPermStatus('saving')
        setPermMessage('')
        const admins = String(permDraft.adminsText ?? '').split(/\r?\n/).map(entry => entry.trim()).filter(Boolean)
        const rules = {}
        for (const name of PERMISSION_COMMANDS) {
          const rule = permDraft.rules[name]
          if (rule === 'all' || rule === 'admins') rules[name] = rule
        }
        try {
          const ok = await form.mutate([
            { op: 'set', path: ['commandAccess'], value: permDraft.access === 'admins' ? 'admins' : 'all' },
            { op: 'set', path: ['commandAdmins'], value: admins },
            { op: 'set', path: ['commandRules'], value: rules },
          ], state.revision)
          setPermStatus(ok ? 'saved' : 'refused')
          if (!ok) setPermMessage(t('refused'))
        } catch (error) {
          setPermStatus('failed')
          setPermMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      // Clearing all three user-layer overrides returns the command gate to the native-compatible default: everyone
      // may run privileged commands, no admin list, no per-command rules.
      const resetPermissions = async () => {
        if (permDisabled) return
        setPermStatus('saving')
        setPermMessage('')
        try {
          const ok = await form.mutate([
            { op: 'unset', path: ['commandAccess'] },
            { op: 'unset', path: ['commandAdmins'] },
            { op: 'unset', path: ['commandRules'] },
          ], state.revision)
          setPermStatus(ok ? 'saved' : 'refused')
          if (!ok) setPermMessage(t('refused'))
        } catch (error) {
          setPermStatus('failed')
          setPermMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      /** Render one per-command override row: label on the left, select on the right. */
      const renderRuleRow = (name, label) => h('div', { className: 'claw-rule-row', key: name },
        h('label', { className: 'claw-rule-label', htmlFor: `cc-rule-${name}` }, label),
        h('select', {
          id: `cc-rule-${name}`,
          className: 'claw-select claw-select--sm',
          value: permDraft.rules[name] ?? '',
          disabled: permDisabled,
          onChange: (event) => {
            const next = event.target.value === 'all' || event.target.value === 'admins' ? event.target.value : ''
            setPermDraft((current) => ({ ...current, rules: { ...current.rules, [name]: next } }))
            if (permStatus === 'saved' || permStatus === 'refused' || permStatus === 'failed') {
              setPermStatus('idle')
              setPermMessage('')
            }
          },
        },
        h('option', { value: '' }, t('permRuleFollow')),
        h('option', { value: 'all' }, t('permRuleAll')),
        h('option', { value: 'admins' }, t('permRuleAdmins'))),
      )

      const sessionCsrf = sessionBusy !== ''
      const activeSessionCount = botSessions.reduce((total, bot) => total + (bot && Array.isArray(bot.sessions) ? bot.sessions.length : 0), 0)

      // Clear one dispatcher session ({kind:'session'}), every session of one bot ({kind:'bot'}) or every listed
      // session ({kind:'all'}). The Host resets via the native IM reset; the page reloads the list afterwards and
      // reports how many sessions were cleared (or that none existed).
      const clearSessions = async (target) => {
        if (sessionCsrf) return
        const busyKey = target.kind === 'all' ? 'all' : target.kind === 'bot' ? target.sourceId : `${target.sourceId}|${target.role}`
        setSessionBusy(busyKey)
        setSessionStatus('idle')
        setSessionMessage('')
        try {
          const payload = target.kind === 'all'
            ? {}
            : target.kind === 'bot' ? { sourceId: target.sourceId } : { sourceId: target.sourceId, role: target.role }
          const result = await clearBotSessions(payload)
          const count = Number.isFinite(result.count) ? result.count : 0
          const results = Array.isArray(result.results) ? result.results : []
          const failed = results.filter(entry => entry && entry.cleared !== true && entry.reason !== 'no-session')
          if (failed.length > 0) {
            const firstError = failed.find(entry => typeof entry.error === 'string' && entry.error !== '')?.error
            const detail = firstError === undefined ? '' : `（${firstError}）`
            setSessionStatus('failed')
            setSessionMessage(count > 0
              ? `${t('sessionClearPartial', { count, failed: failed.length })}${detail}`
              : `${t('sessionClearFailed', { failed: failed.length })}${detail}`)
          } else {
            setSessionStatus('saved')
            setSessionMessage(count > 0 ? t('sessionCleared', { count }) : t('sessionNothing'))
          }
          setSessionsTick(tick => tick + 1)
        } catch (error) {
          setSessionStatus('failed')
          setSessionMessage(t('sessionClearError', { message: error && error.message ? error.message : String(error) }))
        } finally {
          setSessionBusy('')
        }
      }

      /** Role badge label and class of one dispatcher session. */
      const sessionRoleBadge = (role) => role === 'admin'
        ? { label: t('sessionRoleAdmin'), className: 'claw-badge claw-badge--override' }
        : role === 'user'
          ? { label: t('sessionRoleUser'), className: 'claw-badge' }
          : { label: t('sessionRoleNative'), className: 'claw-badge' }

      /** Render one session line inside a bot group: role badge, session details and its clear button. */
      const renderSessionLine = (sourceId, botLabel, session) => {
        const role = typeof session.role === 'string' ? session.role : 'native'
        const badge = sessionRoleBadge(role)
        const statusText = session.status === 'running' ? t('sessionStatusRunning')
          : session.status === 'idle' ? t('sessionStatusIdle') : t('sessionStatusCold')
        const statusClass = session.status === 'running' ? ' claw-pill--warn' : session.status === 'idle' ? ' claw-pill--ok' : ''
        const busyHere = sessionBusy === `${sourceId}|${role}`
        return h('div', {
          className: 'claw-session-line',
          key: session.key || `${sourceId}|${role}`,
          'data-claw-session': `${sourceId}|${role}`,
        },
        h('span', { className: badge.className }, badge.label),
        h('div', { className: 'claw-session-line-main' },
          h('code', { className: 'claw-code' }, session.sessionId),
          h('span', { className: 'claw-meta' }, '·'),
          h('span', { className: 'claw-meta' }, t('sessionChats', { chats: Array.isArray(session.bindings) ? session.bindings.length : 0 })),
          h('span', { className: `claw-pill${statusClass}` }, statusText),
        ),
        h('button', {
          type: 'button',
          className: 'claw-btn claw-btn--danger claw-btn--sm',
          disabled: sessionCsrf,
          'data-claw-clear': `${sourceId}|${role}`,
          'aria-label': `${t('sessionClearOne')} — ${botLabel} (${badge.label})`,
          onClick: () => { void clearSessions({ kind: 'session', sourceId, role }) },
        }, busyHere ? t('sessionClearing') : t('sessionClearOne')),
        )
      }

      /** Render one bot group: identity, per-bot clear action and the native/admin/user session lines. */
      const renderSessionGroup = (bot) => {
        const sourceId = bot && typeof bot.sourceId === 'string' ? bot.sourceId : ''
        const sessions = bot && Array.isArray(bot.sessions) ? bot.sessions : []
        const label = bot.label || bot.botId || sourceId
        const platform = bot && typeof bot.platform === 'string' ? bot.platform : ''
        const botId = bot && typeof bot.botId === 'string' ? bot.botId : ''
        const busyBot = sessionBusy === sourceId
        return h('div', { className: 'claw-bot-group', key: sourceId, 'data-claw-bot': sourceId },
          h('div', { className: 'claw-bot-head' },
            h('span', { className: 'claw-row-label' }, label),
            platform ? h('span', { className: 'claw-badge' }, platform) : null,
            botId ? h('span', { className: 'claw-meta' }, botId) : null,
            sessions.length > 0
              ? h('button', {
                  type: 'button',
                  className: 'claw-btn claw-btn--ghost claw-btn--sm',
                  disabled: sessionCsrf,
                  'data-claw-clear': sourceId,
                  'aria-label': `${t('sessionBotClear')} — ${label}`,
                  onClick: () => { void clearSessions({ kind: 'bot', sourceId }) },
                }, busyBot ? t('sessionClearing') : t('sessionBotClear'))
              : null,
          ),
          sessions.length === 0
            ? h('p', { className: 'claw-row-hint' }, t('sessionNoSession'))
            : sessions.map(session => renderSessionLine(sourceId, label, session)),
        )
      }

      // -------------------------------------------------------------------------------------------------------
      // Agent presets (role) section

      const presetBusy = presetStatus === 'saving'
      const presetDisabled = !writable || presetBusy
      const hasPresetOverride = overridden(state, 'botAdminPreset') || overridden(state, 'botUserPreset')
      const roster = Array.isArray(presets) ? presets : null

      /** Effective draft value of one role for one bot: explicit draft/saved value, else the built-in default. */
      const presetValueOf = (role, sourceId) => {
        const map = presetDraft[role] ?? {}
        if (Object.prototype.hasOwnProperty.call(map, sourceId)) return map[sourceId]
        return defaultPresetOf(role)
      }

      /** Update one role draft value and clear a stale result line, like the other sections' inputs. */
      const setPresetValue = (role, sourceId, value) => {
        setPresetDraft((current) => ({ ...current, [role]: { ...(current[role] ?? {}), [sourceId]: value } }))
        if (presetStatus === 'saved' || presetStatus === 'refused' || presetStatus === 'failed') {
          setPresetStatus('idle')
          setPresetMessage('')
        }
      }

      /**
       * Normalize one role draft into the map written to the Host.
       *
       * Entries equal to the built-in default are omitted (absence means the default on the Host), explicit `''`
       * (follow the Bots-page preset) and other preset ids are kept. Entries for bots not in the current list are
       * preserved when they are non-default so a missing Bots page does not drop other bots' overrides.
       */
      const buildPresetMap = (role, botsList) => {
        const fallback = defaultPresetOf(role)
        const map = presetDraft[role] ?? {}
        const next = {}
        const seen = new Set()
        for (const bot of botsList) {
          const sourceId = sourceIdOf(bot)
          seen.add(sourceId)
          const raw = Object.prototype.hasOwnProperty.call(map, sourceId) ? map[sourceId] : fallback
          const value = typeof raw === 'string' ? raw.trim() : fallback
          if (value !== fallback) next[sourceId] = value
        }
        for (const [sourceId, raw] of Object.entries(map)) {
          if (seen.has(sourceId)) continue
          const value = typeof raw === 'string' ? raw.trim() : fallback
          if (value !== fallback) next[sourceId] = value
        }
        return next
      }

      // Save both role maps in one mutation fused to the revision: empty maps are unset so returning every bot to
      // the built-in defaults leaves no empty-map override behind in the profile patch.
      const savePresets = async () => {
        if (presetDisabled || botsState !== 'ready' || presetsState === 'loading') return
        setPresetStatus('saving')
        setPresetMessage('')
        const admin = buildPresetMap('admin', bots)
        const user = buildPresetMap('user', bots)
        const ops = []
        for (const [field, map] of [['botAdminPreset', admin], ['botUserPreset', user]]) {
          if (Object.keys(map).length === 0) ops.push({ op: 'unset', path: [field] })
          else ops.push({ op: 'set', path: [field], value: map })
        }
        try {
          const ok = await form.mutate(ops, state.revision)
          setPresetStatus(ok ? 'saved' : 'refused')
          if (!ok) setPresetMessage(t('refused'))
        } catch (error) {
          setPresetStatus('failed')
          setPresetMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      // Reset removes both role maps from the user layer: every bot falls back to the built-in claw-admin/claw-user.
      const resetPresets = async () => {
        if (presetDisabled) return
        setPresetStatus('saving')
        setPresetMessage('')
        try {
          const ok = await form.mutate([
            { op: 'unset', path: ['botAdminPreset'] },
            { op: 'unset', path: ['botUserPreset'] },
          ], state.revision)
          setPresetStatus(ok ? 'saved' : 'refused')
          if (!ok) setPresetMessage(t('refused'))
        } catch (error) {
          setPresetStatus('failed')
          setPresetMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      /**
       * Render one role preset control: a roster select when the roster is available, otherwise a text input.
       *
       * The select always offers "Follow Bots page" (an explicit `''` map value) plus every usable preset; a configured
       * or default value missing from the roster stays as an extra option so the page never silently drops it.
       * The text fallback uses the same value semantics: empty input stores `''` (follow native), any other string is
       * a preset id the Host validates when routing.
       */
      const renderPresetControl = (role, bot, sourceId, nativePreset, disabled = false) => {
        const controlId = `cc-${role}Preset-${sourceId}`
        const value = presetValueOf(role, sourceId)
        const botLabel = bot.label || bot.id || sourceId
        const controlLabel = `${t(role === 'admin' ? 'presetAdminLabel' : 'presetUserLabel')} — ${botLabel}`
        if (roster !== null) {
          const options = [{ id: '', name: t('presetFollowNative', { preset: nativePreset || '—' }) }]
          for (const entry of roster) options.push({ id: entry.id, name: entry.name || entry.id })
          if (value !== '' && !options.some(option => option.id === value)) options.push({ id: value, name: value })
          return h('select', {
            id: controlId,
            className: 'claw-select',
            value,
            disabled: presetDisabled || disabled,
            'aria-label': controlLabel,
            'data-claw-preset-role': role,
            'data-claw-preset-bot': sourceId,
            onChange: event => setPresetValue(role, sourceId, event.target.value),
          }, options.map(option => h('option', { key: option.id, value: option.id }, option.name)))
        }
        return h('input', {
          id: controlId,
          className: 'claw-input claw-input--effort',
          type: 'text',
          value,
          disabled: presetDisabled || disabled,
          'aria-label': controlLabel,
          placeholder: t('presetFallbackPlaceholder'),
          'data-claw-preset-role': role,
          'data-claw-preset-bot': sourceId,
          onChange: event => setPresetValue(role, sourceId, event.target.value),
        })
      }

      /** Render one bot's preset row: identity/native preset on the left, admin and normal-user selects on the right. */
      const renderPresetRow = (bot) => {
        const sourceId = sourceIdOf(bot)
        const dispatch = bot.access && bot.access.dispatch ? bot.access.dispatch : undefined
        const nativePreset = dispatch && typeof dispatch.agentPreset === 'string' ? dispatch.agentPreset : ''
        const hasDispatcher = nativePreset !== ''
        const adminOver = presetOverridden(state, 'admin', sourceId)
        const userOver = presetOverridden(state, 'user', sourceId)
        return h('div', { className: 'claw-row', key: sourceId, 'data-claw-bot': sourceId },
          h('div', { className: 'claw-row-main' },
            h('div', { className: 'claw-row-title' },
              h('span', { className: 'claw-row-label' }, bot.label || bot.id),
              bot.platform ? h('span', { className: 'claw-badge' }, bot.platform) : null,
              h('span', { className: 'claw-route' }, t('presetNativeLabel', { preset: nativePreset || '—' })),
            ),
            hasDispatcher ? null : h('p', { className: 'claw-row-hint' }, t('presetNoDispatcher')),
          ),
          h('div', { className: 'claw-role-controls' },
            h('div', { className: 'claw-role-field' },
              h('div', { className: 'claw-role-field-head' },
                h('label', { htmlFor: `cc-adminPreset-${sourceId}` }, t('presetAdminLabel')),
                adminOver ? h('span', { className: 'claw-badge claw-badge--override' }, t('overridden')) : null,
              ),
              renderPresetControl('admin', bot, sourceId, nativePreset, !hasDispatcher),
            ),
            h('div', { className: 'claw-role-field' },
              h('div', { className: 'claw-role-field-head' },
                h('label', { htmlFor: `cc-userPreset-${sourceId}` }, t('presetUserLabel')),
                userOver ? h('span', { className: 'claw-badge claw-badge--override' }, t('overridden')) : null,
              ),
              renderPresetControl('user', bot, sourceId, nativePreset, !hasDispatcher),
            ),
          ),
        )
      }

      /**
       * Render one bot row: label, platform/model route and override marker on the left, effort control on the right.
       *
       * The control is chosen from the catalog's metadata for that exact route: a select with the advertised levels
       * when available, a note when the model advertises none, and a free-text fallback when the catalog or route is
       * missing. A stale/draft level not in the catalog stays visible as an option so opening the page never silently
       * drops a hand-written override.
       */
      const renderEffortRow = (bot) => {
        const sourceId = sourceIdOf(bot)
        const dispatch = bot.access && bot.access.dispatch ? bot.access.dispatch : undefined
        const value = effortDraft[sourceId] ?? ''
        const over = Object.prototype.hasOwnProperty.call(userEffortMap(state), sourceId)
        const controlId = `cc-effort-${sourceId}`
        const setValue = (next) => {
          const trimmed = String(next ?? '').trim()
          setEffortDraft((current) => {
            const copy = { ...current }
            if (trimmed === '') delete copy[sourceId]
            else copy[sourceId] = trimmed
            return copy
          })
          if (effortStatus === 'saved' || effortStatus === 'refused' || effortStatus === 'failed') {
            setEffortStatus('idle')
            setEffortMessage('')
          }
        }
        let control
        if (!dispatch) {
          control = h('span', { className: 'claw-muted' }, t('effortNoDispatcher'))
        } else {
          const choices = effortChoices(catalog, dispatch.provider, dispatch.model)
          if (choices.status === 'ready') {
            const options = [{ id: '', name: t('effortDefault') }, ...choices.efforts.map(level => ({ id: level.id, name: level.name || level.id }))]
            if (value !== '' && !options.some(option => option.id === value)) options.push({ id: value, name: value })
            control = h('select', {
              id: controlId,
              className: 'claw-select',
              value,
              disabled: effortDisabled,
              onChange: event => setValue(event.target.value),
            }, options.map(option => h('option', { key: option.id, value: option.id }, option.name)))
          } else if (choices.status === 'none') {
            control = value === ''
              ? h('span', { className: 'claw-muted' }, t('effortNone'))
              : h('select', {
                  id: controlId,
                  className: 'claw-select',
                  value,
                  disabled: effortDisabled,
                  onChange: event => setValue(event.target.value),
                },
                h('option', { value: '' }, t('effortDefault')),
                h('option', { value }, value))
          } else {
            control = h('input', {
              id: controlId,
              className: 'claw-input claw-input--effort',
              type: 'text',
              value,
              disabled: effortDisabled,
              placeholder: t('effortPlaceholder'),
              onChange: event => setValue(event.target.value),
            })
          }
        }
        return h('div', { className: 'claw-row', key: sourceId, 'data-claw-bot': sourceId },
          h('div', { className: 'claw-row-main' },
            h('div', { className: 'claw-row-title' },
              h('label', { htmlFor: dispatch ? controlId : undefined, className: 'claw-row-label' }, bot.label || bot.id),
              bot.platform ? h('span', { className: 'claw-badge' }, bot.platform) : null,
              dispatch ? h('span', { className: 'claw-route' }, `${dispatch.provider}/${dispatch.model}`) : null,
              over ? h('span', { className: 'claw-badge claw-badge--override' }, t('overridden')) : null,
            ),
            !dispatch ? h('p', { className: 'claw-row-hint' }, t('effortNoDispatcher')) : null,
          ),
          h('div', { className: 'claw-row-control' }, control),
        )
      }

      /**
       * Render one compaction row: label, hint and override marker on the left, numeric input with its unit on the
       * right. `fieldName` is the Host field (`idleMs` / `minTokens`) because that is what `state.user` and the
       * mutation paths use; `draftKey` is the local draft key (`minutes` / `minTokens`). Keeping the two apart is what
       * lets the input show minutes while the Host field is `idleMs`.
       */
      const renderCompactionRow = ({ fieldName, draftKey, label, hint, unit, min, max, invalid, invalidText }) => {
        const over = overridden(state, fieldName)
        return h('div', { className: 'claw-row', key: fieldName },
          h('div', { className: 'claw-row-main' },
            h('div', { className: 'claw-row-title' },
              h('label', { className: 'claw-row-label', htmlFor: `cc-${fieldName}` }, label),
              over ? h('span', { className: 'claw-badge claw-badge--override' }, t('overridden')) : null,
            ),
            h('p', { className: 'claw-row-hint' }, hint),
            invalid ? h('p', { className: 'claw-invalid', role: 'alert' }, invalidText) : null,
          ),
          h('div', { className: 'claw-row-control' },
            h('input', {
              id: `cc-${fieldName}`,
              className: 'claw-input claw-input--num',
              type: 'number',
              inputMode: 'numeric',
              min,
              max,
              step: 1,
              value: draft[draftKey],
              disabled,
              'aria-invalid': invalid ? 'true' : undefined,
              onChange: (event) => {
                const next = event.target.value
                setDraft((current) => ({ ...current, [draftKey]: next }))
                // Typing after a result clears the result line; otherwise a stale "Saved" would sit beside new edits.
                if (status === 'saved' || status === 'refused' || status === 'failed') { setStatus('idle'); setMessage('') }
              },
            }),
            h('span', { className: 'claw-unit' }, unit),
          ),
        )
      }

      /** Shared status line of one panel footer: saved on the left style, failure/refusal on the error style. */
      const renderStatus = (statusValue, messageValue, savedText) => {
        if (statusValue === 'saved') return h('span', { className: 'claw-status claw-status--ok', role: 'status' }, savedText)
        if (statusValue === 'failed' || statusValue === 'refused') {
          return h('span', { className: 'claw-status claw-status--error', role: 'alert' }, messageValue)
        }
        return null
      }

      const renderPresetsPanel = () => h('div', {
        className: 'claw-panel', role: 'tabpanel', id: 'claw-panel-presets',
        'aria-labelledby': 'claw-tab-presets', 'data-claw-panel': 'presets',
      },
      h('div', { className: 'claw-panel-head' },
        h('p', { className: 'claw-panel-desc' }, t('presetIntro')),
        h('button', {
          type: 'button',
          className: 'claw-btn claw-btn--secondary claw-btn--sm',
          disabled: botsState === 'loading' || presetsState === 'loading',
          onClick: () => setReloadTick(tick => tick + 1),
        }, t('presetRefresh')),
      ),
      h('div', { className: 'claw-rows' },
        botsState === 'loading' || presetsState === 'loading'
          ? h('div', { className: 'claw-empty' }, t('presetLoading'))
          : botsState === 'unavailable'
            ? h('div', { className: 'claw-empty' }, t('presetUnavailable'))
            : botsState === 'error'
              ? h('div', { className: 'claw-empty claw-empty--error', role: 'alert' }, t('presetError', { message: botsError }))
              : bots.length === 0
                ? h('div', { className: 'claw-empty' }, t('presetNoBots'))
                : bots.map(renderPresetRow),
      ),
      h('div', { className: 'claw-panel-foot' },
        h('div', { className: 'claw-actions' },
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--primary',
            disabled: presetDisabled || botsState !== 'ready' || presetsState === 'loading',
            onClick: savePresets,
          }, presetBusy ? t('saving') : t('presetSave')),
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--secondary',
            disabled: presetDisabled || !hasPresetOverride,
            onClick: resetPresets,
          }, t('presetReset')),
          renderStatus(presetStatus, presetMessage, t('presetSaved')),
        ),
        h('p', { className: 'claw-foot-hint' }, t('presetHint')),
        presetsState !== 'ready' && presetsState !== 'loading' ? h('p', { className: 'claw-foot-hint' }, t('presetFallbackHint')) : null,
      ),
    )

      const renderEffortPanel = () => h('div', {
        className: 'claw-panel', role: 'tabpanel', id: 'claw-panel-effort',
        'aria-labelledby': 'claw-tab-effort', 'data-claw-panel': 'effort',
      },
      h('div', { className: 'claw-panel-head' },
        h('p', { className: 'claw-panel-desc' }, t('effortIntro')),
        h('button', {
          type: 'button',
          className: 'claw-btn claw-btn--secondary claw-btn--sm',
          disabled: botsState === 'loading',
          onClick: () => setReloadTick(tick => tick + 1),
        }, t('effortRefresh')),
      ),
      h('div', { className: 'claw-rows' },
        botsState === 'loading'
          ? h('div', { className: 'claw-empty' }, t('effortLoading'))
          : botsState === 'unavailable'
            ? h('div', { className: 'claw-empty' }, t('effortUnavailable'))
            : botsState === 'error'
              ? h('div', { className: 'claw-empty claw-empty--error', role: 'alert' }, t('effortError', { message: botsError }))
              : bots.length === 0
                ? h('div', { className: 'claw-empty' }, t('effortNoBots'))
                : bots.map(renderEffortRow),
      ),
      h('div', { className: 'claw-panel-foot' },
        h('div', { className: 'claw-actions' },
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--primary',
            disabled: effortDisabled || botsState !== 'ready',
            onClick: saveEffort,
          }, effortBusy ? t('saving') : t('effortSave')),
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--secondary',
            disabled: effortDisabled || !hasEffortOverride,
            onClick: resetEffort,
          }, t('effortReset')),
          renderStatus(effortStatus, effortMessage, t('effortSaved')),
        ),
        botsState === 'ready' ? h('p', { className: 'claw-foot-hint' }, t('effortHint')) : null,
      ),
    )

      const renderSessionPanel = () => h('div', {
        className: 'claw-panel', role: 'tabpanel', id: 'claw-panel-sessions',
        'aria-labelledby': 'claw-tab-sessions', 'data-claw-panel': 'sessions',
      },
      h('div', { className: 'claw-panel-head' },
        h('p', { className: 'claw-panel-desc' }, t('sessionIntro')),
        h('button', {
          type: 'button',
          className: 'claw-btn claw-btn--secondary claw-btn--sm',
          disabled: sessionsState === 'loading' || sessionCsrf,
          onClick: () => setSessionsTick(tick => tick + 1),
        }, t('sessionRefresh')),
      ),
      h('div', { className: 'claw-rows' },
        sessionsState === 'loading'
          ? h('div', { className: 'claw-empty' }, t('sessionLoading'))
          : sessionsState === 'error'
            ? h('div', { className: 'claw-empty claw-empty--error', role: 'alert' }, t('sessionLoadError', { message: sessionsError }))
            : botSessions.length === 0
              ? h('div', { className: 'claw-empty' }, t('sessionNoBots'))
              : botSessions.map(renderSessionGroup),
      ),
      h('div', { className: 'claw-panel-foot' },
        h('div', { className: 'claw-actions' },
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--danger',
            disabled: sessionCsrf || sessionsState !== 'ready' || activeSessionCount === 0,
            'data-claw-clear': 'all',
            onClick: () => { void clearSessions({ kind: 'all' }) },
          }, sessionBusy === 'all' ? t('sessionClearing') : t('sessionClearAll')),
          renderStatus(sessionStatus, sessionMessage, sessionMessage),
        ),
        h('p', { className: 'claw-foot-hint' }, t('sessionHint')),
      ),
    )

      const renderPermissionsPanel = () => h('div', {
        className: 'claw-panel', role: 'tabpanel', id: 'claw-panel-permissions',
        'aria-labelledby': 'claw-tab-permissions', 'data-claw-panel': 'permissions',
      },
      h('div', { className: 'claw-panel-head' },
        h('p', { className: 'claw-panel-desc' }, t('permIntro')),
      ),
      h('div', { className: 'claw-rows' },
        h('div', { className: 'claw-row' },
          h('div', { className: 'claw-row-main' },
            h('div', { className: 'claw-row-title' },
              h('label', { htmlFor: 'cc-commandAccess', className: 'claw-row-label' }, t('permAccessLabel')),
              overridden(state, 'commandAccess') ? h('span', { className: 'claw-badge claw-badge--override' }, t('overridden')) : null,
            ),
          ),
          h('div', { className: 'claw-row-control' },
            h('select', {
              id: 'cc-commandAccess',
              className: 'claw-select',
              value: permDraft.access,
              disabled: permDisabled,
              onChange: (event) => {
                setPermDraft((current) => ({ ...current, access: event.target.value === 'admins' ? 'admins' : 'all' }))
                if (permStatus === 'saved' || permStatus === 'refused' || permStatus === 'failed') {
                  setPermStatus('idle')
                  setPermMessage('')
                }
              },
            },
            h('option', { value: 'all' }, t('permAccessAll')),
            h('option', { value: 'admins' }, t('permAccessAdmins'))),
          ),
        ),
        h('div', { className: 'claw-field-block' },
          h('div', { className: 'claw-row-title' },
            h('label', { htmlFor: 'cc-commandAdmins', className: 'claw-row-label' }, t('permAdminsLabel')),
            overridden(state, 'commandAdmins') ? h('span', { className: 'claw-badge claw-badge--override' }, t('overridden')) : null,
          ),
          h('p', { className: 'claw-row-hint' }, t('permAdminsHint')),
          h('textarea', {
            id: 'cc-commandAdmins',
            className: 'claw-textarea',
            rows: 3,
            spellCheck: false,
            value: permDraft.adminsText,
            disabled: permDisabled,
            placeholder: 'ou_xxx\nweixin:o9cq...\nbot-9fdf...|o9cq...',
            onChange: (event) => {
              setPermDraft((current) => ({ ...current, adminsText: event.target.value }))
              if (permStatus === 'saved' || permStatus === 'refused' || permStatus === 'failed') {
                setPermStatus('idle')
                setPermMessage('')
              }
            },
          }),
        ),
      ),
      h('div', { className: 'claw-subhead' },
        h('div', { className: 'claw-row-title' },
          h('span', { className: 'claw-subtitle' }, t('permRulesLabel')),
          overridden(state, 'commandRules') ? h('span', { className: 'claw-badge claw-badge--override' }, t('overridden')) : null,
        ),
        h('p', { className: 'claw-row-hint' }, t('permRulesHint')),
      ),
      h('div', { className: 'claw-rules' },
        renderRuleRow('stop', t('permCmdStop')),
        renderRuleRow('new', t('permCmdNew')),
        renderRuleRow('clear', t('permCmdClear')),
        renderRuleRow('compact', t('permCmdCompact')),
        renderRuleRow('effort', t('permCmdEffort')),
      ),
      h('div', { className: 'claw-panel-foot' },
        h('div', { className: 'claw-actions' },
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--primary',
            disabled: permDisabled,
            onClick: savePermissions,
          }, permBusy ? t('saving') : t('permSave')),
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--secondary',
            disabled: permDisabled || !hasPermOverride,
            onClick: resetPermissions,
          }, t('permReset')),
          renderStatus(permStatus, permMessage, t('permSaved')),
        ),
        h('p', { className: 'claw-foot-hint' }, t('permHint')),
      ),
    )

      const renderCompactionPanel = () => h('div', {
        className: 'claw-panel', role: 'tabpanel', id: 'claw-panel-compaction',
        'aria-labelledby': 'claw-tab-compaction', 'data-claw-panel': 'compaction',
      },
      h('div', { className: 'claw-panel-head' },
        h('p', { className: 'claw-panel-desc' }, t('intro')),
      ),
      h('div', { className: 'claw-rows' },
        renderCompactionRow({
          fieldName: 'idleMs', draftKey: 'minutes', label: t('idleLabel'), hint: t('idleHint'), unit: t('unitMinutes'),
          min: 1, max: MAX_MINUTES, invalid: !minutesValid, invalidText: t('invalidMinutes', { max: MAX_MINUTES }),
        }),
        renderCompactionRow({
          fieldName: 'minTokens', draftKey: 'minTokens', label: t('tokensLabel'), hint: t('tokensHint'), unit: t('unitTokens'),
          min: 0, invalid: !tokensValid, invalidText: t('invalidTokens'),
        }),
      ),
      h('div', { className: 'claw-panel-foot' },
        h('div', { className: 'claw-actions' },
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--primary',
            disabled: disabled || !valid,
            onClick: save,
          }, busy ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            className: 'claw-btn claw-btn--secondary',
            disabled: disabled || !hasOverride,
            onClick: reset,
          }, t('reset')),
          renderStatus(status, message, t('saved')),
        ),
      ),
    )

      const renderPanel = {
        presets: renderPresetsPanel,
        effort: renderEffortPanel,
        sessions: renderSessionPanel,
        permissions: renderPermissionsPanel,
        compaction: renderCompactionPanel,
      }[tab] ?? renderPresetsPanel

      // Roving tabindex keyboard model: Left/Right wrap around the tab order and Home/End jump to the ends; the
      // newly selected tab receives focus after React commits it. Movement is relative to the tab that received the
      // key (not the selected tab state), so a programmatically focused inactive tab still moves from its own
      // position and the handler stays correct if focus and selection ever diverge.
      const onTabKeyDown = (event) => {
        const currentKey = event.currentTarget && typeof event.currentTarget.getAttribute === 'function'
          ? event.currentTarget.getAttribute('data-claw-tab')
          : null
        const current = TAB_ORDER.includes(currentKey) ? currentKey : tab
        let next
        if (event.key === 'ArrowRight') next = TAB_ORDER[(TAB_ORDER.indexOf(current) + 1) % TAB_ORDER.length]
        else if (event.key === 'ArrowLeft') next = TAB_ORDER[(TAB_ORDER.indexOf(current) + TAB_ORDER.length - 1) % TAB_ORDER.length]
        else if (event.key === 'Home') next = TAB_ORDER[0]
        else if (event.key === 'End') next = TAB_ORDER[TAB_ORDER.length - 1]
        else return
        event.preventDefault()
        if (next === tab) return
        setTab(next)
        // Focus once the tab button carries the new state; requestAnimationFrame runs after the commit.
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            const node = typeof document !== 'undefined' ? document.getElementById(`claw-tab-${next}`) : null
            if (node && typeof node.focus === 'function') node.focus()
          })
        }
      }

      const renderTab = (key) => {
        const active = tab === key
        // Only the sessions tab carries a count (number of session records across bots: native + admin + user); an
        // override count on the effort tab would read like "two bots" and the rows already show override badges.
        const count = key === 'sessions' && sessionsState === 'ready' && activeSessionCount > 0 ? activeSessionCount : null
        const countLabel = count !== null ? `${t(TAB_LABELS[key])} (${count})` : undefined
        return h('button', {
          key,
          type: 'button',
          role: 'tab',
          id: `claw-tab-${key}`,
          className: 'claw-tab',
          'aria-selected': active ? 'true' : 'false',
          // Only the active panel is rendered, so only its tab owns a live aria-controls IDREF; inactive tabs would
          // otherwise point at nonexistent elements (invalid ARIA).
          ...(active ? { 'aria-controls': `claw-panel-${key}` } : {}),
          ...(countLabel === undefined ? {} : { 'aria-label': countLabel }),
          tabIndex: active ? 0 : -1,
          'data-claw-tab': key,
          onClick: () => setTab(key),
          onKeyDown: onTabKeyDown,
        },
        t(TAB_LABELS[key]),
        count !== null ? h('span', { className: 'claw-tab-count', 'aria-hidden': 'true' }, String(count)) : null)
      }

      return h('div', { className: 'claw-page' },
        h('style', null, PAGE_CSS),
        h('p', { className: 'claw-topline' },
          h('span', { className: 'claw-status-dot', 'aria-hidden': 'true' }),
          t('pageIntro')),
        !writable ? h('p', { className: 'claw-notice' }, t('readonly')) : null,
        h('div', { className: 'claw-tabs', role: 'tablist', 'aria-label': t('tabsLabel') },
          TAB_ORDER.map(renderTab)),
        renderPanel(),
      )
    }
  },
})
