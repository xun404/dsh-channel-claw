/**
 * Bot-session maintenance: the listing/clear API over hosted dispatcher sessions and the authenticated Connection
 * fetch route the Claw tools page calls.
 *
 * Test design: the real `createClawSessions`/`createClawSessionRoutes` code runs against a fake IM host (in-memory
 * session map with the same `get`/`list`/`reset` contract, including `expectedGeneration` and generation advance) and a
 * fake connector bot list. That keeps the focus on the semantics this layer owns: only current connector bots are
 * reachable, missing sessions are reported rather than errors, reset is called with the native reason/generation
 * guard, per-bot failures do not abort a global clear, and the HTTP surface validates method/body/source. The actual
 * `ctx.im.sessions.reset` implementation is native and covered by its own package; a live check against a temporary
 * bot exercises the same route end-to-end.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createClawSessionRoutes, createClawSessions, CLEAR_REASON, SESSIONS_PATH } from '../packages/dsh-channel-claw/sessions.js'

const SOURCE_A = 'im-connector:bot-a'
const SOURCE_B = 'im-connector:bot-b'

/** One fake hosted dispatcher record. */
function recordOf(sourceId, { generation = 0, sessionId = `im-old-${sourceId.split(':').pop()}`, bindings } = {}) {
  return {
    key: `im:dispatcher:${sourceId}`,
    owner: 'dispatcher',
    composition: { agentPreset: 'chat', cwd: '/tmp', provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    bindings: bindings ?? [{ chat: `weixin:app|user-${sourceId.split(':').pop()}`, writable: true, home: true }],
    output: 'none',
    sessionId,
    generation,
    createdAt: 1000,
    lastActiveAt: 2000,
  }
}

/**
 * Fake host: `sessions` holds records; `reset` mirrors the native contract (expectedGeneration guard, generation+1,
 * new session id, returns the replaced id or undefined); `agents` maps live session ids to `{ status }`.
 */
function setup({ bots, sessions = {}, agents = {}, connector = true, resetImpl } = {}) {
  const resetCalls = []
  const records = new Map(Object.entries(sessions))
  const im = {
    sessions: {
      get: key => records.get(typeof key === 'string' ? key : key),
      list: () => [...records.values()],
      reset: async (key, reason, options = {}) => {
        resetCalls.push({ key, reason, options: { ...options } })
        if (resetImpl !== undefined) return resetImpl(key, reason, options)
        const current = records.get(key)
        if (current === undefined) return undefined
        if (options.expectedGeneration !== undefined && current.generation !== options.expectedGeneration) return undefined
        const next = { ...current, generation: current.generation + 1, sessionId: `im-new-${current.generation + 1}` }
        records.set(key, next)
        return current.sessionId
      },
    },
  }
  const agentMap = new Map(Object.entries(agents))
  const ctx = {
    im,
    agents: { get: id => agentMap.get(id) },
    get(name) {
      if (name !== 'imConnector') return undefined
      if (!connector) return undefined
      return { list: () => bots, get: id => bots.find(bot => bot.id === id) }
    },
  }
  return { ctx, records, resetCalls, agentMap }
}

const BOTS = [
  { id: 'bot-a', label: '机器人 A', platform: 'weixin', enabled: true },
  { id: 'bot-b', label: '机器人 B', platform: 'lark', enabled: true },
  { id: 'bot-c', label: '无会话机器人', platform: 'weixin', enabled: false },
]

test('lists each current connector bot with its dispatcher session, bindings and live status', () => {
  const { ctx } = setup({
    bots: BOTS,
    sessions: {
      [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A, { bindings: [{ chat: 'weixin:app|u1', writable: true, home: true }, { chat: 'weixin:app|u2', writable: false }] }),
      [`im:dispatcher:${SOURCE_B}`]: recordOf(SOURCE_B, { generation: 2 }),
    },
    agents: { 'im-old-bot-a': { status: 'running' } },
  })
  const api = createClawSessions(ctx)
  const bots = api.list()
  assert.deepEqual(bots.map(bot => bot.sourceId), [SOURCE_A, SOURCE_B, 'im-connector:bot-c'])
  const a = bots[0]
  assert.equal(a.label, '机器人 A')
  assert.equal(a.platform, 'weixin')
  assert.equal(a.botId, 'bot-a')
  assert.equal(a.session.sessionId, 'im-old-bot-a')
  assert.equal(a.session.live, true)
  assert.equal(a.session.status, 'running')
  assert.equal(a.session.bindings.length, 2)
  assert.deepEqual(a.session.bindings[0], { chat: 'weixin:app|u1', writable: true, home: true })
  assert.deepEqual(a.session.bindings[1], { chat: 'weixin:app|u2', writable: false })
  const b = bots[1]
  assert.equal(b.session.status, 'cold')
  assert.equal(b.session.live, false)
  assert.equal(b.session.generation, 2)
  assert.equal(bots[2].session, null)
  assert.equal(bots[2].enabled, false)
})

test('a session is only listed for current bots; without a connector the dispatcher records are the fallback', () => {
  const { ctx } = setup({
    bots: BOTS,
    sessions: {
      [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A),
      'im:dispatcher:im-connector:bot-gone': recordOf('im-connector:bot-gone'),
      'im:task:other': { key: 'im:task:other', owner: 'tasks', bindings: [] },
    },
  })
  const api = createClawSessions(ctx)
  // With the connector mounted, only bots that still exist are listed: a stale bot-gone session is not reachable.
  assert.deepEqual(api.list().map(bot => bot.sourceId), [SOURCE_A, SOURCE_B, 'im-connector:bot-c'])

  // Without the connector, the fallback derives sources from dispatcher records only.
  const fallback = createClawSessions(setup({
    connector: false,
    sessions: {
      [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A),
      'im:dispatcher:im-connector:bot-x': recordOf('im-connector:bot-x'),
      'im:task:other': { key: 'im:task:other', owner: 'tasks', bindings: [] },
    },
  }).ctx)
  assert.deepEqual(fallback.list().map(bot => bot.sourceId), [SOURCE_A, 'im-connector:bot-x'])
  assert.equal(fallback.list()[0].label, null)
})

test('clearing one bot resets only that dispatcher with the native reason and generation guard', async () => {
  const { ctx, records, resetCalls } = setup({
    bots: BOTS,
    sessions: {
      [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A),
      [`im:dispatcher:${SOURCE_B}`]: recordOf(SOURCE_B),
    },
  })
  const api = createClawSessions(ctx)
  const result = await api.clear({ sourceId: SOURCE_A })
  assert.equal(result.ok, true)
  assert.equal(result.count, 1)
  assert.deepEqual(result.results[0], {
    sourceId: SOURCE_A, key: `im:dispatcher:${SOURCE_A}`, cleared: true,
    previousSessionId: 'im-old-bot-a', sessionId: 'im-new-1', generation: 1,
  })
  assert.deepEqual(resetCalls, [{ key: `im:dispatcher:${SOURCE_A}`, reason: CLEAR_REASON, options: { expectedGeneration: 0 } }])
  // The other bot's session is untouched.
  assert.equal(records.get(`im:dispatcher:${SOURCE_A}`).generation, 1)
  assert.equal(records.get(`im:dispatcher:${SOURCE_B}`).generation, 0)

  // Clearing again advances from the observed generation.
  const second = await api.clear({ sourceId: SOURCE_A })
  assert.equal(second.results[0].generation, 2)
  assert.deepEqual(resetCalls[1].options, { expectedGeneration: 1 })
})

test('clear all visits every listed bot and reports bots without a session', async () => {
  const { ctx, resetCalls } = setup({
    bots: BOTS,
    sessions: {
      [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A),
      [`im:dispatcher:${SOURCE_B}`]: recordOf(SOURCE_B),
    },
  })
  const api = createClawSessions(ctx)
  const result = await api.clear({})
  assert.equal(result.ok, true)
  assert.equal(result.count, 2)
  assert.deepEqual(result.results.map(entry => entry.sourceId), [SOURCE_A, SOURCE_B, 'im-connector:bot-c'])
  assert.deepEqual(result.results[2], { sourceId: 'im-connector:bot-c', key: 'im:dispatcher:im-connector:bot-c', cleared: false, reason: 'no-session' })
  assert.equal(resetCalls.length, 2)
  assert.deepEqual(resetCalls.map(call => call.key), [`im:dispatcher:${SOURCE_A}`, `im:dispatcher:${SOURCE_B}`])
})

test('an unknown source is refused, a concurrent change is reported, and one failure does not abort the rest', async () => {
  const { ctx, resetCalls } = setup({
    bots: BOTS,
    sessions: {
      [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A),
      [`im:dispatcher:${SOURCE_B}`]: recordOf(SOURCE_B),
    },
  })
  const api = createClawSessions(ctx)
  const unknown = await api.clear({ sourceId: 'im-connector:bot-forged' })
  assert.deepEqual(unknown, { ok: false, error: 'unknown-source' })
  assert.equal(resetCalls.length, 0)

  // Simulate bot A's session moving under the reset (another reset won) and bot B's reset throwing.
  const racing = setup({
    bots: BOTS,
    sessions: {
      [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A),
      [`im:dispatcher:${SOURCE_B}`]: recordOf(SOURCE_B),
    },
    resetImpl: async (key) => {
      if (key.endsWith('bot-a')) return undefined
      throw new Error('reset exploded')
    },
  })
  const raced = createClawSessions(racing.ctx)
  const result = await raced.clear({})
  assert.equal(result.ok, true)
  assert.equal(result.count, 0)
  const bySource = Object.fromEntries(result.results.map(entry => [entry.sourceId, entry]))
  assert.equal(bySource[SOURCE_A].cleared, false)
  assert.equal(bySource[SOURCE_A].reason, 'changed')
  assert.equal(bySource[SOURCE_B].cleared, false)
  assert.equal(bySource[SOURCE_B].reason, 'error')
  assert.match(bySource[SOURCE_B].error, /reset exploded/)
  assert.equal(bySource['im-connector:bot-c'].reason, 'no-session')
})

test('the HTTP route serves GET lists and validated POST clears', async () => {
  const { ctx } = setup({
    bots: BOTS,
    sessions: { [`im:dispatcher:${SOURCE_A}`]: recordOf(SOURCE_A) },
  })
  const routes = createClawSessionRoutes(ctx)

  const list = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'GET' }))
  assert.equal(list.status, 200)
  assert.equal(list.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(list.headers.get('cache-control'), 'no-store')
  const listed = await list.json()
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.bots.map(bot => bot.sourceId), [SOURCE_A, SOURCE_B, 'im-connector:bot-c'])

  // POST {} clears every listed bot with a session.
  const clearAll = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }))
  assert.equal(clearAll.status, 200)
  const allBody = await clearAll.json()
  assert.equal(allBody.ok, true)
  assert.equal(allBody.count, 1)
  assert.equal(allBody.results[0].sourceId, SOURCE_A)

  // POST {} again: the record now has generation 1 and resets again; count stays 1.
  const again = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '' }))
  assert.equal((await again.json()).count, 1)

  // Malformed/invalid bodies and sources.
  assert.equal((await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{bad' }))).status, 400)
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '[]' }))).json(), { ok: false, error: 'invalid-body' })
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"sourceId":5}' }))).json(), { ok: false, error: 'invalid-source' })
  const unknown = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"sourceId":"im-connector:bot-forged"}' }))
  assert.equal(unknown.status, 404)
  assert.deepEqual(await unknown.json(), { ok: false, error: 'unknown-source' })
  assert.equal((await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'PUT' }))).status, 405)
})

test('the plugin registers the session route on Connection when that service is mounted', async () => {
  const { apply } = await import('../packages/dsh-channel-claw/index.js')
  const registered = []
  const im = {
    sessions: { of: () => undefined, get: () => undefined, list: () => [] },
    sources: { get: () => undefined },
  }
  const ctx = {
    im,
    agents: { list: () => [], get: () => undefined },
    commands: { execute: async () => undefined },
    logger: { info() {}, warn() {} },
    on: () => () => {},
    effect: (body) => body(),
    get: () => undefined,
    inject(deps, callback) {
      if (deps.includes('connection')) {
        callback({
          im,
          agents: ctx.agents,
          logger: ctx.logger,
          get: ctx.get,
          effect: (body) => body(),
          connection: {
            fetch: {
              register: (route) => { registered.push(route); return async () => {} },
            },
          },
        })
      } else if (deps.includes('settings')) {
        callback({ effect: (body) => body(), settings: { configure: () => () => {} } })
      }
    },
  }
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000 })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].path, SESSIONS_PATH)
  assert.deepEqual(registered[0].methods, ['GET', 'POST'])
  assert.equal(registered[0].requestBody, 'buffered')
  const response = await registered[0].fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'GET' }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, bots: [] })
  dispose()
})
