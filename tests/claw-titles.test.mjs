/**
 * Claw tools session titles: sidebar names for IM dispatcher conversations.
 *
 * Test design: `titleForSession` is pure and exercises the naming rules (bot label, platform prefix only when the label
 * does not name its platform, admin/normal-user role suffix, non-dispatcher records ignored). `createClawTitles` runs
 * against a fake host with the exact services it uses (`im.sessions`, `agents`, `imConnector`, `sessionTitle`,
 * optional `sessionController`, `sessions`) so the tests cover: only untitled sessions are renamed, an existing title
 * is never overwritten, web/non-dispatcher sessions are left alone, live agents are titled on demand, cold untitled
 * sessions are resolved once for the title append while already-titled cold sessions are skipped without opening, and
 * failures (missing title service, throwing rename/list, resolve errors, deleted bots) are contained and logged.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createClawTitles, titleForSession } from '../packages/dsh-channel-claw/titles.js'

const SOURCE_A = 'im-connector:bot-a'
const SOURCE_B = 'im-connector:bot-b'
const BOTS = {
  'bot-a': { id: 'bot-a', label: '羊副市长-Wechat', platform: 'weixin' },
  'bot-b': { id: 'bot-b', label: '羊副市长-feishu', platform: 'lark' },
}

/** One dispatcher record for a source/role with a deterministic session id. */
function recordOf(sourceId, role = 'native', sessionId = undefined) {
  const key = role === 'native' ? `im:dispatcher:${sourceId}` : `im:dispatcher:${sourceId}:${role}`
  const botId = sourceId.slice('im-connector:'.length)
  return { key, sessionId: sessionId ?? `im-${botId}-${role}`, role }
}

/** One live agent carrying the minimal Session surface titles.js reads. */
function agentOf(sessionId) {
  return { session: { id: sessionId, header: { id: sessionId } } }
}

/** Fake host with the services titles.js looks up; `listResult`/`listThrows` drive the optional session controller. */
function setup({
  records = [],
  liveAgents = [],
  titles = [],
  bots = BOTS,
  listResult = undefined,
  listThrows = false,
  resolveAgent = undefined,
  titleService = true,
  renameThrows = false,
} = {}) {
  const state = {
    records: new Map(records.map(record => [record.key, record])),
    agents: new Map(liveAgents.map(agent => [agent.session.id, agent])),
    titles: new Map(titles),
    renames: [],
    resolved: [],
    warnings: [],
    bots: { ...bots },
    listThrows,
    listResult,
    resolveAgent,
    renameThrows,
    listCalls: 0,
  }
  const titleApi = {
    get: session => state.titles.get(session.id),
    rename: (session, title) => {
      if (state.renameThrows) throw new Error('title write failed')
      state.renames.push({ sessionId: session.id, title })
      const snapshot = { title, messageSeqs: [], source: { kind: 'user' }, eventSeq: 100, updatedAt: 1 }
      state.titles.set(session.id, snapshot)
      return snapshot
    },
  }
  const controller = {
    list: async () => {
      state.listCalls += 1
      if (state.listThrows) throw new Error('list unavailable')
      const result = typeof state.listResult === 'function' ? state.listResult(state) : state.listResult
      return result ?? { items: [] }
    },
    resolveAgent: async (sessionId) => {
      state.resolved.push(sessionId)
      if (state.resolveAgent !== undefined) return state.resolveAgent(sessionId, state)
      return { error: new Error('not resolvable') }
    },
  }
  const ctx = {
    im: {
      sessions: {
        list: () => [...state.records.values()],
        of: sessionId => [...state.records.values()].find(record => record.sessionId === sessionId),
      },
    },
    agents: {
      list: () => [...state.agents.values()],
      get: id => state.agents.get(id),
    },
    get(name) {
      if (name === 'imConnector') {
        return {
          list: () => Object.values(state.bots),
          get: id => state.bots[id],
        }
      }
      if (name === 'sessionTitle') return titleService ? titleApi : undefined
      if (name === 'sessionController') return controller
      if (name === 'sessions') return { get: id => state.agents.get(id)?.session }
      return undefined
    },
    logger: {
      info() {},
      warn(message) { state.warnings.push(String(message)) },
    },
  }
  return { ctx, state, controller }
}

/** Build session-controller list items from current known titles (untitled ones carry `title: null`). */
function listFromTitles(state, records) {
  return {
    items: records.map(record => ({
      sessionId: record.sessionId,
      projections: { kind: 'cached', values: { title: state.titles.get(record.sessionId)?.title ?? null } },
    })),
  }
}

test('titleForSession derives bot + role titles and keeps platform prefixes only when the label lacks the platform', () => {
  // Labels that already name their platform are used as-is (avoid "微信 · 羊副市长-Wechat").
  assert.equal(titleForSession(recordOf(SOURCE_A), BOTS['bot-a']), '羊副市长-Wechat')
  assert.equal(titleForSession(recordOf(SOURCE_B), BOTS['bot-b']), '羊副市长-feishu')
  assert.equal(titleForSession(recordOf(SOURCE_A, 'admin'), BOTS['bot-a']), '羊副市长-Wechat · 管理员')
  assert.equal(titleForSession(recordOf(SOURCE_A, 'user'), BOTS['bot-a']), '羊副市长-Wechat · 普通用户')
  assert.equal(titleForSession(recordOf(SOURCE_B, 'admin'), BOTS['bot-b']), '羊副市长-feishu · 管理员')

  // A generic label gets the platform prefix; an empty label falls back to the bot id.
  const generic = { id: 'bot-c', label: '客服机器人', platform: 'weixin' }
  assert.equal(titleForSession(recordOf('im-connector:bot-c', 'admin'), generic), '微信 · 客服机器人 · 管理员')
  assert.equal(titleForSession(recordOf('im-connector:bot-c'), { id: 'bot-c', label: '', platform: 'weixin' }), '微信 · bot-c')
  assert.equal(titleForSession(recordOf('im-connector:bot-c'), { id: 'bot-c', label: 'My Bot', platform: 'telegram' }), 'telegram · My Bot')

  // Only connector dispatcher records are (or may be misread as) managed sessions.
  assert.equal(titleForSession({ key: 'im:task:one' }, BOTS['bot-a']), undefined)
  assert.equal(titleForSession({ key: 'im:dispatcher:custom:admin' }, BOTS['bot-a']), undefined)
  assert.equal(titleForSession(recordOf(SOURCE_A), undefined), undefined)
})

test('titleAgent renames an untitled live dispatcher session once and never overwrites an existing title', () => {
  const native = recordOf(SOURCE_A)
  const custom = recordOf(SOURCE_A, 'admin')
  const { ctx, state } = setup({ records: [native, custom] })
  const titles = createClawTitles(ctx)
  const agent = agentOf(native.sessionId)

  assert.equal(titles.titleAgent(agent), 'renamed')
  assert.deepEqual(state.renames, [{ sessionId: native.sessionId, title: '羊副市长-Wechat' }])
  assert.equal(titles.titleAgent(agent), 'titled')
  assert.equal(state.renames.length, 1)

  // An explicit title (user rename, auto title or another plugin) is never replaced.
  state.titles.set(custom.sessionId, { title: 'My admin chat', source: { kind: 'user' } })
  const customTitles = createClawTitles(ctx)
  assert.equal(customTitles.titleAgent(agentOf(custom.sessionId)), 'titled')
  assert.equal(state.renames.length, 1)

  // Web sessions and non-dispatcher hosted sessions are left alone.
  assert.equal(customTitles.titleAgent(agentOf('web-session-1')), 'not-hosted')
  state.records.set('im:task:one', { key: 'im:task:one', sessionId: 'task-session' })
  assert.equal(customTitles.titleAgent(agentOf('task-session')), 'not-dispatcher')
  assert.equal(state.renames.length, 1)
})

test('titleLiveAgents titles untitled live dispatcher agents and skips titled or non-hosted agents', () => {
  const native = recordOf(SOURCE_A)
  const admin = recordOf(SOURCE_A, 'admin')
  const liveAdmin = agentOf(admin.sessionId)
  const { ctx, state } = setup({
    records: [native, admin],
    liveAgents: [agentOf(native.sessionId), liveAdmin, agentOf('web-session-1')],
    titles: [[admin.sessionId, { title: '已有标题', source: { kind: 'user' } }]],
  })
  const titles = createClawTitles(ctx)
  assert.deepEqual(titles.titleLiveAgents(), { renamed: 1, titled: 1, skipped: 1, errors: 0 })
  assert.deepEqual(state.renames, [{ sessionId: native.sessionId, title: '羊副市长-Wechat' }])
})

test('backfill resolves only untitled cold dispatcher sessions and skips titled/live/stale ones', async () => {
  const coldLark = recordOf(SOURCE_B)
  const coldAdmin = recordOf(SOURCE_A, 'admin')
  const liveTitled = recordOf(SOURCE_A, 'user', 'im-live-titled')
  const liveUntitled = recordOf(SOURCE_A, 'native', 'im-live-untitled')
  const stale = recordOf('im-connector:bot-gone')
  const task = { key: 'im:task:one', sessionId: 'im-task-one' }
  const liveTitledSession = { id: liveTitled.sessionId, header: { id: liveTitled.sessionId } }
  const records = [coldLark, coldAdmin, liveTitled, liveUntitled, stale, task]
  // The controller lists current-bot sessions here; stale deleted-bot records are represented in im.sessions only and
  // are filtered out of the backfill candidates. Orphaned IM logs are covered by the dedicated test below.
  const listed = [coldLark, coldAdmin, liveTitled, liveUntitled]
  const { ctx, state, controller } = setup({
    records,
    liveAgents: [{ session: liveTitledSession }, agentOf(liveUntitled.sessionId)],
    titles: [[liveTitled.sessionId, { title: '羊副市长-Wechat · 普通用户', source: { kind: 'user' } }]],
    resolveAgent: async (sessionId) => ({ agent: { session: agentOf(sessionId).session } }),
  })
  state.listResult = current => listFromTitles(current, listed)
  const titles = createClawTitles(ctx)

  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 3, titled: 1, skipped: 0, resolved: 2, errors: 0 })
  // Only the two untitled cold sessions were opened; the titled live session and live untitled session used their live
  // Session objects, the stale deleted-bot record and task record were ignored.
  assert.deepEqual(state.resolved.sort(), [coldAdmin.sessionId, coldLark.sessionId].sort())
  assert.deepEqual(state.titles.get(coldLark.sessionId)?.title, '羊副市长-feishu')
  assert.deepEqual(state.titles.get(coldAdmin.sessionId)?.title, '羊副市长-Wechat · 管理员')
  assert.deepEqual(state.titles.get(liveUntitled.sessionId)?.title, '羊副市长-Wechat')
  assert.equal(state.titles.get(liveTitled.sessionId)?.title, '羊副市长-Wechat · 普通用户')
  assert.equal(state.renames.length, 3)

  // A second pass against an updated list (all four now titled) opens and renames nothing.
  const settled = await titles.backfill(controller)
  assert.deepEqual(settled, { renamed: 0, titled: 4, skipped: 0, resolved: 0, errors: 0 })
  assert.equal(state.resolved.length, 2)
  assert.equal(state.renames.length, 3)
})

test('backfill only titles live sessions when the session controller list is unavailable', async () => {
  const cold = recordOf(SOURCE_A)
  const live = recordOf(SOURCE_B)
  const { ctx, state, controller } = setup({
    records: [cold, live],
    liveAgents: [agentOf(live.sessionId)],
    listThrows: true,
    resolveAgent: async (sessionId) => ({ agent: { session: agentOf(sessionId).session } }),
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 1, titled: 0, skipped: 1, resolved: 0, errors: 0 })
  assert.deepEqual(state.renames, [{ sessionId: live.sessionId, title: '羊副市长-feishu' }])
  assert.deepEqual(state.resolved, [], 'cold sessions are not opened when the title list cannot be read')
  assert.ok(state.warnings.some(line => line.includes('could not read session titles')))
})

test('backfill without a session controller stays lazy for cold sessions and still titles live ones', async () => {
  const cold = recordOf(SOURCE_A)
  const live = recordOf(SOURCE_B)
  const { ctx, state } = setup({
    records: [cold, live],
    liveAgents: [agentOf(live.sessionId)],
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(undefined)
  assert.deepEqual(stats, { renamed: 1, titled: 0, skipped: 1, resolved: 0, errors: 0 })
  assert.equal(state.renames.length, 1)

  // When the cold session is later opened (agent/created), it receives its title through the normal hook.
  assert.equal(titles.titleAgent(agentOf(cold.sessionId)), 'renamed')
  assert.equal(state.titles.get(cold.sessionId)?.title, '羊副市长-Wechat')
})

test('backfill titles orphaned IM session logs from their <im-chat> source and leaves unknown/blank ones alone', async () => {
  const current = recordOf(SOURCE_A)
  const orphanLark = 'im-orphan-lark'
  const orphanGone = 'im-orphan-gone'
  const orphanNoHeader = 'im-orphan-noheader'
  const blankDiag = 'im-blank-diag'
  const imText = text => [{ type: 'user/message', data: { content: [{ type: 'text', text }] } }]
  const sessions = {
    [orphanLark]: {
      id: orphanLark,
      header: { id: orphanLark },
      readEvents: async () => imText('<im-chat key="lark:app|chat" source="im-connector:bot-b" type="direct" />\nhello'),
    },
    [orphanGone]: {
      id: orphanGone,
      header: { id: orphanGone },
      readEvents: async () => imText('<im-chat key="weixin:app|chat" source="im-connector:bot-gone" type="direct" />\nhi'),
    },
    [orphanNoHeader]: {
      id: orphanNoHeader,
      header: { id: orphanNoHeader },
      readEvents: async () => imText('plain user message without an IM envelope'),
    },
  }
  const { ctx, state, controller } = setup({
    records: [current],
    listResult: {
      items: [
        { sessionId: current.sessionId, blank: false, projections: { kind: 'cached', values: { title: '羊副市长-Wechat' } } },
        { sessionId: orphanLark, blank: false, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: blankDiag, blank: true, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: orphanGone, blank: false, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: orphanNoHeader, blank: false, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: 'session-web-1', blank: false, projections: { kind: 'cached', values: { title: null } } },
      ],
    },
    resolveAgent: async (sessionId) => {
      if (sessions[sessionId] !== undefined) return { agent: { session: sessions[sessionId] } }
      return { error: new Error('not an IM session') }
    },
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 1, titled: 1, skipped: 3, resolved: 3, errors: 0 })
  // The orphan's <im-chat source> maps to the current lark bot record: native title, no role suffix.
  assert.equal(state.titles.get(orphanLark)?.title, '羊副市长-feishu')
  assert.deepEqual(state.renames, [{ sessionId: orphanLark, title: '羊副市长-feishu' }])
  // Blank logs are never opened; deleted bots and non-IM logs are opened only to inspect their envelope and left alone.
  assert.ok(!state.resolved.includes(blankDiag))
  assert.ok(!state.resolved.includes('session-web-1'))
  assert.equal(state.titles.has(orphanGone), false)
  assert.equal(state.titles.has(orphanNoHeader), false)
  assert.equal(state.titles.has(blankDiag), false)
})

test('title failures are contained and logged: missing service, throwing rename and unresolvable cold sessions', async () => {
  const native = recordOf(SOURCE_A)
  const noService = setup({ records: [native], titleService: false })
  assert.equal(createClawTitles(noService.ctx).titleAgent(agentOf(native.sessionId)), 'no-service')
  assert.equal(noService.state.renames.length, 0)

  const failing = setup({ records: [native], renameThrows: true })
  const failingTitles = createClawTitles(failing.ctx)
  assert.equal(failingTitles.titleAgent(agentOf(native.sessionId)), 'error')
  // A repeated failure logs once, not on every agent creation.
  failingTitles.titleAgent(agentOf(native.sessionId))
  assert.equal(failing.state.warnings.filter(line => line.includes('could not title session')).length, 1)

  const cold = recordOf(SOURCE_B)
  const { ctx, state, controller } = setup({
    records: [cold],
    listResult: { items: [{ sessionId: cold.sessionId, projections: { kind: 'cached', values: { title: null } } }] },
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 0, titled: 0, skipped: 1, resolved: 0, errors: 0 })
  assert.deepEqual(state.resolved, [cold.sessionId])
  assert.equal(state.renames.length, 0)
})
