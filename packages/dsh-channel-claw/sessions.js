/**
 * Claw tools bot-session maintenance: list a bot's dispatcher sessions and clear them in one click (per session, per
 * bot or all bots).
 *
 * ## What "clearing a bot session" means
 *
 * A bot's conversation state lives in its **hosted dispatcher sessions**: the native record keyed
 * `im:dispatcher:<source id>` (`im:dispatcher:im-connector:bot-…`) plus, when role presets route messages, the
 * independent admin/user sessions `im:dispatcher:<source id>:admin` and `:user`. Clearing means calling the native
 * `ctx.im.sessions.reset(key, reason, { expectedGeneration })`, which is exactly what the chat command `/new` does:
 * it cancels and disposes the live agent, advances the record's generation, and the next message starts a fresh
 * context. The previous session log stays in the session store (it is not deleted), credentials/bot
 * configuration/access rules are untouched, and a cleared bot remains online.
 *
 * ## Why a Connection fetch route instead of a Remote
 *
 * The Claw tools row is plain ESM with no generated Typert Remote; the settings page already has an authenticated
 * same-origin connection to the Host. Registering an exact route through `ctx.connection.fetch` puts the action
 * inside the web connection's trust and authentication fence (same-origin + owner peer), so the page can call
 * `GET/POST /api/claw-tools/sessions` with its normal browser credentials without a new Remote namespace or a
 * generated client. The route is optional: profiles without the `connection` service simply have no HTTP surface,
 * and the page reports that it cannot load the list.
 *
 * ## Safety boundary
 *
 * Only dispatcher sessions of **current connector bots** are listed and clearable: the source set comes from
 * `ctx.imConnector.list()`, so a crafted POST cannot reset arbitrary hosted sessions (tasks, one-shots, other
 * plugins' conversations). An unknown `sourceId` is refused with 404 and an unknown role with 400. `sourceId` alone
 * clears every listed session of that bot, `{ sourceId, role }` clears exactly one role (`native` / `admin` / `user`),
 * and `{}` clears all listed sessions of all bots. Missing sessions are reported as `no-session`, not errors. Each
 * call reads the record first and passes `expectedGeneration` so a concurrent message/new-generation reset is not
 * clobbered twice; errors are captured per session so one failure does not abort the rest.
 *
 * @module @dsh-channel/dsh-channel-claw/sessions
 */

import { roleSessionInfo, ROLE_ADMIN, ROLE_NATIVE, ROLE_USER, SESSION_ROLES, sessionKeyFor } from './roles.js'

/** Exact same-origin HTTP path of the bot-session API (below `/api`, authenticated by Connection). */
export const SESSIONS_PATH = '/api/claw-tools/sessions'

/** Reset reason stamped on the dispatcher reset (shows up in logs/events as the actor). */
export const CLEAR_REASON = 'claw-tools:clear-sessions'

/** Prefix of a connector bot's admission-rule/source id. */
const CONNECTOR_SOURCE_PREFIX = 'im-connector:'

/** JSON response helper; no-store keeps session state out of caches. */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Human-readable text of one thrown value. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a value is one of the dispatcher roles this API accepts. */
function isRole(value) {
  return value === ROLE_NATIVE || value === ROLE_ADMIN || value === ROLE_USER
}

/**
 * Build the session maintenance API of one Claw tools instance.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context carrying `im` and `agents`; `imConnector` is
 *   resolved optionally and used for bot labels and the safe source list.
 * @returns {{list: () => any[], clear: (options?: {sourceId?: string, role?: string}) => Promise<any>, knownSources: () => string[]}}
 */
export function createClawSessions(ctx) {
  /** Connector service when mounted (optional: a composition without the Bots page has no bot labels). */
  const connector = () => {
    try {
      return ctx.get('imConnector')
    } catch {
      return undefined
    }
  }

  /** Bot id from a connector source id (`im-connector:bot-…`). */
  const botIdOf = sourceId => (sourceId.startsWith(CONNECTOR_SOURCE_PREFIX) ? sourceId.slice(CONNECTOR_SOURCE_PREFIX.length) : undefined)

  /** Connector bot record of one source id, when available. */
  const botRecordOf = (sourceId) => {
    const id = botIdOf(sourceId)
    const service = connector()
    if (id === undefined || service === undefined || typeof service.get !== 'function') return undefined
    try {
      return service.get(id)
    } catch {
      return undefined
    }
  }

  /**
   * Source ids this layer may list and clear.
   *
   * Primary source is `imConnector.list()`: only bots that currently exist can be cleared, so a stale or forged
   * dispatcher key can never be targeted. When the connector service is absent (minimal composition), fall back to
   * dispatcher records whose key names a connector bot source — the only case where the source cannot be checked
   * against live bot records.
   */
  const knownSources = () => {
    const sources = []
    const seen = new Set()
    const add = (sourceId) => {
      if (typeof sourceId === 'string' && sourceId !== '' && !seen.has(sourceId)) {
        seen.add(sourceId)
        sources.push(sourceId)
      }
    }
    const service = connector()
    let connectorRead = false
    if (service !== undefined && typeof service.list === 'function') {
      try {
        for (const bot of service.list()) {
          if (bot !== null && typeof bot === 'object' && typeof bot.id === 'string') add(`${CONNECTOR_SOURCE_PREFIX}${bot.id}`)
        }
        // A mounted connector with zero bots means every bot was deleted: stale dispatcher records must not become
        // listed/clearable through the fallback. Only an absent or unreadable connector falls back to record-derived
        // sources (minimal compositions without the Bots page).
        connectorRead = true
      } catch {
        connectorRead = false
      }
    }
    if (!connectorRead) {
      try {
        for (const record of ctx.im.sessions.list()) {
          if (record === null || typeof record !== 'object' || typeof record.key !== 'string') continue
          if (!record.key.startsWith(`im:dispatcher:${CONNECTOR_SOURCE_PREFIX}`)) continue
          const info = roleSessionInfo(record)
          if (info !== undefined) add(info.sourceId)
        }
      } catch {
        // No IM host sessions; return what we have.
      }
    }
    return sources
  }

  /** Describe one role session record, or undefined when that role has no record yet. */
  const describeSession = (sourceId, role) => {
    const key = sessionKeyFor(sourceId, role)
    let record
    try {
      record = ctx.im.sessions.get(key)
    } catch {
      record = undefined
    }
    if (record === undefined) return undefined
    let agent
    try {
      agent = ctx.agents.get(record.sessionId)
    } catch {
      agent = undefined
    }
    const bindings = Array.isArray(record.bindings)
      ? record.bindings.map(binding => ({
          chat: binding.chat,
          writable: binding.writable === true,
          ...(binding.home === true ? { home: true } : {}),
        }))
      : []
    return {
      role,
      key,
      sessionId: record.sessionId,
      generation: record.generation,
      owner: record.owner,
      createdAt: record.createdAt,
      lastActiveAt: record.lastActiveAt,
      bindings,
      live: agent !== undefined,
      status: agent === undefined ? 'cold' : agent.status === 'running' ? 'running' : 'idle',
    }
  }

  /**
   * Describe every current bot and its existing dispatcher sessions (native, admin, user).
   *
   * A bot without any dispatcher record returns `sessions: []` (nothing to clear yet); a live agent adds
   * `live: true` and its run status (`running`/`idle`), a cold session is `cold`. Bindings are included so the page
   * can show how many chats share a session without exposing message content.
   */
  const list = () => knownSources().map((sourceId) => {
    const bot = botRecordOf(sourceId)
    const sessions = []
    for (const role of SESSION_ROLES) {
      const session = describeSession(sourceId, role)
      if (session !== undefined) sessions.push(session)
    }
    return {
      sourceId,
      botId: botIdOf(sourceId) ?? null,
      label: typeof bot?.label === 'string' ? bot.label : null,
      platform: typeof bot?.platform === 'string' ? bot.platform : null,
      enabled: typeof bot?.enabled === 'boolean' ? bot.enabled : null,
      sessions,
    }
  })

  /**
   * Clear one role session, all sessions of one bot, or every listed session (when `sourceId` is omitted).
   *
   * Mirrors native `/new`: reset with `expectedGeneration` (so a concurrent generation advance is not reset twice);
   * the previous session id is reported and the replacement record (new session id/generation) is read back. A
   * role without a session reports `no-session`; a reset whose generation moved underneath reports `changed`; a
   * thrown reset is captured per session so the loop continues. Returns `{ ok: true, count, results }`, or
   * `{ ok: false, error: 'unknown-source' | 'invalid-role' }` for a target outside the safe list.
   */
  const clear = async ({ sourceId, role } = {}) => {
    const sources = knownSources()
    const targets = []
    if (typeof sourceId === 'string' && sourceId !== '') {
      if (!sources.includes(sourceId)) return { ok: false, error: 'unknown-source' }
      if (role !== undefined) {
        if (!isRole(role)) return { ok: false, error: 'invalid-role' }
        targets.push({ sourceId, role })
      } else {
        for (const candidate of SESSION_ROLES) targets.push({ sourceId, role: candidate })
      }
    } else {
      for (const id of sources) {
        for (const candidate of SESSION_ROLES) targets.push({ sourceId: id, role: candidate })
      }
    }
    const results = []
    for (const target of targets) {
      const key = sessionKeyFor(target.sourceId, target.role)
      let record
      try {
        record = ctx.im.sessions.get(key)
      } catch {
        record = undefined
      }
      if (record === undefined) {
        results.push({ sourceId: target.sourceId, role: target.role, key, cleared: false, reason: 'no-session' })
        continue
      }
      try {
        const replaced = await ctx.im.sessions.reset(key, CLEAR_REASON, { expectedGeneration: record.generation })
        const next = ctx.im.sessions.get(key)
        if (replaced === undefined) {
          results.push({
            sourceId: target.sourceId, role: target.role, key, cleared: false, reason: 'changed',
            sessionId: next?.sessionId ?? null,
          })
        } else {
          results.push({
            sourceId: target.sourceId,
            role: target.role,
            key,
            cleared: true,
            previousSessionId: replaced,
            sessionId: next?.sessionId ?? null,
            generation: next?.generation ?? null,
          })
        }
      } catch (error) {
        results.push({ sourceId: target.sourceId, role: target.role, key, cleared: false, reason: 'error', error: errorText(error) })
      }
    }
    return { ok: true, count: results.filter(entry => entry.cleared).length, results }
  }

  return { list, clear, knownSources }
}

/**
 * Build the HTTP handler of {@link SESSIONS_PATH}.
 *
 * GET returns `{ ok: true, bots: [...] }` where each bot has a `sessions` array; POST accepts:
 * - `{}` — clear every listed session of every listed bot;
 * - `{ sourceId }` — clear every listed session of one bot;
 * - `{ sourceId, role }` — clear one role session of one bot (`native` / `admin` / `user`).
 *
 * Malformed JSON is 400, an unknown source 404, an invalid role 400, a wrong method 405. The connection layer has
 * already authenticated the request and admitted only the owner peer; the handler itself touches no credential,
 * secret or message content.
 */
export function createClawSessionRoutes(ctx) {
  const api = createClawSessions(ctx)
  return {
    fetch: async (request) => {
      if (request.method === 'GET') return jsonResponse({ ok: true, bots: api.list() })
      if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'method-not-allowed' }, 405)
      let body = {}
      try {
        const text = await request.text()
        body = text.trim() === '' ? {} : JSON.parse(text)
      } catch {
        return jsonResponse({ ok: false, error: 'invalid-json' }, 400)
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse({ ok: false, error: 'invalid-body' }, 400)
      }
      // An explicit but empty/whitespace `sourceId` is a client bug, not a request to clear every bot: only a body
      // without the property means "all sessions". This prevents a blank UI field from triggering a destructive bulk
      // clear.
      const hasSource = Object.prototype.hasOwnProperty.call(body, 'sourceId')
      const rawSource = body.sourceId
      if (hasSource && (typeof rawSource !== 'string' || rawSource.trim() === '')) {
        return jsonResponse({ ok: false, error: 'invalid-source' }, 400)
      }
      const hasRole = Object.prototype.hasOwnProperty.call(body, 'role')
      const rawRole = body.role
      if (hasRole && (typeof rawRole !== 'string' || rawRole.trim() === '' || !isRole(rawRole.trim()))) {
        return jsonResponse({ ok: false, error: 'invalid-role' }, 400)
      }
      const sourceId = hasSource ? rawSource.trim() : undefined
      const role = hasRole ? rawRole.trim() : undefined
      if (role !== undefined && sourceId === undefined) return jsonResponse({ ok: false, error: 'invalid-source' }, 400)
      const result = await api.clear({ ...(sourceId === undefined ? {} : { sourceId }), ...(role === undefined ? {} : { role }) })
      if (result.ok === false) {
        const status = result.error === 'unknown-source' ? 404 : 400
        return jsonResponse(result, status)
      }
      return jsonResponse(result)
    },
    list: api.list,
    clear: api.clear,
  }
}
