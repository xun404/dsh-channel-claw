/**
 * Claw tools bot-session maintenance: list each bot's dispatcher session and clear (reset) it in one click.
 *
 * ## What "clearing a bot session" means
 *
 * A bot's conversation state lives in its **hosted dispatcher session** — the record keyed
 * `im:dispatcher:<source id>` (`im:dispatcher:im-connector:bot-…` for connector bots) that every addressed message
 * is delivered to. Clearing means calling the native `ctx.im.sessions.reset(key, reason, { expectedGeneration })`,
 * which is exactly what the chat command `/new` does: it cancels and disposes the live agent, advances the record's
 * generation, and the next message starts a fresh context. The previous session log stays in the session store (it is
 * not deleted), credentials/bot configuration/access rules are untouched, and a cleared bot remains online.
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
 * plugins' conversations). An unknown `sourceId` is refused with 404. The global clear visits every listed bot and
 * resets only those with an existing session; missing sessions are reported as `no-session`, not errors. Each call
 * reads the record first and passes `expectedGeneration` so a concurrent message/new-generation reset is not
 * clobbered twice; errors are captured per bot so one failure does not abort the rest.
 *
 * @module @dsh-channel/dsh-channel-claw/sessions
 */

/** Exact same-origin HTTP path of the bot-session API (below `/api`, authenticated by Connection). */
export const SESSIONS_PATH = '/api/claw-tools/sessions'

/** Reset reason stamped on the dispatcher reset (shows up in logs/events as the actor). */
export const CLEAR_REASON = 'claw-tools:clear-sessions'

/** Prefix of a hosted dispatcher session key; the rest is the IM source id. */
const DISPATCHER_KEY_PREFIX = 'im:dispatcher:'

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

/**
 * Build the session maintenance API of one Claw tools instance.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context carrying `im` and `agents`; `imConnector` is
 *   resolved optionally and used for bot labels and the safe source list.
 * @returns {{list: () => any[], clear: (options?: {sourceId?: string}) => Promise<any>, knownSources: () => string[]}}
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
    if (service !== undefined && typeof service.list === 'function') {
      try {
        for (const bot of service.list()) {
          if (bot !== null && typeof bot === 'object' && typeof bot.id === 'string') add(`${CONNECTOR_SOURCE_PREFIX}${bot.id}`)
        }
      } catch {
        // Fall through to the record-derived list.
      }
    }
    if (sources.length === 0) {
      try {
        for (const record of ctx.im.sessions.list()) {
          if (record !== null && typeof record === 'object' && typeof record.key === 'string'
            && record.key.startsWith(`${DISPATCHER_KEY_PREFIX}${CONNECTOR_SOURCE_PREFIX}`)) {
            add(record.key.slice(DISPATCHER_KEY_PREFIX.length))
          }
        }
      } catch {
        // No IM host sessions; return what we have.
      }
    }
    return sources
  }

  /**
   * Describe every bot and its current dispatcher session.
   *
   * A bot without a dispatcher record returns `session: null` (nothing to clear yet); a live agent adds `live: true`
   * and its run status (`running`/`idle`), a cold session is `cold`. Bindings are included so the page can show how
   * many chats share the session without exposing message content.
   */
  const list = () => knownSources().map((sourceId) => {
    const bot = botRecordOf(sourceId)
    const key = `${DISPATCHER_KEY_PREFIX}${sourceId}`
    let record
    try {
      record = ctx.im.sessions.get(key)
    } catch {
      record = undefined
    }
    let agent
    try {
      agent = record === undefined ? undefined : ctx.agents.get(record.sessionId)
    } catch {
      agent = undefined
    }
    const bindings = Array.isArray(record?.bindings)
      ? record.bindings.map(binding => ({
          chat: binding.chat,
          writable: binding.writable === true,
          ...(binding.home === true ? { home: true } : {}),
        }))
      : []
    return {
      sourceId,
      botId: botIdOf(sourceId) ?? null,
      label: typeof bot?.label === 'string' ? bot.label : null,
      platform: typeof bot?.platform === 'string' ? bot.platform : null,
      enabled: typeof bot?.enabled === 'boolean' ? bot.enabled : null,
      session: record === undefined
        ? null
        : {
            key: record.key,
            sessionId: record.sessionId,
            generation: record.generation,
            owner: record.owner,
            createdAt: record.createdAt,
            lastActiveAt: record.lastActiveAt,
            bindings,
            live: agent !== undefined,
            status: agent === undefined ? 'cold' : agent.status === 'running' ? 'running' : 'idle',
          },
    }
  })

  /**
   * Clear one bot's dispatcher session, or every listed bot's session when `sourceId` is omitted.
   *
   * Mirrors native `/new`: reset with `expectedGeneration` (so a concurrent generation advance is not reset twice);
   * the previous session id is reported and the replacement record (new session id/generation) is read back. A bot
   * without a session reports `no-session`; a reset whose generation moved underneath reports `changed`; a thrown
   * reset is captured per bot so the loop continues. Returns `{ ok: true, count, results }`, or
   * `{ ok: false, error: 'unknown-source' }` for a source outside the safe list.
   */
  const clear = async ({ sourceId } = {}) => {
    const sources = knownSources()
    let targets
    if (typeof sourceId === 'string' && sourceId !== '') {
      if (!sources.includes(sourceId)) return { ok: false, error: 'unknown-source' }
      targets = [sourceId]
    } else {
      targets = sources
    }
    const results = []
    for (const id of targets) {
      const key = `${DISPATCHER_KEY_PREFIX}${id}`
      let record
      try {
        record = ctx.im.sessions.get(key)
      } catch {
        record = undefined
      }
      if (record === undefined) {
        results.push({ sourceId: id, key, cleared: false, reason: 'no-session' })
        continue
      }
      try {
        const replaced = await ctx.im.sessions.reset(key, CLEAR_REASON, { expectedGeneration: record.generation })
        const next = ctx.im.sessions.get(key)
        if (replaced === undefined) {
          results.push({ sourceId: id, key, cleared: false, reason: 'changed', sessionId: next?.sessionId ?? null })
        } else {
          results.push({
            sourceId: id,
            key,
            cleared: true,
            previousSessionId: replaced,
            sessionId: next?.sessionId ?? null,
            generation: next?.generation ?? null,
          })
        }
      } catch (error) {
        results.push({ sourceId: id, key, cleared: false, reason: 'error', error: errorText(error) })
      }
    }
    return { ok: true, count: results.filter(entry => entry.cleared).length, results }
  }

  return { list, clear, knownSources }
}

/**
 * Build the HTTP handler of {@link SESSIONS_PATH}.
 *
 * GET returns `{ ok: true, bots: [...] }`; POST accepts `{}` (clear every listed bot) or `{ sourceId }` (clear one
 * bot), answering `{ ok, count, results }`. Malformed JSON is 400, an unknown source 404, a wrong method 405. The
 * connection layer has already authenticated the request and admitted only the owner peer; the handler itself
 * touches no credential, secret or message content.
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
      const raw = body.sourceId
      if (raw !== undefined && typeof raw !== 'string') return jsonResponse({ ok: false, error: 'invalid-source' }, 400)
      const result = await api.clear(raw === undefined || raw.trim() === '' ? {} : { sourceId: raw.trim() })
      if (result.ok === false) return jsonResponse(result, result.error === 'unknown-source' ? 404 : 400)
      return jsonResponse(result)
    },
    list: api.list,
    clear: api.clear,
  }
}
