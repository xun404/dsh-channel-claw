/**
 * Bot-session maintenance: listing/clearing the native and role dispatcher sessions and the authenticated Connection
 * fetch route the Claw tools page calls.
 *
 * Test design: the real `createClawSessions`/`createClawSessionRoutes` code runs against a fake IM host (in-memory
 * session map with the same `get`/`list`/`reset` contract, including `expectedGeneration` and generation advance) and
 * a fake connector bot list. That keeps the focus on the semantics this layer owns: only current connector bots are
 * reachable, native/admin/user role keys are listed and cleared independently or together, missing sessions are
 * reported rather than errors, reset uses the native reason and generation guard, per-session failures do not abort a
 * global clear, and the HTTP surface validates method/body/source/role. The actual `ctx.im.sessions.reset`
 * implementation is native and covered by its own package; a live check against a temporary bot exercises the same
 * route end-to-end.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createClawSessionRoutes, createClawSessions, CLEAR_REASON, SESSIONS_PATH } from '../packages/dsh-channel-claw/sessions.js'

const SOURCE_A = 'im-connector:bot-a'
const SOURCE_B = 'im-connector:bot-b'
const SOURCE_C = 'im-connector:bot-c'

/** Session keys of one bot: native keeps the host key; role sessions append `:admin`/`:user`. */
const nativeKey = sourceId => `im:dispatcher:${sourceId}`
const roleKey = (sourceId, role) => `im:dispatcher:${sourceId}:${role}`

/** One fake hosted dispatcher record. */
function recordOf(sourceId, {
  role = 'native',
  generation = 0,
  sessionId = `im-old-${sourceId.split(':').pop()}-${role}`,
  bindings,
  output = 'none',
  owner = role === 'native' ? 'dispatcher' : 'claw-role',
} = {}) {
  return {
    key: role === 'native' ? nativeKey(sourceId) : roleKey(sourceId, role),
    owner,
    composition: { agentPreset: 'chat', cwd: '/tmp', provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    bindings: bindings ?? [{ chat: `weixin:app|user-${sourceId.split(':').pop()}`, writable: true, home: true }],
    output,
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

test('lists each current connector bot with its native and role sessions, bindings and live status', () => {
  const { ctx } = setup({
    bots: BOTS,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A, { bindings: [{ chat: 'weixin:app|u1', writable: true, home: true }, { chat: 'weixin:app|u2', writable: false }] }),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin', output: 'weixin-answer' }),
      [roleKey(SOURCE_B, 'user')]: recordOf(SOURCE_B, { role: 'user', generation: 2 }),
    },
    agents: { 'im-old-bot-a-native': { status: 'running' }, 'im-old-bot-a-admin': { status: 'idle' } },
  })
  const api = createClawSessions(ctx)
  const bots = api.list()
  assert.deepEqual(bots.map(bot => bot.sourceId), [SOURCE_A, SOURCE_B, SOURCE_C])
  const a = bots[0]
  assert.equal(a.label, '机器人 A')
  assert.equal(a.platform, 'weixin')
  assert.equal(a.botId, 'bot-a')
  assert.deepEqual(a.sessions.map(session => session.role), ['native', 'admin'])
  const native = a.sessions[0]
  assert.equal(native.key, nativeKey(SOURCE_A))
  assert.equal(native.sessionId, 'im-old-bot-a-native')
  assert.equal(native.live, true)
  assert.equal(native.status, 'running')
  assert.equal(native.owner, 'dispatcher')
  assert.equal(native.bindings.length, 2)
  assert.deepEqual(native.bindings[0], { chat: 'weixin:app|u1', writable: true, home: true })
  assert.deepEqual(native.bindings[1], { chat: 'weixin:app|u2', writable: false })
  const admin = a.sessions[1]
  assert.equal(admin.key, roleKey(SOURCE_A, 'admin'))
  assert.equal(admin.owner, 'claw-role')
  assert.equal(admin.status, 'idle')
  const b = bots[1]
  assert.deepEqual(b.sessions.map(session => session.role), ['user'])
  assert.equal(b.sessions[0].status, 'cold')
  assert.equal(b.sessions[0].generation, 2)
  assert.deepEqual(bots[2].sessions, [])
  assert.equal(bots[2].enabled, false)
})

test('sessions are only listed for current bots; without a connector dispatcher records are the fallback', () => {
  const { ctx } = setup({
    bots: BOTS,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin' }),
      [nativeKey('im-connector:bot-gone')]: recordOf('im-connector:bot-gone'),
      [roleKey('im-connector:bot-gone', 'user')]: recordOf('im-connector:bot-gone', { role: 'user' }),
      'im:task:other': { key: 'im:task:other', owner: 'tasks', bindings: [] },
    },
  })
  const api = createClawSessions(ctx)
  // With the connector mounted, only bots that still exist are listed: stale bot-gone sessions are not reachable.
  assert.deepEqual(api.list().map(bot => bot.sourceId), [SOURCE_A, SOURCE_B, SOURCE_C])

  // Without the connector, the fallback derives source ids from dispatcher records (native and role keys alike).
  const fallback = createClawSessions(setup({
    connector: false,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin' }),
      [roleKey('im-connector:bot-x', 'user')]: recordOf('im-connector:bot-x', { role: 'user' }),
      'im:task:other': { key: 'im:task:other', owner: 'tasks', bindings: [] },
    },
  }).ctx)
  assert.deepEqual(fallback.list().map(bot => bot.sourceId), [SOURCE_A, 'im-connector:bot-x'])
  assert.equal(fallback.list()[0].label, null)
  assert.deepEqual(fallback.list()[1].sessions.map(session => session.role), ['user'])

  // A mounted connector with zero bots means the last bot was deleted: stale dispatcher records must NOT become
  // reachable through the fallback (only an absent/unreadable connector may derive sources from records).
  const mountedEmpty = createClawSessions(setup({
    bots: [],
    sessions: {
      [nativeKey('im-connector:bot-gone')]: recordOf('im-connector:bot-gone'),
      [roleKey('im-connector:bot-gone', 'admin')]: recordOf('im-connector:bot-gone', { role: 'admin' }),
    },
  }).ctx)
  assert.deepEqual(mountedEmpty.list(), [])
  assert.deepEqual(mountedEmpty.knownSources(), [])
})

test('clearing one role session resets only that session with the native reason and generation guard', async () => {
  const { ctx, records, resetCalls } = setup({
    bots: BOTS,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin' }),
      [roleKey(SOURCE_B, 'admin')]: recordOf(SOURCE_B, { role: 'admin' }),
    },
  })
  const api = createClawSessions(ctx)
  const result = await api.clear({ sourceId: SOURCE_A, role: 'admin' })
  assert.equal(result.ok, true)
  assert.equal(result.count, 1)
  assert.deepEqual(result.results[0], {
    sourceId: SOURCE_A, role: 'admin', key: roleKey(SOURCE_A, 'admin'), cleared: true,
    previousSessionId: 'im-old-bot-a-admin', sessionId: 'im-new-1', generation: 1,
  })
  assert.deepEqual(resetCalls, [{
    key: roleKey(SOURCE_A, 'admin'), reason: CLEAR_REASON, options: { expectedGeneration: 0 },
  }])
  // The native session and the other bot's admin session are untouched.
  assert.equal(records.get(nativeKey(SOURCE_A)).generation, 0)
  assert.equal(records.get(roleKey(SOURCE_A, 'admin')).generation, 1)
  assert.equal(records.get(roleKey(SOURCE_B, 'admin')).generation, 0)

  // Clearing the same role again advances from the observed generation.
  const second = await api.clear({ sourceId: SOURCE_A, role: 'admin' })
  assert.equal(second.results[0].generation, 2)
  assert.deepEqual(resetCalls[1].options, { expectedGeneration: 1 })
})

test('clearing a whole bot visits native/admin/user; clear all visits every bot and reports missing sessions', async () => {
  const { ctx, resetCalls } = setup({
    bots: BOTS,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin' }),
      [roleKey(SOURCE_A, 'user')]: recordOf(SOURCE_A, { role: 'user' }),
      [roleKey(SOURCE_B, 'user')]: recordOf(SOURCE_B, { role: 'user' }),
    },
  })
  const api = createClawSessions(ctx)

  const botA = await api.clear({ sourceId: SOURCE_A })
  assert.equal(botA.ok, true)
  assert.equal(botA.count, 3)
  assert.deepEqual(botA.results.map(entry => entry.role), ['native', 'admin', 'user'])
  assert.deepEqual(resetCalls.map(call => call.key), [nativeKey(SOURCE_A), roleKey(SOURCE_A, 'admin'), roleKey(SOURCE_A, 'user')])

  resetCalls.length = 0
  const all = await api.clear({})
  assert.equal(all.ok, true)
  // A cleared session keeps a new generation record, so bot A's three sessions and bot B's user session are reset
  // again; bots B/C without a record for a role report no-session instead of failing.
  assert.equal(all.count, 4)
  assert.deepEqual(all.results.map(entry => `${entry.sourceId}:${entry.role}`), [
    `${SOURCE_A}:native`, `${SOURCE_A}:admin`, `${SOURCE_A}:user`,
    `${SOURCE_B}:native`, `${SOURCE_B}:admin`, `${SOURCE_B}:user`,
    `${SOURCE_C}:native`, `${SOURCE_C}:admin`, `${SOURCE_C}:user`,
  ])
  assert.equal(all.results.find(entry => entry.sourceId === SOURCE_B && entry.role === 'user').cleared, true)
  assert.equal(all.results.find(entry => entry.sourceId === SOURCE_B && entry.role === 'admin').reason, 'no-session')
  assert.equal(all.results.find(entry => entry.sourceId === SOURCE_C && entry.role === 'native').reason, 'no-session')
  assert.deepEqual(resetCalls.map(call => call.key), [
    nativeKey(SOURCE_A), roleKey(SOURCE_A, 'admin'), roleKey(SOURCE_A, 'user'), roleKey(SOURCE_B, 'user'),
  ])
})

test('unknown source/role are refused, a concurrent change is reported, and one failure does not abort the rest', async () => {
  const { ctx, resetCalls } = setup({
    bots: BOTS,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin' }),
      [roleKey(SOURCE_A, 'user')]: recordOf(SOURCE_A, { role: 'user' }),
    },
  })
  const api = createClawSessions(ctx)
  assert.deepEqual(await api.clear({ sourceId: 'im-connector:bot-forged' }), { ok: false, error: 'unknown-source' })
  assert.deepEqual(await api.clear({ sourceId: SOURCE_A, role: 'owner' }), { ok: false, error: 'invalid-role' })
  assert.equal(resetCalls.length, 0)

  // Simulate bot A's admin session moving under the reset (another reset won) and bot B's user reset throwing.
  const racing = setup({
    bots: BOTS,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin' }),
      [roleKey(SOURCE_B, 'user')]: recordOf(SOURCE_B, { role: 'user' }),
    },
    resetImpl: async (key) => {
      if (key === roleKey(SOURCE_A, 'admin')) return undefined
      if (key === roleKey(SOURCE_B, 'user')) throw new Error('reset exploded')
      return 'im-old'
    },
  })
  const raced = createClawSessions(racing.ctx)
  const result = await raced.clear({})
  assert.equal(result.ok, true)
  assert.equal(result.count, 1)
  const byKey = Object.fromEntries(result.results.map(entry => [entry.key, entry]))
  assert.equal(byKey[roleKey(SOURCE_A, 'admin')].cleared, false)
  assert.equal(byKey[roleKey(SOURCE_A, 'admin')].reason, 'changed')
  assert.equal(byKey[roleKey(SOURCE_B, 'user')].cleared, false)
  assert.equal(byKey[roleKey(SOURCE_B, 'user')].reason, 'error')
  assert.match(byKey[roleKey(SOURCE_B, 'user')].error, /reset exploded/)
  assert.equal(byKey[nativeKey(SOURCE_A)].cleared, true)
})

test('the HTTP route serves GET session lists and validated POST clears', async () => {
  const { ctx } = setup({
    bots: BOTS,
    sessions: {
      [nativeKey(SOURCE_A)]: recordOf(SOURCE_A),
      [roleKey(SOURCE_A, 'admin')]: recordOf(SOURCE_A, { role: 'admin' }),
    },
  })
  const routes = createClawSessionRoutes(ctx)

  const list = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'GET' }))
  assert.equal(list.status, 200)
  assert.equal(list.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(list.headers.get('cache-control'), 'no-store')
  const listed = await list.json()
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.bots.map(bot => bot.sourceId), [SOURCE_A, SOURCE_B, SOURCE_C])
  assert.deepEqual(listed.bots[0].sessions.map(session => session.role), ['native', 'admin'])

  // POST {sourceId, role} clears exactly one role session.
  const one = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceId: SOURCE_A, role: 'native' }),
  }))
  assert.equal(one.status, 200)
  const oneBody = await one.json()
  assert.equal(oneBody.ok, true)
  assert.equal(oneBody.count, 1)
  assert.equal(oneBody.results[0].role, 'native')

  // POST {sourceId} clears every session of that bot; a reset session keeps a new generation record, so both the
  // native and admin records reset again while the missing user role reports no-session.
  const botClear = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: JSON.stringify({ sourceId: SOURCE_A }) }))
  assert.equal(botClear.status, 200)
  const botBody = await botClear.json()
  assert.equal(botBody.count, 2)
  assert.equal(botBody.results.find(entry => entry.role === 'admin').cleared, true)
  assert.equal(botBody.results.find(entry => entry.role === 'native').cleared, true)
  assert.equal(botBody.results.find(entry => entry.role === 'user').reason, 'no-session')

  // POST {} clears every listed bot/session that has a record; bots without any record are no-session.
  const all = await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '' }))
  const allBody = await all.json()
  assert.equal(allBody.count, 2)
  assert.equal(allBody.results.find(entry => entry.sourceId === SOURCE_B && entry.role === 'native').reason, 'no-session')

  // Malformed/invalid bodies, sources, roles and methods.
  assert.equal((await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{bad' }))).status, 400)
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '[]' }))).json(), { ok: false, error: 'invalid-body' })
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"sourceId":5}' }))).json(), { ok: false, error: 'invalid-source' })
  // An explicitly empty/whitespace sourceId must be rejected, never treated as a clear-all request.
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"sourceId":""}' }))).json(), { ok: false, error: 'invalid-source' })
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"sourceId":"   ","role":"native"}' }))).json(), { ok: false, error: 'invalid-source' })
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"sourceId":"im-connector:bot-a","role":""}' }))).json(), { ok: false, error: 'invalid-role' })
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"sourceId":"im-connector:bot-a","role":"owner"}' }))).json(), { ok: false, error: 'invalid-role' })
  assert.deepEqual(await (await routes.fetch(new Request(`http://host${SESSIONS_PATH}`, { method: 'POST', body: '{"role":"admin"}' }))).json(), { ok: false, error: 'invalid-source' })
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
