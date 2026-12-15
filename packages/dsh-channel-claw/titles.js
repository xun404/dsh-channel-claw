/**
 * Readable sidebar titles for IM dispatcher conversations.
 *
 * Why this exists: DSH's `session-title` service only auto-titles `user/message` events whose source is
 * `{ kind: 'user' }` (Web/Desktop prompts). IM host deliveries are recorded with `{ kind: 'im', form: 'relay' }`, so
 * every Feishu/Weixin dispatcher session — and every Claw role session — keeps `title: null` and renders as
 * "未命名" in the sidebar. Claw tools already knows the bot record and the role encoded in the session key, so it can
 * derive a stable operator-readable title and append it through the public `sessionTitle.rename()` API when a managed
 * session has no title yet.
 *
 * Rules:
 * - Only connector `im:dispatcher:<source>` records (native, `:admin`, `:user`) are considered. Web sessions,
 *   subagents, tasks and one-shots are never touched.
 * - Title shape: `<bot label>`, `<bot label> · 管理员`, `<bot label> · 普通用户` (the same role words the Claw page
 *   uses). If the bot label does not already name its platform, the platform label (`飞书` / `微信` / `QQ`) is
 *   prefixed: `微信 · 客服机器人 · 管理员`.
 * - An existing title is NEVER overwritten, whether it came from a user rename, automatic title generation or
 *   another plugin. Only `undefined` titles are filled. `rename()` records the `user` source, which pins the title
 *   against automatic providers; operators can still rename it manually later.
 * - Live agents are titled on `agent/created` and at plugin mount. Cold dispatcher sessions are backfilled once
 *   through the optional `sessionController`: only when its list shows no title does Claw resolve the agent just to
 *   append the title, so already-titled conversations are never reopened. Without `sessionController` (non-web
 *   compositions) a cold session receives its title when it is next opened.
 * - Older IM session logs whose `im_sessions` record was superseded/reset are still visible in the sidebar as
 *   "未命名". Backfill also inspects untitled non-blank `im-*` sessions: it reads the first `<im-chat ...>` envelope
 *   from the log, maps its `source` to the current bot record, and titles it as the native conversation of that bot.
 *   Role sessions are mapped by their current `im_sessions` record; an orphaned IM session without a live record is
 *   treated as native, and a log whose source bot no longer exists is left untouched.
 * - Every failure is caught and logged: title maintenance must never break routing, agent creation or commands.
 *
 * @module @dsh-channel/dsh-channel-claw/titles
 */

import { ROLE_ADMIN, ROLE_USER, roleSessionInfo } from './roles.js'

/** Prefix of a connector bot's admission-rule/source id. */
export const CONNECTOR_SOURCE_PREFIX = 'im-connector:'

/** Human platform labels used when a bot label alone would not identify the platform. */
export const PLATFORM_LABELS = { lark: '飞书', feishu: '飞书', weixin: '微信', qq: 'QQ' }

/** Substrings that mean a bot label already names its platform (avoid `微信 · 羊副市长-Wechat`). */
const PLATFORM_ALIASES = {
  lark: ['lark', 'feishu', '飞书'],
  feishu: ['feishu', 'lark', '飞书'],
  weixin: ['weixin', 'wechat', '微信'],
  qq: ['qq'],
}

/** Human text of one thrown value. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Derive the sidebar title of one dispatcher session record from its bot metadata and role key.
 *
 * @param {object} record hosted IM session record (uses `record.key` / `record.sessionId`).
 * @param {object|undefined} bot connector bot record with `label` and `platform`.
 * @returns {string|undefined} title text, or undefined when the record is not a connector dispatcher session or no
 *   bot metadata is available.
 */
export function titleForSession(record, bot) {
  const info = roleSessionInfo(record)
  if (info === undefined || !info.sourceId.startsWith(CONNECTOR_SOURCE_PREFIX)) return undefined
  if (bot === null || typeof bot !== 'object') return undefined
  const botId = info.sourceId.slice(CONNECTOR_SOURCE_PREFIX.length)
  const rawLabel = typeof bot.label === 'string' ? bot.label.trim() : ''
  const label = rawLabel !== '' ? rawLabel : botId
  const platform = typeof bot.platform === 'string' ? bot.platform.toLowerCase() : ''
  const platformLabel = PLATFORM_LABELS[platform] ?? (typeof bot.platform === 'string' ? bot.platform.trim() : '')
  const namedPlatform = (PLATFORM_ALIASES[platform] ?? []).some(alias => label.toLowerCase().includes(alias.toLowerCase()))
  const base = platformLabel !== '' && !namedPlatform ? `${platformLabel} · ${label}` : label
  const roleSuffix = info.role === ROLE_ADMIN ? ' · 管理员' : info.role === ROLE_USER ? ' · 普通用户' : ''
  return `${base}${roleSuffix}`
}

/**
 * Build the session-title maintenance API of one Claw tools instance.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context carrying `im` and `agents`; `imConnector`,
 *   `sessions`, `sessionTitle`, `sessionController` and `logger` are optional (guarded lookups).
 * @returns {{titleFor: (record: object) => string|undefined, titleSession: (session: object, record: object) => string,
 *   titleAgent: (agent: object) => string, titleLiveAgents: () => object, backfill: (controller?: object) => Promise<object>}}
 */
export function createClawTitles(ctx) {
  /** Session ids whose title write is in flight (agent/created and backfill can race on the same session). */
  const inFlight = new Set()
  /** Warnings already logged, so a persistent misconfiguration does not spam every agent creation. */
  const warned = new Set()

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    ctx.logger?.warn?.(message)
  }

  /** Connector service when mounted (optional: non-Bots compositions have no bot labels). */
  const connector = () => {
    try {
      return ctx.get('imConnector')
    } catch {
      return undefined
    }
  }

  /** Bot record of one source id, using `get` first and the list as fallback (both are read-only). */
  const botOf = (sourceId) => {
    if (typeof sourceId !== 'string' || !sourceId.startsWith(CONNECTOR_SOURCE_PREFIX)) return undefined
    const botId = sourceId.slice(CONNECTOR_SOURCE_PREFIX.length)
    if (botId === '') return undefined
    const service = connector()
    if (service === undefined || service === null) return undefined
    try {
      if (typeof service.get === 'function') {
        const bot = service.get(botId)
        if (bot !== null && typeof bot === 'object') return bot
      }
    } catch {
      // Fall through to list().
    }
    try {
      if (typeof service.list === 'function') {
        const bots = service.list()
        if (Array.isArray(bots)) {
          const found = bots.find(bot => bot !== null && typeof bot === 'object' && bot.id === botId)
          if (found !== undefined) return found
        }
      }
    } catch {
      // No bot metadata readable: leave the session untouched rather than inventing a name.
    }
    return undefined
  }

  /** Current title service, or undefined when session titles are not mounted. */
  const titleService = () => {
    try {
      return ctx.get('sessionTitle')
    } catch {
      return undefined
    }
  }

  /** Live `Session` object for a session id, from the agent registry or session store. */
  const liveSessionOf = (sessionId) => {
    try {
      const agent = ctx.agents?.get?.(sessionId)
      if (agent?.session !== undefined) return agent.session
    } catch {
      // Fall through to the session store.
    }
    try {
      const sessions = ctx.get('sessions')
      if (sessions !== undefined && sessions !== null && typeof sessions.get === 'function') {
        return sessions.get(sessionId)
      }
    } catch {
      // Not readable; caller may resolve through sessionController.
    }
    return undefined
  }

  /**
   * Fill one session's title when it has none. Synchronous: `sessionTitle.rename` appends one log-only event.
   *
   * @param {object} session live Session object (or any object carrying `id` when the title service accepts it).
   * @param {object} record hosted IM session record naming the bot/role.
   * @returns {'renamed'|'titled'|'no-session'|'not-dispatcher'|'no-service'|'no-bot'|'busy'|'error'} outcome label.
   */
  const titleSession = (session, record) => {
    if (session === undefined || session === null || typeof session !== 'object') return 'no-session'
    const info = roleSessionInfo(record)
    if (info === undefined || !info.sourceId.startsWith(CONNECTOR_SOURCE_PREFIX)) return 'not-dispatcher'
    const service = titleService()
    if (service === undefined || typeof service.rename !== 'function') return 'no-service'
    let existing
    try {
      existing = typeof service.get === 'function' ? service.get(session) : undefined
    } catch {
      existing = undefined
    }
    if (existing !== undefined) return 'titled'
    const title = titleForSession(record, botOf(info.sourceId))
    if (title === undefined) return 'no-bot'
    const key = typeof session.id === 'string' ? session.id : undefined
    if (key !== undefined && inFlight.has(key)) return 'busy'
    if (key !== undefined) inFlight.add(key)
    try {
      service.rename(session, title)
      return 'renamed'
    } catch (error) {
      warnOnce(`rename:${key ?? ''}:${errorText(error)}`, `dsh-channel-claw: could not title session ${String(key)}: ${errorText(error)}`)
      return 'error'
    } finally {
      if (key !== undefined) inFlight.delete(key)
    }
  }

  /** Derive the title for one hosted record using the current connector metadata (undefined when unavailable). */
  const titleFor = (record) => {
    const info = roleSessionInfo(record)
    if (info === undefined || !info.sourceId.startsWith(CONNECTOR_SOURCE_PREFIX)) return undefined
    return titleForSession(record, botOf(info.sourceId))
  }

  /** Fill one live agent's title when its session is a hosted dispatcher without an existing title. */
  const titleAgent = (agent) => {
    const session = agent?.session
    if (session === undefined) return 'no-session'
    let record
    try {
      record = ctx.im?.sessions?.of?.(session.id)
    } catch {
      record = undefined
    }
    if (record === undefined) return 'not-hosted'
    return titleSession(session, record)
  }

  /** Fill titles of every currently live agent that is a managed dispatcher session. */
  const titleLiveAgents = () => {
    const stats = { renamed: 0, titled: 0, skipped: 0, errors: 0 }
    let agents = []
    try {
      agents = Array.isArray(ctx.agents?.list?.()) ? ctx.agents.list() : []
    } catch {
      agents = []
    }
    for (const agent of agents) {
      const outcome = titleAgent(agent)
      if (outcome === 'renamed') stats.renamed += 1
      else if (outcome === 'titled') stats.titled += 1
      else if (outcome === 'error') stats.errors += 1
      else stats.skipped += 1
    }
    return stats
  }

  /**
   * Read the first `<im-chat key="…" source="…" type="…" />` envelope from an IM session log.
   *
   * The envelope is the text the IM host puts in front of every relayed user message; older session logs whose
   * `im_sessions` record was reset no longer map to a bot by session key, so this is the only durable way to know
   * which bot they belonged to. Only the first matching user message is read (the log prefix is bounded).
   *
   * @param {object} session live Session object (must expose `readEvents` or the deprecated `snapshotEvents`).
   * @returns {Promise<{sourceId: string, chatKey: string}|undefined>}
   */
  const readImHeader = async (session) => {
    let events = []
    try {
      if (typeof session?.readEvents === 'function') events = await session.readEvents(0, 64)
      else if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents(0, 64)
    } catch {
      events = []
    }
    if (!Array.isArray(events)) return undefined
    for (const event of events) {
      if (event?.type !== 'user/message') continue
      const content = event?.data?.content
      let text = ''
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type === 'text' && typeof part.text === 'string') text += part.text
        }
      } else if (typeof content === 'string') {
        text = content
      }
      const tag = text.match(/<im-chat\b[^>]*>/)
      if (tag === null) continue
      const sourceId = tag[0].match(/\bsource="([^"]+)"/)?.[1]
      const chatKey = tag[0].match(/\bkey="([^"]+)"/)?.[1] ?? ''
      if (typeof sourceId === 'string' && sourceId.startsWith(CONNECTOR_SOURCE_PREFIX)) {
        return { sourceId: sourceId.replace(/&amp;/g, '&'), chatKey: chatKey.replace(/&amp;/g, '&') }
      }
    }
    return undefined
  }

  /**
   * Backfill titles for dispatcher sessions that were created before this feature (or by another path).
   *
   * `sessionController.list` (when available) tells which sessions already carry a title without opening them; only
   * untitled cold sessions are resolved through `resolveAgent` (no turn, no model request) to append the title. When
   * the controller is unavailable or its list fails, only live sessions are titled and cold ones stay lazy until
   * their next message opens them.
   *
   * @param {object} [controller] optional session controller (sessionController service).
   * @returns {Promise<{renamed: number, titled: number, skipped: number, resolved: number, errors: number}>}
   */
  const backfill = async (controller) => {
    const stats = { renamed: 0, titled: 0, skipped: 0, resolved: 0, errors: 0 }
    let records = []
    try {
      records = Array.isArray(ctx.im?.sessions?.list?.()) ? ctx.im.sessions.list() : []
    } catch {
      records = []
    }
    // Only dispatcher sessions of bots that still exist are candidates; deleted bots' stale records are left alone.
    const entries = []
    for (const record of records) {
      const info = roleSessionInfo(record)
      if (info === undefined || !info.sourceId.startsWith(CONNECTOR_SOURCE_PREFIX)) continue
      const bot = botOf(info.sourceId)
      if (bot === undefined) continue
      entries.push({ record, sessionId: record.sessionId, bot })
    }
    if (entries.length === 0) return stats

    const titleById = new Map()
    let listItems = []
    let listOk = false
    if (controller !== undefined && controller !== null && typeof controller.list === 'function') {
      try {
        const result = await controller.list({}, new AbortController().signal)
        if (result !== null && typeof result === 'object' && Array.isArray(result.items)) {
          listOk = true
          listItems = result.items
          for (const item of listItems) {
            const title = item?.projections?.values?.title
            if (typeof title === 'string' && title !== '') titleById.set(item.sessionId, title)
          }
        }
      } catch (error) {
        warnOnce('backfill:list', `dsh-channel-claw: session title backfill could not read session titles: ${errorText(error)}`)
      }
    }
    const resolveAgent = listOk && controller !== null && typeof controller === 'object'
      && typeof controller.resolveAgent === 'function'
      ? controller.resolveAgent.bind(controller)
      : undefined

    for (const entry of entries) {
      if (titleById.has(entry.sessionId)) {
        stats.titled += 1
        continue
      }
      let session = liveSessionOf(entry.sessionId)
      if (session === undefined && resolveAgent !== undefined) {
        try {
          const resolved = await resolveAgent(entry.sessionId)
          if (resolved !== null && typeof resolved === 'object' && !('error' in resolved) && resolved.agent?.session !== undefined) {
            session = resolved.agent.session
            stats.resolved += 1
          }
        } catch (error) {
          stats.errors += 1
          warnOnce(`backfill:resolve:${entry.sessionId}`, `dsh-channel-claw: could not open session ${entry.sessionId} for its title: ${errorText(error)}`)
          continue
        }
      }
      if (session === undefined) {
        stats.skipped += 1
        continue
      }
      const outcome = await titleSession(session, entry.record)
      if (outcome === 'renamed') stats.renamed += 1
      else if (outcome === 'titled') stats.titled += 1
      else if (outcome === 'error') stats.errors += 1
      else stats.skipped += 1
    }

    // Orphaned IM logs (older native sessions whose `im_sessions` record was reset/superseded). They no longer map to
    // a bot by key, so resolve only untitled non-blank `im-*` sessions from the controller list and read the first
    // `<im-chat>` envelope for their source. Current-bot sources are titled as that bot's native conversation; deleted
    // bots, blank logs and sessions without an IM envelope are left untouched.
    if (listOk && resolveAgent !== undefined) {
      const knownIds = new Set(entries.map(entry => entry.sessionId))
      for (const item of listItems) {
        const sessionId = item?.sessionId
        if (typeof sessionId !== 'string' || !sessionId.startsWith('im-')) continue
        if (knownIds.has(sessionId)) continue
        if (titleById.has(sessionId)) {
          stats.titled += 1
          continue
        }
        if (item?.blank === true) {
          stats.skipped += 1
          continue
        }
        let session
        try {
          const resolved = await resolveAgent(sessionId)
          if (resolved === null || typeof resolved !== 'object' || 'error' in resolved || resolved.agent?.session === undefined) {
            stats.skipped += 1
            continue
          }
          session = resolved.agent.session
          stats.resolved += 1
        } catch (error) {
          stats.errors += 1
          warnOnce(`backfill:resolve:${sessionId}`, `dsh-channel-claw: could not open session ${sessionId} for its title: ${errorText(error)}`)
          continue
        }
        const header = await readImHeader(session)
        if (header === undefined) {
          stats.skipped += 1
          continue
        }
        const bot = botOf(header.sourceId)
        if (bot === undefined) {
          stats.skipped += 1
          continue
        }
        // An orphaned IM session without a current `im_sessions` record is treated as the native conversation: role
        // sessions are mapped while their record exists and were titled while live, so a still-untitled orphan is
        // the native dispatcher (or a legacy pre-role session). The header's source id names the bot deterministically.
        const synthetic = { key: `im:dispatcher:${header.sourceId}`, sessionId }
        const outcome = await titleSession(session, synthetic)
        if (outcome === 'renamed') stats.renamed += 1
        else if (outcome === 'titled') stats.titled += 1
        else if (outcome === 'error') stats.errors += 1
        else stats.skipped += 1
      }
    }
    return stats
  }

  return { titleFor, titleSession, titleAgent, titleLiveAgents, backfill }
}
