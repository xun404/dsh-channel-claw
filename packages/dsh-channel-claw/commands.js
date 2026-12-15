/**
 * Claw tools chat commands and command-permission layer.
 *
 * The official `@deepseek-ai/dsh-im-session-commands` plugin already answers `/stop`, `/clear`, `/new`, `/status`,
 * `/help` and passthrough commands such as `/compact`. It only offers operator-level configuration in its row
 * (`allow`/`admins`), which is not editable from a settings page and has no per-command granularity. Claw tools adds
 * a prepended `im/message` listener (registered after the native one, therefore running before it) that:
 *
 * - **Completes the built-in command set** with three bot-facing commands:
 *   - `/whoami` — shows the sender id, chat key/type and bot identity, plus whether the sender counts as an admin.
 *     This is what a person needs to fill the admin list (or to debug why a command was denied).
 *   - `/context` — read-only context window usage of the sender's session (role session when routed, otherwise the
 *     native session), including the provider-reported prompt/window, estimated next-request pressure, surface node
 *     count and the idle watcher's compactable-history figure.
 *   - `/effort` — shows the bot dispatcher's model, configured thinking level and the levels the model advertises;
 *     `/effort <level>` validates and persists a per-bot `botEffort` override through the profile configuration
 *     editor (the same store the Plugins page writes), and `/effort default` clears it. The change is volatile, so
 *     the running dispatcher agent switches on the next step.
 *   - `/help` is handled here as well so the new commands and the current permission marks appear in one list; the
 *     native help text has no extension point.
 * - **Enforces configurable permissions for privileged commands** (`/stop`, `/clear`, `/new`, `/compact` and
 *   `/effort <level>`). Read-only commands (`/help`, `/status`, `/whoami`, `/context`, bare `/effort`) are always allowed, like
 *   the native plugin's rule for `/status` and `/help`. The policy is a default mode (`commandAccess`: `all` or
 *   `admins`), an admin sender list (`commandAdmins`) and optional per-command overrides (`commandRules`), all
 *   editable live on the Claw tools configuration page.
 * - **Honours role sessions.** When the role-preset router (`roles.js`) routes the sender's messages into an
 *   independent admin/user session, the same routed commands execute against the sender's own role session instead
 *   of the native chat-wide lookup: `/new` and `/clear` reset only that role's session, `/stop` stops only that
 *   role's live agent, `/status` reports it, and passthrough commands such as `/compact` run against its agent.
 *   Without role routing (a role following the native preset) the native plugin keeps handling them as before.
 *
 * Design notes:
 * - **Additive, never a replacement.** Only messages that are an addressed slash command are inspected. Native
 *   privileged commands that pass the gate are forwarded with `next()` so the native plugin keeps owning execution,
 *   durable receipts, session selection and side effects. A denial or an extension command is answered here with a
 *   message-keyed `operationId`, so a redelivered message does not publish a second reply. If Claw tools is disabled
 *   or absent, the native commands behave exactly as before.
 * - **Admin matching.** A sender matches an entry in `commandAdmins` as a bare platform user id (`ou_xxx`, Weixin
 *   `o9…@im.wechat`), as `platform:userId` (`weixin:o9…`), or as `botId|userId` with either the Satori bot id
 *   (`weixin:f92f…|o9…`, the native convention) or the connector record id (`bot-9fdf…|o9…`). In addition, the bot's
 *   recorded owner (`imConnector` bot record, the person who scanned the QR code) always counts as an admin, so
 *   switching a bot to admin-only does not lock its owner out of `/stop`/`/new`.
 * - **Unknown commands fall through to the dispatcher as model input.** A `/name` that is neither a native built-in
 *   nor a configured passthrough nor one of ours is passed to `next()`; for a role-routed sender the Claw role router
 *   then delivers it to the sender's role session (the native dispatcher would have taken it for a native session).
 *   This keeps every slash-prefixed message inside the sender's role preset instead of leaking to the native preset.
 * - **Passthrough names are read from the native row.** If the native `im-session-commands` row is configured with
 *   extra `passthrough` names, those are gated as privileged too; default is `compact`. Reading its config is
 *   read-only and optional (missing service → default).
 * - **No reply text is ever derived from untrusted input** except the short `/effort` argument, which is validated
 *   against the model's advertised ids (and echoed only briefly in an error hint). All replies are plain text; the
 *   chat adapter formats them like native command replies.
 *
 * @module @dsh-channel/dsh-channel-claw/commands
 */

import { DEFAULT_IDLE_MS, DEFAULT_MIN_TOKENS, formatContextReport } from './context.js'
import { createClawIdentity, errorText, readNumber, readString, readStringMap } from './identity.js'

/** Outcome attribution of replies produced by this layer. */
export const CLAW_COMMAND_BY = 'claw-commands'

/** Row id of this plugin in the profile patch; used to locate its loader entry for `/effort` persistence. */
export const CLAW_ROW_ID = 'dsh-channel-claw'

/** Row id of the native session-commands plugin; read only to mirror its configured passthrough names. */
export const NATIVE_COMMANDS_ROW_ID = 'im-session-commands'

/** Read-only commands that are always allowed (native parity: `/status` and `/help` are never restricted). */
export const READ_ONLY_COMMANDS = new Set(['help', 'status', 'whoami', 'context'])

/** Native built-in command names (the ones the official plugin answers without passthrough config). */
export const NATIVE_BUILTINS = new Set(['stop', 'clear', 'new', 'status', 'help'])

/** Native passthrough default when the native row cannot be read. */
export const DEFAULT_PASSTHROUGH = ['compact']

/** Values accepted by `/effort` to clear this bot's override. */
const DEFAULT_EFFORT_TOKENS = new Set(['default', 'auto', 'reset', '默认', '自动'])

/** Commands that can appear in the per-command override map (`commandRules`). */
export const GUARDED_COMMANDS = ['stop', 'clear', 'new', 'compact', 'effort']

/** Denied reply; same Chinese wording as the native plugin so users see one consistent message. */
export const DENIED_REPLY = '你没有权限执行这个命令。'

/** Read the `commandAccess` mode, accepting only `'all'`/`'admins'`. */
function readAccess(field) {
  return readString(field, 'all') === 'admins' ? 'admins' : 'all'
}

/**
 * Build the command handler of one Claw tools plugin instance.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context (carries `im`, `agents`, optional `llm`,
 *   `configEditor`, `imConnector`).
 * @param {{commandAccess?: unknown, commandAdmins?: unknown, commandRules?: unknown, botEffort?: unknown}} config row
 *   configuration (volatile references or plain values).
 * @param {{identity?: ReturnType<typeof createClawIdentity>, roles?: any}} [options] shared identity helpers and the
 *   role-preset router used to route privileged commands to the sender's role session when role presets are active.
 * @returns {{handle: (event: any, next: () => Promise<any>) => Promise<any>}} the `im/message` handler.
 */
export function createClawCommands(ctx, config = {}, options = {}) {
  const identity = options.identity ?? createClawIdentity(ctx, config)
  const roles = options.roles
  const botInfo = identity.botInfo
  const isAdmin = identity.isAdmin

  /** Configured default mode for privileged commands. */
  const accessMode = () => readAccess(config.commandAccess)

  /** Configured per-command overrides. */
  const ruleEntries = () => readStringMap(config.commandRules)

  /** The per-bot effort overrides (source id → level). */
  const effortOverrides = () => readStringMap(config.botEffort)

  /**
   * Required permission for one privileged command.
   *
   * A per-command rule wins over the global `commandAccess`; anything else follows the global mode. Read-only
   * commands never reach this helper.
   */
  const ruleFor = (name) => {
    const explicit = ruleEntries()[name]
    if (explicit === 'admins' || explicit === 'all') return explicit
    return accessMode()
  }

  /**
   * Required permission check for one privileged command name.
   * @returns {{ok: boolean, rule: string}} verdict and the resolved rule (`all`/`admins`).
   */
  const permit = (event, name, bot) => {
    const rule = ruleFor(name)
    if (rule === 'all') return { ok: true, rule }
    return { ok: isAdmin(event, bot), rule }
  }

  /**
   * The dispatcher route of the bot this message belongs to.
   *
   * The connector record is authoritative for a bot's answering agent; when the connector service is absent (a
   * minimal composition or a test), the hosted dispatcher session's recorded composition is used instead. Only
   * provider and model are needed to validate an effort.
   */
  const dispatchOf = (event, bot) => {
    const dispatch = bot.dispatch
    if (dispatch && typeof dispatch.provider === 'string' && typeof dispatch.model === 'string') {
      return { provider: dispatch.provider, model: dispatch.model }
    }
    try {
      const record = ctx.im.sessions.get(`im:dispatcher:${bot.sourceId}`)
      const composition = record?.composition
      if (composition && typeof composition.provider === 'string' && typeof composition.model === 'string') {
        return { provider: composition.provider, model: composition.model }
      }
    } catch {
      // Fall through: no dispatcher means the bot cannot set an effort.
    }
    return undefined
  }

  /** Read the levels the model advertises; `error` is set when the catalog/LLM cannot be consulted. */
  const availableEfforts = async (provider, model) => {
    let llm
    try {
      llm = ctx.get('llm')
    } catch {
      llm = undefined
    }
    if (!llm || typeof llm.resolveModelInfo !== 'function') return { efforts: [], error: 'llm 服务不可用' }
    try {
      const info = await llm.resolveModelInfo(provider, model)
      const efforts = Array.isArray(info?.reasoning?.efforts)
        ? info.reasoning.efforts
            .filter(level => level && typeof level.id === 'string' && level.id !== '')
            .map(level => ({ id: level.id, name: typeof level.name === 'string' ? level.name : level.id }))
        : []
      return { efforts }
    } catch (error) {
      return { efforts: [], error: errorText(error) }
    }
  }

  /** Passthrough names of the native row, read without modifying it; defaults to `compact`. */
  const passthroughNames = () => {
    try {
      const editor = ctx.get('configEditor')
      if (editor && typeof editor.entries === 'function') {
        const entry = editor.entries().find(row => row?.options?.id === NATIVE_COMMANDS_ROW_ID)
        const list = entry?.options?.config?.passthrough
        if (Array.isArray(list)) return list.filter(name => typeof name === 'string' && name !== '')
      }
    } catch {
      // A composition without configEditor still gets the default guard.
    }
    return [...DEFAULT_PASSTHROUGH]
  }

  /** Native command authority (`allow`/`admins`), read only to avoid bypassing the native gate on fallback paths. */
  const nativeAuthority = () => {
    try {
      const editor = ctx.get('configEditor')
      if (editor && typeof editor.entries === 'function') {
        const entry = editor.entries().find(row => row?.options?.id === NATIVE_COMMANDS_ROW_ID)
        const config = entry?.options?.config ?? {}
        const allow = config.allow === 'admins' ? 'admins' : 'all'
        const admins = Array.isArray(config.admins)
          ? config.admins.filter(entry => typeof entry === 'string' && entry !== '')
          : []
        return { allow, admins }
      }
    } catch {
      // A composition without configEditor keeps the native default (everyone).
    }
    return { allow: 'all', admins: [] }
  }

  /** Whether the native command plugin would let this sender run a privileged command (it only checks its own row). */
  const permittedByNative = (event) => {
    const { allow, admins } = nativeAuthority()
    if (allow !== 'admins') return true
    const sender = event?.message?.sender?.id
    const botId = event?.message?.chat?.bot
    return admins.includes(sender) || (typeof botId === 'string' && admins.includes(`${botId}|${sender}`))
  }

  /** Publish one reply, idempotent for a redelivered message key. */
  const reply = async (event, text) => {
    try {
      await event.reply(text, { operationId: `${CLAW_COMMAND_BY}:reply:${event.message.key}` })
    } catch (error) {
      ctx.logger.warn(`dsh-channel-claw: command reply failed: ${String(error)}`)
    }
  }

  /** Handled outcome of this layer. */
  const handled = (sessions) => ({
    kind: 'handled',
    by: CLAW_COMMAND_BY,
    ...(Array.isArray(sessions) && sessions.length > 0 ? { sessions } : {}),
  })

  /** Suffix describing the current permission requirement of one command, for `/help`. */
  const ruleNote = (name) => (ruleFor(name) === 'admins' ? '（需管理员）' : '')

  /** Build the complete command list: native built-ins, our extensions, passthrough commands and the policy line. */
  const helpText = () => {
    const access = accessMode()
    const passthrough = passthroughNames()
    const extras = passthrough.filter(name => !NATIVE_BUILTINS.has(name) && name !== 'effort')
    const lines = [
      '可用命令：',
      '',
      '会话控制：',
      `/stop — 停止当前聊天中正在运行的会话${ruleNote('stop')}`,
      `/new — 重置会话，开始新的上下文${ruleNote('new')}`,
      `/clear — 同 /new${ruleNote('clear')}`,
      '',
      '信息查询（所有人可用）：',
      '/status — 查看会话 ID、模型、运行状态与最近活动',
      '/context — 查看上下文窗口用量、消息节点与可压缩历史',
      '/whoami — 查看发送者 ID、聊天 ID、机器人信息、角色与命令权限',
      '/effort — 查看当前机器人的模型与思考强度',
      '/help — 显示本帮助',
      '',
    ]
    if (extras.length > 0) {
      lines.push('透传命令：')
      for (const name of passthrough) {
        if (NATIVE_BUILTINS.has(name) || name === 'effort') continue
        lines.push(`/${name} — 透传命令${ruleNote(name)}`)
      }
      lines.push('')
    }
    lines.push(
      '上下文与模型：',
      `/compact — 压缩当前会话历史${ruleNote('compact')}`,
      `/effort <级别> — 设置当前机器人的思考强度${ruleNote('effort')}（/effort default 恢复模型默认）`,
      '',
      `命令权限：${access === 'admins' ? '仅管理员与机器人所有者' : '所有人可执行'}（可在 Plugins → Claw tools 配置）`,
      '角色会话（启用角色预设时）：管理员与普通用户各自使用独立会话与 Agent 预设；/new、/clear、/stop、/status、/context、/compact 只作用于发送者自己的会话（/new、/status、/context、/compact 需在主会话；/stop 可在任一绑定聊天）。',
    )
    return lines.join('\n')
  }

  /** Current idle window / compactable-history floor, read from the row config (volatile references or plain). */
  const idleMsOf = () => Math.max(1, readNumber(config.idleMs, DEFAULT_IDLE_MS))
  const minTokensOf = () => Math.max(0, readNumber(config.minTokens, DEFAULT_MIN_TOKENS))

  /**
   * Resolve which session `/context` reports for this sender/chat.
   *
   * Mirrors `/status` scoping: a role-routed sender sees their role session; a native-following sender sees the bot's
   * native session; both must be bound to this chat and this chat must be the session's home. The returned record's
   * roleLabel/preset come from the live route, and a missing record returns a user-facing explanation instead of
   * waking a cold agent just to read metrics.
   */
  const contextTarget = async (event, bot) => {
    let roleInfo
    if (roles) {
      try {
        roleInfo = await roles.describeRole(event, bot)
      } catch {
        roleInfo = undefined
      }
    }
    let route
    if (roleInfo !== undefined) {
      if (roleInfo.routed) route = roleInfo
      else if (roles && typeof roles.nativeRouteFor === 'function') route = roles.nativeRouteFor(roleInfo)
      else route = { ...roleInfo, role: 'native', roleLabel: '默认', key: `im:dispatcher:${roleInfo.sourceId}`, routed: true, unavailable: false, preset: roleInfo.nativePreset }
    } else if (typeof bot?.sourceId === 'string' && bot.sourceId !== '') {
      route = { role: 'native', roleLabel: '默认', key: `im:dispatcher:${bot.sourceId}`, preset: undefined }
    } else {
      return { error: '无法确定当前会话：缺少机器人信息。' }
    }
    const label = typeof route.roleLabel === 'string' && route.roleLabel !== '' ? route.roleLabel : '默认'
    const chatKey = event?.message?.chat?.key
    let record
    try {
      record = ctx.im.sessions.get(route.key)
    } catch {
      record = undefined
    }
    if (record === undefined) return { error: `当前还没有${label}会话；发送一条消息后会自动创建。` }
    const bindings = Array.isArray(record.bindings) ? record.bindings : undefined
    if (bindings !== undefined && !bindings.some(binding => binding?.chat === chatKey)) {
      return { error: `当前聊天还没有绑定${label}会话。` }
    }
    if (bindings !== undefined && !bindings.some(binding => binding?.chat === chatKey && binding?.home === true)) {
      return { error: `当前聊天不是${label}会话的主会话；请在主会话查看 /context。` }
    }
    return { route, record, label }
  }

  /** Build the `/context` reply from the resolved session and the shared context measurement. */
  const contextText = async (event, bot) => {
    const target = await contextTarget(event, bot)
    if (target.error !== undefined) return target.error
    const { route, record, label } = target
    let session
    try {
      session = ctx.agents?.get?.(record.sessionId)?.session
    } catch {
      session = undefined
    }
    if (session === undefined) {
      try {
        session = ctx.get('sessions')?.get?.(record.sessionId)
      } catch {
        session = undefined
      }
    }
    if (session === undefined) return `会话：${record.sessionId}\n会话当前未打开；发送一条消息后再查看 /context。`
    const composition = record.composition ?? {}
    const fallback = dispatchOf(event, bot)
    const provider = typeof composition.provider === 'string' && composition.provider !== '' ? composition.provider : fallback?.provider
    const model = typeof composition.model === 'string' && composition.model !== '' ? composition.model : fallback?.model
    const modelText = typeof provider === 'string' && typeof model === 'string' && provider !== '' && model !== '' ? `${provider}/${model}` : undefined
    const activePreset = composition.agentPreset
    const preset = typeof activePreset === 'string' && activePreset !== ''
      ? activePreset
      : (typeof route.preset === 'string' && route.preset !== '' ? route.preset : undefined)
    let tokenMeter
    try {
      tokenMeter = ctx.get('tokenMeter')
    } catch {
      tokenMeter = undefined
    }
    return formatContextReport({
      session,
      tokenMeter,
      model: modelText,
      roleLabel: label,
      preset,
      idleMs: idleMsOf(),
      minTokens: minTokensOf(),
    })
  }

  /**
   * Build the `/whoami` reply: identities needed to fill the admin list and access rules, the sender's role and
   * effective Agent preset, and the current command policy.
   */
  const whoamiText = (event, bot, roleInfo) => {
    const message = event.message
    const chatType = message.chat?.ref?.type === 'group' ? '群聊' : '私聊'
    const access = accessMode()
    const admin = isAdmin(event, bot)
    let roleDetail
    if (roleInfo === undefined) roleDetail = '未知'
    else if (roleInfo.unavailable) roleDetail = `预设不可用 · 配置 ${roleInfo.configured || '—'}`
    else if (roleInfo.routed) {
      const fallback = roleInfo.fallbackFrom ? `（配置的 ${roleInfo.fallbackFrom} 不可用，已回退）` : ''
      const stale = roleInfo.activePreset !== undefined && roleInfo.activePreset !== roleInfo.preset
        ? ` · 当前会话仍为 ${roleInfo.activePreset}（下一条消息切换到 ${roleInfo.preset}）`
        : ''
      roleDetail = `独立会话 · 预设 ${roleInfo.preset}${fallback}${stale}`
    } else if (roleInfo.nativePreset) roleDetail = `跟随 Bots 页预设 ${roleInfo.nativePreset}`
    else roleDetail = '未配置回答 Agent'
    const roleLine = `角色：${roleInfo === undefined ? '未知' : `${roleInfo.roleLabel}（${roleDetail}）`}`
    const lines = [
      `发送者：${message.sender.id}`,
      `聊天：${message.chat.key}（${chatType}）${message.thread?.id ? `，线程 ${message.thread.id}` : ''}`,
      `机器人：${bot.platform || '未知平台'}${bot.label ? ` · ${bot.label}` : ''}${bot.botId ? `（${bot.botId}）` : ''}`,
      roleLine,
      `命令权限：${access === 'admins' ? '仅管理员与机器人所有者' : '所有人可执行'}${access === 'admins' ? `；你${admin ? '是管理员/所有者' : '不是管理员'}` : ''}`,
    ]
    return lines.join('\n')
  }

  /**
   * Handle `/effort [level|default]`: view is always allowed; setting/clearing is privileged.
   *
   * Validation uses `ctx.llm.resolveModelInfo` so an unsupported level is refused before it can be written. The write
   * goes through `ctx.configEditor.edit` on this plugin's loader entry, which persists the volatile `botEffort` map
   * through the same profile patch the Plugins page uses; the loader then commits the value live and emits
   * `loader/volatile-update`, so the running dispatcher agent switches on its next step. A deployment without the
   * config editor is told to use the Plugins page instead of pretending the change was saved.
   */
  const handleEffort = async (event, rawInput, bot) => {
    const dispatch = dispatchOf(event, bot)
    if (dispatch === undefined) {
      await reply(event, '该机器人尚未配置回答 Agent（dispatcher），无法查看或设置思考强度。')
      return handled()
    }
    const route = `${dispatch.provider}/${dispatch.model}`
    const parts = rawInput.split(/\s+/).filter(Boolean)
    if (parts.length > 1) {
      await reply(event, '用法：/effort [low|high|max|default]')
      return handled()
    }
    const arg = parts[0]
    if (arg === undefined) {
      const configured = effortOverrides()[bot.sourceId] ?? ''
      const levels = await availableEfforts(dispatch.provider, dispatch.model)
      const lines = [`模型：${route}`, `思考强度：${configured !== '' ? `${configured}（已覆盖）` : '跟随模型默认'}`]
      if (levels.error !== undefined) lines.push(`可用级别：无法读取（${levels.error}）`)
      else if (levels.efforts.length === 0) lines.push('可用级别：该模型未声明思考强度')
      else lines.push(`可用级别：${levels.efforts.map(level => level.id).join(' / ')}`)
      lines.push('提示：发送 /effort <级别> 设置，/effort default 恢复模型默认。')
      await reply(event, lines.join('\n'))
      return handled()
    }

    const verdict = permit(event, 'effort', bot)
    if (!verdict.ok) {
      await reply(event, DENIED_REPLY)
      return handled()
    }

    const wantDefault = DEFAULT_EFFORT_TOKENS.has(arg.toLowerCase())
    let canonical = ''
    if (!wantDefault) {
      const levels = await availableEfforts(dispatch.provider, dispatch.model)
      if (levels.error !== undefined) {
        await reply(event, `无法校验思考强度：${levels.error}`)
        return handled()
      }
      const match = levels.efforts.find(level => level.id.toLowerCase() === arg.toLowerCase())
      if (match === undefined) {
        const hint = levels.efforts.length > 0 ? `可用：${levels.efforts.map(level => level.id).join(' / ')}` : '该模型未声明思考强度'
        await reply(event, `不支持的思考强度：${arg}。${hint}`)
        return handled()
      }
      canonical = match.id
    }

    let editor
    let entry
    try {
      editor = ctx.get('configEditor')
      entry = editor && typeof editor.entries === 'function'
        ? editor.entries().find(row => row?.options?.id === CLAW_ROW_ID)
        : undefined
    } catch {
      editor = undefined
    }
    if (!editor || entry === undefined || typeof editor.edit !== 'function') {
      await reply(event, '当前部署无法从聊天写入配置，请在 Plugins → Claw tools 页面设置思考强度。')
      return handled()
    }
    try {
      await editor.edit(entry, (current) => {
        const map = current && typeof current.botEffort === 'object' && !Array.isArray(current.botEffort) && current.botEffort !== null
          ? { ...current.botEffort }
          : {}
        if (wantDefault) delete map[bot.sourceId]
        else map[bot.sourceId] = canonical
        return { ...(current ?? {}), botEffort: map }
      })
    } catch (error) {
      await reply(event, `保存思考强度失败：${errorText(error)}`)
      return handled()
    }
    await reply(event, wantDefault ? '已恢复默认思考强度（跟随模型默认）。' : `已设置思考强度：${canonical}（立即生效）。`)
    return handled()
  }

  /**
   * The `im/message` waterfall handler.
   *
   * Only addressed messages carrying a parsed `command` are considered; everything else falls through untouched.
   * Ordering: our commands → permission gate for privileged native commands → real role-session commands when the
   * sender is role-routed → `next()` (native plugin or the rest of the waterfall). The whole body is wrapped so an
   * internal failure logs and falls through instead of breaking message intake.
   */
  const handle = async (event, next) => {
    const message = event?.message
    const command = message?.command
    if (command === undefined || !message?.addressed) return next()
    const name = typeof command.name === 'string' ? command.name : ''
    const rawInput = typeof command.rawInput === 'string' ? command.rawInput.trim() : ''
    if (name === '') return next()
    const bot = botInfo(event)
    try {
      if (name === 'help') {
        await reply(event, helpText())
        return handled()
      }
      if (name === 'whoami') {
        let roleInfo
        try {
          roleInfo = roles ? await roles.describeRole(event, bot) : undefined
        } catch {
          roleInfo = undefined
        }
        await reply(event, whoamiText(event, bot, roleInfo))
        return handled()
      }
      if (name === 'effort') return await handleEffort(event, rawInput, bot)
      if (name === 'context') {
        if (rawInput !== '') {
          await reply(event, '用法：/context')
          return handled()
        }
        await reply(event, await contextText(event, bot))
        return handled()
      }

      // Native read-only commands are always allowed (native parity). `/status` reports the sender's role session
      // when role presets route them; when the bot already has role sessions, a native-following sender is scoped to
      // the native session so native home discovery can never pick another role's record.
      if (name === 'status') {
        if (roles) {
          const target = await roles.describeRole(event, bot)
          if (target.routed) return await roles.runRoutedCommand(event, target, 'status', rawInput)
          if (await roles.hasRoleSessionsForChat(event)) {
            return await roles.runRoutedCommand(event, roles.nativeRouteFor(target), 'status', rawInput)
          }
        }
        return next()
      }
      const passthrough = passthroughNames()
      const privileged = name === 'stop' || name === 'clear' || name === 'new' || passthrough.includes(name)
      if (!privileged) return next()
      const verdict = permit(event, name, bot)
      if (!verdict.ok) {
        await reply(event, DENIED_REPLY)
        return handled()
      }
      // Role-routed senders act only on their own role session. A native-following sender on a bot that has role
      // sessions is scoped to the native session: native `/stop` targets every chat-bound record, so forwarding it
      // could stop the other role's agent. The native row's own `allow`/`admins` gate is mirrored before redirecting.
      if (roles) {
        const target = await roles.describeRole(event, bot)
        if (target.routed) return await roles.runRoutedCommand(event, target, name, rawInput)
        if (await roles.hasRoleSessionsForChat(event) && permittedByNative(event)) {
          return await roles.runRoutedCommand(event, roles.nativeRouteFor(target), name, rawInput)
        }
      }
      return next()
    } catch (error) {
      ctx.logger.warn(`dsh-channel-claw: command /${name} failed: ${String(error)}`)
      await reply(event, `命令执行失败：${errorText(error)}`)
      return handled()
    }
  }

  return { handle, helpers: { ruleFor, isAdmin, passthroughNames } }
}
