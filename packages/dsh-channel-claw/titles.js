/**
 * Readable sidebar titles for IM dispatcher conversations, including the latest sender uid.
 *
 * DSH auto-titles only `user/message` events with `source.kind === 'user'`; IM relay deliveries use
 * `{kind:'im', form:'relay'}`, so dispatcher sessions (native and role) would stay `未命名`. Claw derives a title from
 * the bot record, the role in the session key and the latest sender uid, and appends it as a log-only `session/title`
 * event with `source: {kind:'user'}` and empty `messageSeqs` — the only shape DSH's persisted format accepts for
 * sessions without human `user` messages (fallback/provider titles must cite human message seqs, which IM sessions do
 * not have). To refresh the uid of a shared role session, Claw recognises its own generated title shape (bot/role/uid
 * format for the same record) and replaces it; any other manual or provider title is never touched.
 *
 * Format: native `<bot> · <uid>`; role sessions `管理员 · <uid> · <bot>` / `普通用户 · <uid> · <bot>` (role+uid lead
 * so the narrow sidebar keeps the uid visible; hover shows the full title). A bot label that does not name its
 * platform gets a `飞书`/`微信`/`QQ · ` prefix. Titles fit DSH's 80-byte default by truncating the bot base first,
 * never the role or uid; no uid yet gives `管理员 · <bot>`.
 *
 * Uid: live `im/message` sender ids are recorded per chat by `observeMessage`, and `observeSessionMessage` refreshes a
 * title on `session/event` user/message; cold/orphan logs fall back to `<im-message from>` (only when uid-like; CJK
 * names are ignored). Orphaned logs whose `im_sessions` record was reset are matched to a bot by `<im-chat source>`
 * and titled as that bot's native conversation. Live agents are titled on `agent/created` and mount; cold sessions
 * through the optional `sessionController` (only untitled ones are resolved). Failures are logged, never thrown.
 *
 * @module @dsh-channel/dsh-channel-claw/titles
 */

import { ROLE_ADMIN, ROLE_USER, roleSessionInfo } from './roles.js'

/** Prefix of a connector bot's admission-rule/source id. */
const CONNECTOR_SOURCE_PREFIX = 'im-connector:'

/** Human platform labels used when a bot label alone would not identify the platform. */
const PLATFORM_LABELS = { lark: '飞书', feishu: '飞书', weixin: '微信', qq: 'QQ' }

/** DSH's default `session-title.maxTitleBytes`; Claw fits its generated titles to this budget. */
export const MAX_TITLE_BYTES = 80

/** Substrings that mean a bot label already names its platform (avoid `微信 · 羊副市长-Wechat`). */
const PLATFORM_ALIASES = {
  lark: ['lark', 'feishu', '飞书'],
  feishu: ['feishu', 'lark', '飞书'],
  weixin: ['weixin', 'wechat', '微信'],
  qq: ['qq'],
}

/** Recent sender uid per chat, bounded (a large profile has many chats). */
const SENDER_MAP_LIMIT = 256

/** A uid-like string: no whitespace, conservative identifier alphabet, long enough to exclude short names. */
const LOOKS_LIKE_UID = /^[A-Za-z0-9_@.\-:|]+$/

/** Human text of one thrown value. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Truncate a string to a UTF-8 byte budget without splitting a code point. */
function truncateUtf8(input, maxBytes) {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let used = 0
  let output = ''
  for (const character of input) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output
}

/** Unescape the XML attribute entities the IM formatter writes (`escapeAttribute`). */
function unescapeAttribute(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** One `<im-chat …/>` + `<im-message …>` envelope pair parsed from a relayed user message. */
function parseEnvelopeText(text) {
  if (typeof text !== 'string' || text === '') return undefined
  const chatTag = text.match(/<im-chat\b[^>]*>/)?.[0]
  const messageTag = text.match(/<im-message\b[^>]*>/)?.[0]
  if (chatTag === undefined && messageTag === undefined) return undefined
  const attribute = (tag, name) => {
    if (tag === undefined) return undefined
    const matched = tag.match(new RegExp(`\\b${name}="([^"]*)"`))
    return matched === null ? undefined : unescapeAttribute(matched[1])
  }
  return {
    chatKey: attribute(chatTag, 'key'),
    sourceId: attribute(chatTag, 'source'),
    from: attribute(messageTag, 'from'),
  }
}

/** Extract the concatenated text blocks of a `user/message` session event. */
function eventTextOf(event) {
  if (event?.type !== 'user/message') return ''
  if (event.data?.source?.kind !== undefined && event.data.source.kind !== 'im') return ''
  const content = event.data?.content
  if (Array.isArray(content)) {
    return content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('')
  }
  return typeof content === 'string' ? content : ''
}

/** Whether an envelope `from` value can be treated as a uid (a display name with spaces/CJK is not). */
function looksLikeUid(value) {
  return typeof value === 'string' && value.length >= 5 && !/\s/.test(value) && LOOKS_LIKE_UID.test(value)
}

/**
 * Derive the sidebar title of one dispatcher session record from its bot metadata, role key and optional sender uid.
 *
 * @param {object} record hosted IM session record (uses `record.key`).
 * @param {object|undefined} bot connector bot record with `label` and `platform`.
 * @param {string} [uid] latest sender uid (appended as ` · <uid>`).
 * @returns {string|undefined} title text, or undefined when the record is not a connector dispatcher session or no
 *   bot metadata is available.
 */
function sessionTitleParts(record, bot) {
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
  const roleLabel = info.role === ROLE_ADMIN ? '管理员' : info.role === ROLE_USER ? '普通用户' : ''
  return { base, roleLabel }
}

export function titleForSession(record, bot, uid) {
  const parts = sessionTitleParts(record, bot)
  if (parts === undefined) return undefined
  const { base, roleLabel } = parts
  const uidText = typeof uid === 'string' ? uid.trim() : ''
  // The narrow sidebar truncates titles to ~190px, so the uid must not sit at the end of a long title. Role sessions
  // lead with the role and the uid (`管理员 · <uid> · <bot>`); native sessions lead with the bot (`<bot> · <uid>`).
  // The bot label is always the part truncated first when the default 80-byte title budget is tight, and the hover
  // card shows the complete title.
  if (roleLabel !== '') {
    const lead = uidText === '' ? roleLabel : `${roleLabel} · ${uidText}`
    const leadBytes = Buffer.byteLength(lead, 'utf8')
    // `' · '` is 4 bytes (two spaces + 2-byte middle dot).
    const baseBudget = MAX_TITLE_BYTES - leadBytes - 4
    if (baseBudget > 0) {
      const fittedBase = truncateUtf8(base, baseBudget).trimEnd()
      if (fittedBase !== '') return `${lead} · ${fittedBase}`
    }
    if (leadBytes <= MAX_TITLE_BYTES) return lead
    // Pathologically long uid: keep the role and a fitted uid, dropping the base so the title stays inside budget.
    const rolePart = `${roleLabel} · `
    const uidBudget = MAX_TITLE_BYTES - Buffer.byteLength(rolePart, 'utf8')
    return `${rolePart}${truncateUtf8(uidText, Math.max(0, uidBudget))}`.trimEnd()
  }
  if (uidText !== '') {
    const suffix = ` · ${uidText}`
    const baseBudget = MAX_TITLE_BYTES - Buffer.byteLength(suffix, 'utf8')
    if (baseBudget > 0) {
      const fittedBase = truncateUtf8(base, baseBudget).trimEnd()
      if (fittedBase !== '') return `${fittedBase}${suffix}`
    }
    return truncateUtf8(uidText, MAX_TITLE_BYTES)
  }
  const fittedBase = truncateUtf8(base, MAX_TITLE_BYTES).trimEnd()
  return fittedBase === '' ? undefined : fittedBase
}

/**
 * Whether a token is shaped like a platform sender id, for recognising Claw's own `<base> · <uid>` titles.
 *
 * Stricter than `looksLikeUid` (which accepts any id-like envelope value): a manual title such as
 * `羊副市长-Wechat · Alice` must not be mistaken for a generated title and overwritten. Covers the known platforms
 * (Lark open/union ids, Weixin iLink ids, wxid, numeric QQ/Telegram ids) plus long opaque ids with a digit or `_`/`@`.
 */
function looksLikeUidToken(token) {
  if (typeof token !== 'string' || token.length < 5) return false
  if (/^(ou_|on_)[A-Za-z0-9]+$/.test(token)) return true
  if (/@im\.(wechat|bot)$/.test(token)) return true
  if (/^wxid_[A-Za-z0-9_-]+$/.test(token)) return true
  if (/^\d{5,}$/.test(token)) return true
  return token.length >= 16 && /[0-9_@]/.test(token) && /^[A-Za-z0-9_@.\-:|]+$/.test(token)
}

/**
 * Whether an existing `user` title is one Claw generated for this record.
 *
 * The title format is the marker (a title event cannot carry custom metadata through DSH's persisted format): native
 * `<base>` / `<base> · <uid>`, role `<role> · <base>` / `<role> · <uid> · <base>`, allowing the bot base to be a
 * truncated prefix because the 80-byte budget may cut it. The uid token must look like a platform sender id, so a
 * manual title such as `<base> · Alice` is not matched. Any other title — a manual rename, a provider/fallback title
 * — is never replaced. Titles written before uid support (`<base> · <role>`) are deliberately not matched; operators
 * can rename those once.
 */
function isGeneratedTitle(existing, record, bot) {
  if (existing === null || typeof existing !== 'object') return false
  if (existing.source?.kind !== 'user') return false
  const title = existing.title
  if (typeof title !== 'string' || title === '') return false
  const parts = sessionTitleParts(record, bot)
  if (parts === undefined) return false
  const { base, roleLabel } = parts
  if (roleLabel === '') {
    if (title === base) return true
    const match = title.match(/^(.*) · (\S+)$/)
    return match !== null && looksLikeUidToken(match[2]) && base.startsWith(match[1])
  }
  if (!title.startsWith(`${roleLabel} · `)) return false
  const rest = title.slice(roleLabel.length + 3)
  if (base.startsWith(rest)) return true
  const split = rest.indexOf(' · ')
  if (split <= 0) return false
  const uid = rest.slice(0, split)
  const basePart = rest.slice(split + 3)
  return looksLikeUidToken(uid) && basePart !== '' && base.startsWith(basePart)
}

/**
 * Build the session-title maintenance API of one Claw tools instance.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context carrying `im` and `agents`; `imConnector`,
 *   `sessions`, `sessionTitle`, `sessionController` and `logger` are optional (guarded lookups).
 * @returns {object} title maintenance API used by `index.js`: `observeMessage`, `observeSessionMessage`,
 *   `titleSession`, `titleAgent`, `titleLiveAgents`, `backfill`.
 */
export function createClawTitles(ctx) {
  /** Session ids whose title write is in flight (agent/created and backfill can race on the same session). */
  const inFlight = new Set()
  /** Warnings already logged, so a persistent misconfiguration does not spam every agent creation. */
  const warned = new Set()
  /** Latest sender uid per chat key from live `im/message` events (bounded LRU-ish insertion map). */
  const senderByChat = new Map()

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

  /** Read one half-open event range from a live Session, using the public async API with a sync fallback. */
  const readRange = async (session, from, to) => {
    try {
      if (typeof session?.readEvents === 'function') return await session.readEvents(from, to)
    } catch {
      // Fall through to the legacy snapshot API.
    }
    try {
      if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents(from, to)
    } catch {
      // Unreadable log: caller treats the envelope as unknown.
    }
    return []
  }

  /**
   * Read the first and latest IM envelopes from a session log (bounded to 64 events at each edge).
   *
   * `first` provides source/chat identity; `latestFrom` is the last recorded sender name/id (uid fallback for cold
   * sessions and orphans). Returns undefined for sessions without an `<im-chat>` / `<im-message>` envelope.
   */
  const readEnvelope = async (session) => {
    const firstEvents = await readRange(session, 0, 64)
    let first
    let latestFrom
    for (const event of firstEvents) {
      const envelope = parseEnvelopeText(eventTextOf(event))
      if (envelope === undefined) continue
      if (first === undefined) first = envelope
      if (envelope.from !== undefined) latestFrom = envelope.from
    }
    const total = typeof session?.seq === 'number' ? session.seq : undefined
    if (total !== undefined && total > 64) {
      const tailEvents = await readRange(session, Math.max(0, total - 64), total)
      for (const event of tailEvents) {
        const envelope = parseEnvelopeText(eventTextOf(event))
        if (envelope !== undefined && envelope.from !== undefined) latestFrom = envelope.from
      }
    }
    if (first === undefined) return undefined
    return {
      sourceId: first.sourceId,
      chatKey: first.chatKey,
      firstFrom: first.from,
      latestFrom,
      uid: looksLikeUid(latestFrom) ? latestFrom : undefined,
    }
  }

  /** Record the sender of one live `im/message` event for its chat (used to title/refresh uid after delivery). */
  const observeMessage = (event) => {
    const message = event?.message
    if (!message || message.sender?.self === true) return
    const chatKey = message.chat?.key
    const uid = message.sender?.id
    if (typeof chatKey !== 'string' || chatKey === '' || typeof uid !== 'string' || uid === '') return
    senderByChat.delete(chatKey)
    senderByChat.set(chatKey, uid)
    while (senderByChat.size > SENDER_MAP_LIMIT) {
      const oldest = senderByChat.keys().next().value
      if (oldest === undefined) break
      senderByChat.delete(oldest)
    }
  }

  /**
   * Resolve the sender uid for one envelope/chat: live captured `sender.id` wins; otherwise the envelope `from` value
   * when it looks like a uid (adapters without display names put the id there; CJK/name-like values are ignored).
   */
  const senderFor = (chatKey, from) => {
    if (typeof chatKey === 'string' && senderByChat.has(chatKey)) return senderByChat.get(chatKey)
    return looksLikeUid(from) ? from : undefined
  }

  /**
   * Append/refresh one generated title as a `user` title (empty `messageSeqs` is the only persisted-format-valid shape
   * for sessions without human user messages). A session without `append` (minimal/fake hosts) falls back to the
   * public `sessionTitle.rename` path, which writes the same shape.
   */
  const appendTitle = (session, title) => {
    const service = titleService()
    try {
      if (typeof session?.append === 'function') {
        session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
        return true
      }
      if (service !== undefined && typeof service.rename === 'function') {
        service.rename(session, title)
        return true
      }
    } catch (error) {
      warnOnce(`write:${String(session?.id)}:${errorText(error)}`, `dsh-channel-claw: could not title session ${String(session?.id)}: ${errorText(error)}`)
      return false
    }
    return false
  }

  /**
   * Fill or refresh one session's title.
   *
   * An existing title is only replaced when it is a `user` title whose text matches Claw's generated format for this
   * record (see `isGeneratedTitle`), and only when a uid is known so a refresh can add/replace the uid but never strip
   * one. Manual titles, provider/fallback titles and titles from older Claw formats are preserved. With no existing
   * title the first write happens immediately as a `user` title with empty `messageSeqs`.
   *
   * @param {object} session live Session object.
   * @param {object} record hosted IM session record naming bot/role.
   * @param {string} [uid] latest sender uid, when known.
   * @returns {'renamed'|'titled'|'no-session'|'not-dispatcher'|'no-service'|'no-bot'|'busy'|'error'} outcome label.
   */
  const titleSession = (session, record, uid) => {
    if (session === undefined || session === null || typeof session !== 'object') return 'no-session'
    const info = roleSessionInfo(record)
    if (info === undefined || !info.sourceId.startsWith(CONNECTOR_SOURCE_PREFIX)) return 'not-dispatcher'
    const service = titleService()
    if ((service === undefined || typeof service.get !== 'function') && typeof session.append !== 'function') return 'no-service'
    const bot = botOf(info.sourceId)
    const desired = titleForSession(record, bot, uid)
    if (desired === undefined) return 'no-bot'
    let existing
    try {
      existing = service !== undefined && typeof service.get === 'function' ? service.get(session) : undefined
    } catch {
      existing = undefined
    }
    const uidText = typeof uid === 'string' ? uid.trim() : ''
    if (existing !== undefined) {
      if (existing.title === desired) return 'titled'
      // Refresh only Claw's own generated title; a manual rename, a provider title or an older Claw title stays fixed.
      if (!isGeneratedTitle(existing, record, bot)) return 'titled'
      // Without a uid we cannot tell whether the generated title carries an older uid; keep it rather than stripping.
      if (uidText === '') return 'titled'
    }
    const key = typeof session.id === 'string' ? session.id : undefined
    if (key !== undefined && inFlight.has(key)) return 'busy'
    if (key !== undefined) inFlight.add(key)
    try {
      return appendTitle(session, desired) ? 'renamed' : 'error'
    } finally {
      if (key !== undefined) inFlight.delete(key)
    }
  }

  /**
   * Fill/refresh one live agent's title. The envelope identifies the chat and a fallback uid; a live sender captured by
   * `observeMessage` overrides it, so a cold open after a message uses the actual sender id.
   */
  const titleAgent = async (agent) => {
    const session = agent?.session
    if (session === undefined) return 'no-session'
    let record
    try {
      record = ctx.im?.sessions?.of?.(session.id)
    } catch {
      record = undefined
    }
    if (record === undefined) return 'not-hosted'
    const envelope = await readEnvelope(session)
    const uid = envelope === undefined ? undefined : senderFor(envelope.chatKey, envelope.latestFrom ?? envelope.firstFrom)
    return titleSession(session, record, uid)
  }

  /** Fill/refresh titles of every currently live managed dispatcher agent. */
  const titleLiveAgents = async () => {
    const stats = { renamed: 0, titled: 0, skipped: 0, errors: 0 }
    let agents = []
    try {
      agents = Array.isArray(ctx.agents?.list?.()) ? ctx.agents.list() : []
    } catch {
      agents = []
    }
    for (const agent of agents) {
      const outcome = await titleAgent(agent)
      if (outcome === 'renamed') stats.renamed += 1
      else if (outcome === 'titled') stats.titled += 1
      else if (outcome === 'error') stats.errors += 1
      else stats.skipped += 1
    }
    return stats
  }

  /**
   * Refresh a title when a managed session receives an IM `user/message` event (`session/event` hook).
   *
   * The event text carries the chat key and sender envelope; the live sender map supplies the actual `sender.id` so
   * shared admin/user role sessions follow the latest speaker's uid.
   */
  const observeSessionMessage = (session, event) => {
    if (event?.type !== 'user/message') return undefined
    const text = eventTextOf(event)
    if (text === '') return undefined
    const envelope = parseEnvelopeText(text)
    if (envelope === undefined) return undefined
    let record
    try {
      record = ctx.im?.sessions?.of?.(session?.id)
    } catch {
      record = undefined
    }
    if (record === undefined) return 'not-hosted'
    return titleSession(session, record, senderFor(envelope.chatKey, envelope.from))
  }

  /**
   * Backfill titles for dispatcher sessions that were created before this feature (or by another path).
   *
   * `sessionController.list` (when available) tells which sessions already carry a title without opening them; only
   * untitled cold sessions are resolved through `resolveAgent` (no turn, no model request) to append the title. When
   * the controller is unavailable or its list fails, only live sessions are titled and cold ones stay lazy until
   * their next message opens them. Untitled non-blank `im-*` logs that no longer map to current `im_sessions` records
   * are resolved and titled from their `<im-chat source>` envelope as the native conversation of that bot.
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
      // Use the log/sender uid for the title; the entry's record names the role/bot.
      const envelope = await readEnvelope(session)
      const uid = envelope === undefined ? undefined : senderFor(envelope.chatKey, envelope.latestFrom ?? envelope.firstFrom)
      const outcome = titleSession(session, entry.record, uid)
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
        const envelope = await readEnvelope(session)
        if (envelope === undefined) {
          stats.skipped += 1
          continue
        }
        const bot = botOf(envelope.sourceId)
        if (bot === undefined) {
          stats.skipped += 1
          continue
        }
        // An orphaned IM session without a current `im_sessions` record is treated as the native conversation: role
        // sessions are mapped while their record exists and were titled while live, so a still-untitled orphan is
        // the native dispatcher (or a legacy pre-role session). The header's source id names the bot deterministically.
        const synthetic = { key: `im:dispatcher:${envelope.sourceId}`, sessionId }
        const uid = senderFor(envelope.chatKey, envelope.latestFrom ?? envelope.firstFrom)
        const outcome = titleSession(session, synthetic, uid)
        if (outcome === 'renamed') stats.renamed += 1
        else if (outcome === 'titled') stats.titled += 1
        else if (outcome === 'error') stats.errors += 1
        else stats.skipped += 1
      }
    }
    return stats
  }

  return { observeMessage, observeSessionMessage, titleSession, titleAgent, titleLiveAgents, backfill }
}
