/**
 * Claw tools chat commands and command-permission layer.
 *
 * The official `@deepseek-ai/dsh-im-session-commands` plugin already answers `/stop`, `/clear`, `/new`, `/status`,
 * `/help` and passthrough commands such as `/compact`. It only offers operator-level configuration in its row
 * (`allow`/`admins`), which is not editable from a settings page and has no per-command granularity. Claw tools adds
 * a prepended `im/message` listener (registered after the native one, therefore running before it) that:
 *
 * - **Completes the built-in command set** with two bot-facing commands:
 *   - `/whoami` — shows the sender id, chat key/type and bot identity, plus whether the sender counts as an admin.
 *     This is what a person needs to fill the admin list (or to debug why a command was denied).
 *   - `/effort` — shows the bot dispatcher's model, configured thinking level and the levels the model advertises;
 *     `/effort <level>` validates and persists a per-bot `botEffort` override through the profile configuration
 *     editor (the same store the Plugins page writes), and `/effort default` clears it. The change is volatile, so
 *     the running dispatcher agent switches on the next step.
 *   - `/help` is handled here as well so the new commands and the current permission marks appear in one list; the
 *     native help text has no extension point.
 * - **Enforces configurable permissions for privileged commands** (`/stop`, `/clear`, `/new`, `/compact` and
 *   `/effort <level>`). Read-only commands (`/help`, `/status`, `/whoami`, bare `/effort`) are always allowed, like
 *   the native plugin's rule for `/status` and `/help`. The policy is a default mode (`commandAccess`: `all` or
 *   `admins`), an admin sender list (`commandAdmins`) and optional per-command overrides (`commandRules`), all
 *   editable live on the Claw tools configuration page.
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
 * - **Unknown commands stay untouched.** A `/name` that is neither a native built-in nor a configured passthrough nor
 *   one of ours is passed to `next()`, so it reaches the dispatcher as model input exactly as before.
 * - **Passthrough names are read from the native row.** If the native `im-session-commands` row is configured with
 *   extra `passthrough` names, those are gated as privileged too; default is `compact`. Reading its config is
 *   read-only and optional (missing service → default).
 * - **No reply text is ever derived from untrusted input** except the short `/effort` argument, which is validated
 *   against the model's advertised ids (and echoed only briefly in an error hint). All replies are plain text; the
 *   chat adapter formats them like native command replies.
 *
 * @module @dsh-channel/dsh-channel-claw/commands
 */

/** Outcome attribution of replies produced by this layer. */
export const CLAW_COMMAND_BY = 'claw-commands'

/** Row id of this plugin in the profile patch; used to locate its loader entry for `/effort` persistence. */
export const CLAW_ROW_ID = 'dsh-channel-claw'

/** Row id of the native session-commands plugin; read only to mirror its configured passthrough names. */
export const NATIVE_COMMANDS_ROW_ID = 'im-session-commands'

/** Read-only commands that are always allowed (native parity: `/status` and `/help` are never restricted). */
export const READ_ONLY_COMMANDS = new Set(['help', 'status', 'whoami'])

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

/** Read one volatile config reference or a plain value (tests pass plain values). */
function readValue(field, fallback) {
  const value = field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field
  return value === undefined ? fallback : value
}

/** Read a string config field with a fallback. */
function readString(field, fallback) {
  const value = readValue(field, fallback)
  return typeof value === 'string' ? value : fallback
}

/** Read the `commandAccess` mode, accepting only `'all'`/`'admins'`. */
function readAccess(field) {
  return readString(field, 'all') === 'admins' ? 'admins' : 'all'
}

/** Read a trimmed, non-empty string list. */
function readStringArray(field) {
  const value = readValue(field, [])
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string').map(entry => entry.trim()).filter(Boolean) : []
}

/** Read a plain string map. */
function readStringMap(field) {
  const value = readValue(field, {})
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry.trim()
  }
  return result
}

/** Error text of an unknown thrown value. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the command handler of one Claw tools plugin instance.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context (carries `im`, `agents`, optional `llm`,
 *   `configEditor`, `imConnector`).
 * @param {{commandAccess?: unknown, commandAdmins?: unknown, commandRules?: unknown, botEffort?: unknown}} config row
 *   configuration (volatile references or plain values).
 * @returns {{handle: (event: any, next: () => Promise<any>) => Promise<any>}} the `im/message` handler.
 */
export function createClawCommands(ctx, config = {}) {
  /** Configured default mode for privileged commands. */
  const accessMode = () => readAccess(config.commandAccess)

  /** Configured admin sender entries. */
  const adminEntries = () => readStringArray(config.commandAdmins)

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
   * Identify the bot and platform behind a message.
   *
   * `event.source.id` is the admission-rule id (`im-connector:bot-<hex>` for connector bots) and also the suffix of
   * the dispatcher session key; `event.source.bot`/`event.bot` carry the Satori id (`weixin:<appId>`). The optional
   * connector lookup supplies the recorded label, owner and dispatch when the connector service is mounted.
   */
  const botInfo = (event) => {
    const source = event?.source ?? {}
    const sourceId = typeof source.id === 'string' ? source.id : ''
    const botId = sourceId.startsWith('im-connector:') ? sourceId.slice('im-connector:'.length) : undefined
    let record
    try {
      const connector = ctx.get('imConnector')
      if (botId !== undefined && connector && typeof connector.get === 'function') record = connector.get(botId)
    } catch {
      record = undefined
    }
    const platform = typeof event?.bot?.platform === 'string'
      ? event.bot.platform
      : typeof source.bot === 'string' ? source.bot.split(':')[0] : ''
    return {
      sourceId,
      botId,
      platform,
      label: typeof record?.label === 'string' ? record.label : undefined,
      owner: typeof record?.owner === 'string' ? record.owner : undefined,
      dispatch: record?.access?.dispatch,
    }
  }

  /**
   * Whether the message sender counts as an admin: matches `commandAdmins`, or is the bot's recorded owner.
   *
   * Matching forms are documented in the module header. The owner check is what makes switching to `admins`
   * safe for the person who created the bot; a manually entered bot without a recorded owner still needs an entry.
   */
  const isAdmin = (event, bot) => {
    const sender = event?.message?.sender?.id
    if (typeof sender !== 'string' || sender === '') return false
    const platform = bot.platform
    const chatBot = event?.message?.chat?.bot
    const ids = new Set([sender])
    if (platform) ids.add(`${platform}:${sender}`)
    if (typeof chatBot === 'string' && chatBot) ids.add(`${chatBot}|${sender}`)
    if (bot.botId) ids.add(`${bot.botId}|${sender}`)
    if (adminEntries().some(entry => ids.has(entry))) return true
    if (bot.owner !== undefined && (bot.owner === sender || (platform && bot.owner === `${platform}:${sender}`))) return true
    return false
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
      '/whoami — 查看发送者 ID、聊天 ID、机器人信息与你的命令权限',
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
    )
    return lines.join('\n')
  }

  /** Build the `/whoami` reply: identities needed to fill the admin list and access rules, plus current status. */
  const whoamiText = (event, bot) => {
    const message = event.message
    const chatType = message.chat?.ref?.type === 'group' ? '群聊' : '私聊'
    const access = accessMode()
    const admin = isAdmin(event, bot)
    const lines = [
      `发送者：${message.sender.id}`,
      `聊天：${message.chat.key}（${chatType}）${message.thread?.id ? `，线程 ${message.thread.id}` : ''}`,
      `机器人：${bot.platform || '未知平台'}${bot.label ? ` · ${bot.label}` : ''}${bot.botId ? `（${bot.botId}）` : ''}`,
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
   * Ordering: our commands → permission gate for privileged native commands → `next()` (native plugin or the rest
   * of the waterfall). The whole body is wrapped so an internal failure logs and falls through instead of breaking
   * message intake.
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
        await reply(event, whoamiText(event, bot))
        return handled()
      }
      if (name === 'effort') return await handleEffort(event, rawInput, bot)

      // Native read-only commands are always allowed (native parity); privileged ones are gated here and then run by
      // the native plugin exactly as before.
      if (name === 'status') return next()
      const passthrough = passthroughNames()
      const privileged = name === 'stop' || name === 'clear' || name === 'new' || passthrough.includes(name)
      if (!privileged) return next()
      const verdict = permit(event, name, bot)
      if (!verdict.ok) {
        await reply(event, DENIED_REPLY)
        return handled()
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
