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
 * ## Why both settings are edited live
 *
 * The Host plugin declares `idleMs` and `minTokens` as volatile. A volatile write commits the new values into the
 * running plugin and emits `loader/volatile-update`; the plugin re-arms its timers, so saving here takes effect on the
 * next idle window without remounting the plugin and without dropping the timers of other sessions. The copy under the
 * Save button says so; keep that promise true if the Host fields ever stop being volatile.
 *
 * ## Bot model effort section
 *
 * The second section lists the bots from the official Bots page (via the `imConnector` Remote's `watch` stream) and
 * lets the user pick a reasoning effort for each bot's answering agent. Bot data is not part of this row's form, so
 * it is read through the optional `remote.imConnector` / `remote.models` child injection and cached in the page's
 * local state; the read-only model catalog supplies the exact levels the bot's provider/model advertises. The
 * selected levels are stored in this row's volatile `botEffort` map keyed by source id (`im-connector:bot-…`), and
 * the Host plugin applies them to the dispatcher agents without changing the native Bots page. When the Bots page or
 * model catalog is not mounted, the section explains why it cannot list bots and still allows clearing overrides.
 *
 * ## Commands & permissions section
 *
 * The third section edits the command policy consumed by the host's prepended `im/message` listener: the global
 * access mode for privileged commands, the admin sender ids (one per line; `/whoami` exposes the id) and optional
 * per-command overrides for `/stop`, `/new`, `/clear`, `/compact` and `/effort <level>`. These fields are volatile
 * row configuration like the others, so saving reconfigures the running command gate without a remount. Admin
 * entries and rule values are free-form ids/levels from the operator; the host validates nothing here because
 * matching happens against real message senders, and an unknown rule key is ignored by the command layer.
 *
 * ## Bot-sessions section
 *
 * The fourth section lists each connector bot's dispatcher session and offers a one-click clear (per bot and for all
 * bots). Listing and clearing go through the Host's authenticated same-origin connection route
 * `GET/POST /api/claw-tools/sessions` rather than a generated Remote: the row is plain ESM, and the browser already
 * holds an authenticated same-origin connection. The Host resets sessions with the native `im.sessions.reset`
 * (equivalent to `/new`); this page only confirms the result and reloads the list. When the route is absent (a
 * non-web composition) or the request fails, the section explains the failure instead of hiding the button.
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
 * import; values are inline style objects because the module loader gives this bundle no CSS pipeline. Both
 * dictionaries are registered under the `channelClaw` locale namespace; `props.t` comes from the slot's `locale`
 * option and falls back to the built-in Chinese dictionary if a deployment runs without a locale service.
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

    // Flat dictionaries with `{name}` placeholders: the locale service interpolates values, and the `format` fallback
    // below uses the same syntax so both paths behave identically.
    const zh = {
      summary: '静默 {minutes} 分钟后压缩 · 低于 {tokens} tokens 不压缩',
      summaryDefault: '静默 30 分钟后压缩 · 低于 8000 tokens 不压缩',
      intro: '当 IM 机器人会话在一段时间内没有新消息时，自动在会话内执行 /compact 压缩历史，让下一次消息从更短、可缓存的上下文开始。只作用于 IM 托管会话（飞书 / 微信等机器人），不触碰普通 Web 会话。',
      section: '压缩策略',
      idleLabel: '静默窗口（分钟）',
      idleHint: '一条消息之后，多久没有任何新活动触发压缩。正在运行的对话不会被中断，会顺延一个窗口。',
      tokensLabel: '最小上下文压力（tokens）',
      tokensHint: '上下文小于该值时不做压缩，避免为很短的对话白做摘要。',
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
      restartHint: '不会重启插件',
      effortSection: '机器人模型（思考强度）',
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
      effortNoOverride: '当前没有覆盖项',
      permSection: '命令与权限',
      permIntro: '内建命令只响应已 @ 机器人的斜杠命令。只读命令（/help、/status、/whoami、/effort 查看）始终所有人可用；特权命令（/stop、/new、/clear、/compact、/effort 设置）按以下规则控制，不修改原生 IM 命令插件。',
      permAccessLabel: '特权命令权限',
      permAccessAll: '所有人可执行（原生默认）',
      permAccessAdmins: '仅管理员与机器人所有者',
      permAdminsLabel: '管理员发送者 ID（每行一个）',
      permAdminsHint: '支持用户 ID（ou_xxx、o9cq…@im.wechat）、平台:用户ID（weixin:o9cq…）或 botId|用户ID；聊天里发 /whoami 可查看发送者 ID。机器人所有者（Bots 页记录）自动视为管理员。',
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
      sessionIntro: '一键清除机器人对话的会话上下文（dispatcher）：清除后相当于在聊天里发送 /new，下一次消息会开启全新的上下文。不会删除历史日志，也不会改动机器人配置、登录凭据或聊天准入。',
      sessionLoading: '正在读取机器人会话…',
      sessionLoadError: '读取机器人会话失败：{message}',
      sessionRefresh: '刷新会话状态',
      sessionInfo: '会话：{id} · 绑定 {chats} 个聊天 · {status}',
      sessionNoSession: '暂无会话（机器人还没有收到过消息，或尚未配置回答 Agent）。',
      sessionStatusRunning: '运行中',
      sessionStatusIdle: '在线空闲',
      sessionStatusCold: '未连接（冷会话）',
      sessionClearOne: '清除此会话',
      sessionClearAll: '一键清除全部机器人会话',
      sessionClearing: '正在清除…',
      sessionCleared: '已清除 {count} 个机器人会话，下一轮消息将使用新上下文。',
      sessionNothing: '没有可清除的会话。',
      sessionClearError: '清除会话失败：{message}',
      sessionHint: '清除按钮只作用于当前机器人列表中的 dispatcher 会话，等同原生 /new；正在运行的回合会被取消。',
      sessionNoBots: '当前没有机器人。',
    }
    const en = {
      summary: 'Compacts after {minutes} min idle · skips below {tokens} tokens',
      summaryDefault: 'Compacts after 30 min idle · skips below 8000 tokens',
      intro: 'When an IM bot conversation sees no new message for a while, /compact runs inside the session so the next message starts from a shorter, cacheable context. Only hosted IM sessions (Feishu / Weixin bots) are touched; ordinary Web sessions are never compacted.',
      section: 'Compaction policy',
      idleLabel: 'Idle window (minutes)',
      idleHint: 'How long a conversation waits without any new activity before compaction. A running turn is never interrupted; the attempt is deferred by one window.',
      tokensLabel: 'Minimum context pressure (tokens)',
      tokensHint: 'Sessions below this pressure are left alone: summarising a tiny history costs more than it saves.',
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
      restartHint: 'no plugin restart',
      effortSection: 'Bot model (reasoning effort)',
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
      effortNoOverride: 'No overrides',
      permSection: 'Chat commands & permissions',
      permIntro: 'Built-in commands only answer addressed slash commands. Read-only commands (/help, /status, /whoami, viewing /effort) stay open to everyone; privileged commands (/stop, /new, /clear, /compact, setting /effort) follow the rules below. The native IM commands plugin is not modified.',
      permAccessLabel: 'Privileged command access',
      permAccessAll: 'Everyone (native default)',
      permAccessAdmins: 'Admins and the bot owner only',
      permAdminsLabel: 'Admin sender IDs (one per line)',
      permAdminsHint: 'Accepts a bare user id (ou_xxx, o9cq…@im.wechat), platform:userId (weixin:o9cq…), or botId|userId. Send /whoami in the chat to see your sender id. The bot owner recorded on the Bots page always counts as an admin.',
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
      sessionIntro: 'Clear one or all bot conversation contexts (dispatcher sessions) in one click. Clearing is equivalent to sending /new in the chat: the next message starts a fresh context. History logs are kept; bot configuration, credentials and chat access are untouched.',
      sessionLoading: 'Reading bot sessions…',
      sessionLoadError: 'Reading bot sessions failed: {message}',
      sessionRefresh: 'Refresh sessions',
      sessionInfo: 'Session: {id} · {chats} chat(s) bound · {status}',
      sessionNoSession: 'No session yet (the bot has not received a message, or has no answering agent configured).',
      sessionStatusRunning: 'running',
      sessionStatusIdle: 'online, idle',
      sessionStatusCold: 'cold (not connected)',
      sessionClearOne: 'Clear session',
      sessionClearAll: 'Clear all bot sessions',
      sessionClearing: 'Clearing…',
      sessionCleared: 'Cleared {count} bot session(s); the next message starts a new context.',
      sessionNothing: 'Nothing to clear.',
      sessionClearError: 'Clearing sessions failed: {message}',
      sessionHint: 'Clear buttons only touch dispatcher sessions of the listed bots, equivalent to native /new; a running turn is cancelled.',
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
     * Readers for the bot-effort section, filled by the optional `remote.imConnector` / `remote.models` child
     * injection in `apply`. Kept in one module-scoped object because `plugins.row.config` passes the component only
     * the Host form; a single page instance exists per browser page, and the readers are cleared when the optional
     * child is disposed.
     */
    const pageServices = {
      loadBots: undefined,
      loadCatalog: undefined,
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

    /** Ask the Host to clear one bot's session (sourceId) or all listed bots (undefined); resolves the result body. */
    async function clearBotSessions(sourceId) {
      const response = await fetch(SESSIONS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(sourceId === undefined ? {} : { sourceId }),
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

    // Theme tokens keep this readable in light and dark mode without importing the primitives package. `primary` and
    // `secondary` are functions because a button's style depends on whether it is disabled.
    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '640px', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: 1.6 },
      intro: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
      section: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '16px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)' },
      heading: { margin: 0, fontSize: '13px', fontWeight: 600 },
      field: { display: 'flex', flexDirection: 'column', gap: '6px' },
      labelRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      label: { fontWeight: 500 },
      badge: { fontSize: '11px', padding: '1px 6px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
      input: { height: '32px', width: '180px', boxSizing: 'border-box', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', outline: 'none' },
      select: { height: '32px', minWidth: '260px', maxWidth: '100%', padding: '0 8px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: '13px' },
      selectSmall: { height: '30px', minWidth: '150px', padding: '0 8px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px' },
      textarea: { width: '100%', maxWidth: '440px', minHeight: '66px', boxSizing: 'border-box', padding: '8px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', lineHeight: 1.5, resize: 'vertical', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
      ruleList: { display: 'flex', flexDirection: 'column', gap: '8px' },
      ruleRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
      botList: { display: 'flex', flexDirection: 'column' },
      botRow: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' },
      meta: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      error: { margin: 0, color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' },
      actions: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      primary: (disabled) => ({ height: '32px', padding: '0 14px', borderRadius: '8px', border: '1px solid transparent', background: disabled ? 'var(--dsw-alias-state-idle-primary)' : 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-base)', fontSize: '13px', fontWeight: 500, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.7 : 1 }),
      secondary: (disabled) => ({ height: '32px', padding: '0 14px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.6 : 1 }),
      danger: (disabled) => ({ height: '32px', padding: '0 14px', borderRadius: '8px', border: '1px solid var(--dsw-alias-state-error-primary)', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', fontSize: '13px', fontWeight: 500, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1 }),
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: '12px' },
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
    }

    /**
     * The configuration page component, rendered for both `view: 'page'` and `view: 'summary'`.
     *
     * Hooks are called before any early return so the hook order stays stable across status transitions; the summary
     * branch is an ordinary `if` after the hooks for that reason.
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

      // Re-sync the drafts whenever the Host accepts a new revision: under the page's serial write queue every
      // accepted write (this page's save/reset or another surface's edit) bumps the revision, so this is the single
      // source of truth. Depending on `revision` rather than the whole `state` object avoids clobbering typing on
      // unrelated snapshot updates.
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

      // Load the bot-session list from the authenticated Host route. The tick reloads it after a clear or a manual
      // refresh; a previous result stays out of the way while loading (the list renders the loading line instead).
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
        return h('p', { style: styles.intro }, t('noForm'))
      }
      if (state.status === 'loading') {
        return h('p', { style: styles.intro }, t('loading'))
      }
      if (state.status === 'unavailable') {
        return h('p', { style: styles.intro }, t('unavailable'))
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
      const renderRuleRow = (name, label) => h('div', { style: styles.ruleRow, key: name },
        h('label', { style: styles.label, htmlFor: `cc-rule-${name}` }, label),
        h('select', {
          id: `cc-rule-${name}`,
          style: styles.selectSmall,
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

      // Clear one bot's session or every listed bot's session. The Host resets dispatcher sessions with the native
      // IM reset; the page only reloads the list afterwards and reports how many were cleared (or that none existed).
      const clearSessions = async (sourceId) => {
        if (sessionCsrf) return
        setSessionBusy(sourceId === undefined ? 'all' : sourceId)
        setSessionStatus('idle')
        setSessionMessage('')
        try {
          const result = await clearBotSessions(sourceId)
          const count = Number.isFinite(result.count) ? result.count : 0
          setSessionStatus('saved')
          setSessionMessage(count > 0 ? t('sessionCleared', { count }) : t('sessionNothing'))
          setSessionsTick(tick => tick + 1)
        } catch (error) {
          setSessionStatus('failed')
          setSessionMessage(t('sessionClearError', { message: error && error.message ? error.message : String(error) }))
        } finally {
          setSessionBusy('')
        }
      }

      /** Render one bot's session row: identity, session details and its own one-click clear button. */
      const renderSessionRow = (bot) => {
        const session = bot && bot.session ? bot.session : null
        const sourceId = bot && typeof bot.sourceId === 'string' ? bot.sourceId : ''
        const label = bot.label || bot.botId || sourceId
        const meta = [bot.platform, bot.botId].filter(Boolean).join(' · ')
        const statusText = session === null
          ? ''
          : session.status === 'running' ? t('sessionStatusRunning')
            : session.status === 'idle' ? t('sessionStatusIdle') : t('sessionStatusCold')
        const info = session === null
          ? t('sessionNoSession')
          : t('sessionInfo', {
              id: session.sessionId,
              chats: Array.isArray(session.bindings) ? session.bindings.length : 0,
              status: statusText,
            })
        const busyHere = sessionBusy === sourceId
        return h('div', { style: styles.botRow, key: sourceId },
          h('div', { style: styles.labelRow },
            h('span', { style: styles.label }, label),
            meta ? h('span', { style: styles.meta }, meta) : null,
            session !== null && session.status === 'running' ? h('span', { style: styles.badge }, t('sessionStatusRunning')) : null,
          ),
          h('p', { style: session === null ? styles.hint : styles.meta }, info),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button',
              style: styles.danger(sessionCsrf || session === null),
              disabled: sessionCsrf || session === null,
              onClick: () => { void clearSessions(sourceId) },
            }, busyHere ? t('sessionClearing') : t('sessionClearOne')),
          ),
        )
      }

      /**
       * Render one bot row: its label, platform/model route, override marker and the effort control.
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
          control = h('p', { style: styles.hint }, t('effortNoDispatcher'))
        } else {
          const choices = effortChoices(catalog, dispatch.provider, dispatch.model)
          if (choices.status === 'ready') {
            const options = [{ id: '', name: t('effortDefault') }, ...choices.efforts.map(level => ({ id: level.id, name: level.name || level.id }))]
            if (value !== '' && !options.some(option => option.id === value)) options.push({ id: value, name: value })
            control = h('select', {
              id: controlId,
              style: styles.select,
              value,
              disabled: effortDisabled,
              onChange: event => setValue(event.target.value),
            }, options.map(option => h('option', { key: option.id, value: option.id }, option.name)))
          } else if (choices.status === 'none') {
            control = value === ''
              ? h('p', { style: styles.hint }, t('effortNone'))
              : h('select', {
                  id: controlId,
                  style: styles.select,
                  value,
                  disabled: effortDisabled,
                  onChange: event => setValue(event.target.value),
                },
                h('option', { value: '' }, t('effortDefault')),
                h('option', { value }, value))
          } else {
            control = h('input', {
              id: controlId,
              style: styles.input,
              type: 'text',
              value,
              disabled: effortDisabled,
              placeholder: t('effortPlaceholder'),
              onChange: event => setValue(event.target.value),
            })
          }
        }
        return h('div', { style: styles.botRow, key: sourceId },
          h('div', { style: styles.labelRow },
            h('label', { htmlFor: dispatch ? controlId : undefined, style: styles.label }, bot.label || bot.id),
            h('span', { style: styles.meta }, `${bot.platform}${dispatch ? ` · ${dispatch.provider}/${dispatch.model}` : ''}`),
            over ? h('span', { style: styles.badge }, t('overridden')) : null,
          ),
          control,
        )
      }

      /**
       * Render one labelled numeric field.
       *
       * `fieldName` is the Host field (`idleMs` / `minTokens`) because that is what `state.user` and the mutation
       * paths use; `draftKey` is the local draft key (`minutes` / `minTokens`). Keeping the two apart is what lets
       * the input show minutes while the Host field is `idleMs`.
       */
      const renderField = ({ fieldName, draftKey, label, hint, min, max, invalid, invalidText }) => {
        const over = overridden(state, fieldName)
        return h('div', { style: styles.field, key: fieldName },
          h('div', { style: styles.labelRow },
            h('label', { style: styles.label, htmlFor: `cc-${fieldName}` }, label),
            over ? h('span', { style: styles.badge }, t('overridden')) : null,
          ),
          h('input', {
            id: `cc-${fieldName}`,
            style: styles.input,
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
          invalid ? h('p', { style: styles.error }, invalidText) : null,
          h('p', { style: styles.hint }, hint),
        )
      }

      return h('div', { style: styles.root },
        h('p', { style: styles.intro }, t('intro')),
        h('section', { style: styles.section, 'aria-label': t('section') },
          h('h3', { style: styles.heading }, t('section')),
          renderField({
            fieldName: 'idleMs', draftKey: 'minutes', label: t('idleLabel'), hint: t('idleHint'),
            min: 1, max: MAX_MINUTES, invalid: !minutesValid, invalidText: t('invalidMinutes', { max: MAX_MINUTES }),
          }),
          renderField({
            fieldName: 'minTokens', draftKey: 'minTokens', label: t('tokensLabel'), hint: t('tokensHint'),
            min: 0, invalid: !tokensValid, invalidText: t('invalidTokens'),
          }),
          h('div', { style: styles.actions },
            h('button', { type: 'button', style: styles.primary(disabled || !valid), disabled: disabled || !valid, onClick: save }, busy ? t('saving') : t('save')),
            h('button', { type: 'button', style: styles.secondary(disabled || !hasOverride), disabled: disabled || !hasOverride, onClick: reset }, t('reset')),
            status === 'saved' ? h('span', { style: styles.ok, role: 'status' }, t('saved')) : null,
            status === 'failed' || status === 'refused' ? h('span', { style: styles.error, role: 'alert' }, message) : null,
          ),
        ),
        h('section', { style: styles.section, 'aria-label': t('effortSection') },
          h('div', { style: styles.labelRow },
            h('h3', { style: styles.heading }, t('effortSection')),
            h('button', {
              type: 'button',
              style: styles.secondary(botsState === 'loading'),
              disabled: botsState === 'loading',
              onClick: () => setReloadTick(tick => tick + 1),
            }, t('effortRefresh')),
          ),
          h('p', { style: styles.hint }, t('effortIntro')),
          botsState === 'loading'
            ? h('p', { style: styles.hint }, t('effortLoading'))
            : botsState === 'unavailable'
              ? h('p', { style: styles.hint }, t('effortUnavailable'))
              : botsState === 'error'
                ? h('p', { style: styles.error, role: 'alert' }, t('effortError', { message: botsError }))
                : bots.length === 0
                  ? h('p', { style: styles.hint }, t('effortNoBots'))
                  : h('div', { style: styles.botList }, bots.map(renderEffortRow)),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button',
              style: styles.primary(effortDisabled || botsState !== 'ready'),
              disabled: effortDisabled || botsState !== 'ready',
              onClick: saveEffort,
            }, effortBusy ? t('saving') : t('effortSave')),
            h('button', {
              type: 'button',
              style: styles.secondary(effortDisabled || !hasEffortOverride),
              disabled: effortDisabled || !hasEffortOverride,
              onClick: resetEffort,
            }, t('effortReset')),
            effortStatus === 'saved' ? h('span', { style: styles.ok, role: 'status' }, t('effortSaved')) : null,
            effortStatus === 'failed' || effortStatus === 'refused' ? h('span', { style: styles.error, role: 'alert' }, effortMessage) : null,
          ),
          botsState === 'ready' ? h('p', { style: styles.hint }, t('effortHint')) : null,
        ),
        h('section', { style: styles.section, 'aria-label': t('permSection') },
          h('h3', { style: styles.heading }, t('permSection')),
          h('p', { style: styles.hint }, t('permIntro')),
          h('div', { style: styles.field },
            h('div', { style: styles.labelRow },
              h('label', { htmlFor: 'cc-commandAccess', style: styles.label }, t('permAccessLabel')),
              overridden(state, 'commandAccess') ? h('span', { style: styles.badge }, t('overridden')) : null,
            ),
            h('select', {
              id: 'cc-commandAccess',
              style: styles.select,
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
          h('div', { style: styles.field },
            h('div', { style: styles.labelRow },
              h('label', { htmlFor: 'cc-commandAdmins', style: styles.label }, t('permAdminsLabel')),
              overridden(state, 'commandAdmins') ? h('span', { style: styles.badge }, t('overridden')) : null,
            ),
            h('textarea', {
              id: 'cc-commandAdmins',
              style: styles.textarea,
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
            h('p', { style: styles.hint }, t('permAdminsHint')),
          ),
          h('div', { style: styles.field },
            h('div', { style: styles.labelRow },
              h('span', { style: styles.label }, t('permRulesLabel')),
              overridden(state, 'commandRules') ? h('span', { style: styles.badge }, t('overridden')) : null,
            ),
            h('p', { style: styles.hint }, t('permRulesHint')),
            h('div', { style: styles.ruleList },
              renderRuleRow('stop', t('permCmdStop')),
              renderRuleRow('new', t('permCmdNew')),
              renderRuleRow('clear', t('permCmdClear')),
              renderRuleRow('compact', t('permCmdCompact')),
              renderRuleRow('effort', t('permCmdEffort')),
            ),
          ),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button',
              style: styles.primary(permDisabled),
              disabled: permDisabled,
              onClick: savePermissions,
            }, permBusy ? t('saving') : t('permSave')),
            h('button', {
              type: 'button',
              style: styles.secondary(permDisabled || !hasPermOverride),
              disabled: permDisabled || !hasPermOverride,
              onClick: resetPermissions,
            }, t('permReset')),
            permStatus === 'saved' ? h('span', { style: styles.ok, role: 'status' }, t('permSaved')) : null,
            permStatus === 'failed' || permStatus === 'refused' ? h('span', { style: styles.error, role: 'alert' }, permMessage) : null,
          ),
          h('p', { style: styles.hint }, t('permHint')),
        ),
        h('section', { style: styles.section, 'aria-label': t('sessionSection') },
          h('div', { style: styles.labelRow },
            h('h3', { style: styles.heading }, t('sessionSection')),
            h('button', {
              type: 'button',
              style: styles.secondary(sessionsState === 'loading' || sessionCsrf),
              disabled: sessionsState === 'loading' || sessionCsrf,
              onClick: () => setSessionsTick(tick => tick + 1),
            }, t('sessionRefresh')),
          ),
          h('p', { style: styles.hint }, t('sessionIntro')),
          sessionsState === 'loading'
            ? h('p', { style: styles.hint }, t('sessionLoading'))
            : sessionsState === 'error'
              ? h('p', { style: styles.error, role: 'alert' }, t('sessionLoadError', { message: sessionsError }))
              : botSessions.length === 0
                ? h('p', { style: styles.hint }, t('sessionNoBots'))
                : h('div', { style: styles.botList }, botSessions.map(renderSessionRow)),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button',
              style: styles.danger(sessionCsrf || sessionsState !== 'ready' || !botSessions.some(bot => bot && bot.session !== null)),
              disabled: sessionCsrf || sessionsState !== 'ready' || !botSessions.some(bot => bot && bot.session !== null),
              onClick: () => { void clearSessions(undefined) },
            }, sessionBusy === 'all' ? t('sessionClearing') : t('sessionClearAll')),
            sessionStatus === 'saved' ? h('span', { style: styles.ok, role: 'status' }, sessionMessage) : null,
            sessionStatus === 'failed' ? h('span', { style: styles.error, role: 'alert' }, sessionMessage) : null,
          ),
          h('p', { style: styles.hint }, t('sessionHint')),
        ),
        !writable ? h('p', { style: styles.note }, t('readonly')) : null,
        h('p', { style: styles.note }, t('restartHint')),
      )
    }

    return {
      // `slots` renders the page; `locale` serves the `channelClaw` namespace through `props.t`. The Host form comes
      // from the slot props, so the settings service is not a dependency of the page.
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }))
        // Optional child: the bot list comes from the official Bots page's `imConnector` Remote and the model catalog
        // from the model-selection Remote. Without them the page stays registered and the effort section explains
        // why it cannot list bots; the plugin never requires those UI packages to load.
        ctx.inject(['remote', 'remote.imConnector', 'remote.models'], (scope) => {
          pageServices.loadBots = () => readBots(scope.remote)
          pageServices.loadCatalog = () => readCatalog(scope.remote)
          scope.effect(() => () => {
            pageServices.loadBots = undefined
            pageServices.loadCatalog = undefined
          }, 'dsh-channel-claw: bot readers')
        })
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: '@dsh-channel/dsh-channel-claw#dsh-channel-claw',
          locale: NS,
        }, ConfigPage)))
      },
    }
  },
})
