/** Sidebar titles for IM dispatcher conversations: bot/role/latest-uid format, generated-title updates and backfill. */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createClawTitles, titleForSession, MAX_TITLE_BYTES } from '../packages/dsh-channel-claw/titles.js'

const SOURCE_A = 'im-connector:bot-a'
const SOURCE_B = 'im-connector:bot-b'
const CHAT_A = 'weixin:app|o9cq_fake_user@im.wechat'
const CHAT_B = 'lark:cli_x|oc_fake_chat'
const UID_A = 'o9cq_fake_user@im.wechat'
const UID_B = 'ou_fake_lark_user'
const UID_C = 'o9cq_fake_user2@im.wechat'
const UID_D = 'o9cq_fake_admin@im.wechat'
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

/** A relayed IM user/message event text as the host formats it. */
function imText({ source = SOURCE_A, chatKey = CHAT_A, from = UID_A, body = 'hello' } = {}) {
  return `<im-chat key="${chatKey}" source="${source}" type="direct" />\n`
    + `<im-message seq="1" from="${from}" time="10:00">${body}</im-message>`
}

/** Session events carrying one relayed IM user message. */
function imEvents(options = {}) {
  return [{ type: 'user/message', data: { source: { kind: 'im', form: 'relay' }, content: [{ type: 'text', text: imText(options) }] } }]
}

/** Fake host with the services titles.js looks up; `listResult`/`listThrows` drive the optional session controller. */
function setup({
  records = [],
  agents = [],
  titles = [],
  bots = BOTS,
  listResult = undefined,
  listThrows = false,
  resolveAgent = undefined,
  titleService = true,
  append = true,
} = {}) {
  const state = {
    records: new Map(records.map(record => [record.key, record])),
    agents: new Map(),
    sessions: new Map(),
    titles: new Map(titles),
    appends: [],
    renames: [],
    resolved: [],
    warnings: [],
    bots: { ...bots },
    listThrows,
    listResult,
    resolveAgent,
    listCalls: 0,
    seq: 0,
  }
  const titleApi = {
    get: session => state.titles.get(session.id),
    rename: (session, title) => {
      state.renames.push({ sessionId: session.id, title })
      const snapshot = { title, messageSeqs: [], source: { kind: 'user' }, eventSeq: ++state.seq, updatedAt: 1 }
      state.titles.set(session.id, snapshot)
      return snapshot
    },
  }
  const makeSession = (id, events = []) => {
    const session = {
      id,
      header: { id },
      seq: events.length,
      readEvents: async (from = 0, to) => events.slice(from, to ?? events.length),
    }
    if (append) {
      session.append = (type, data) => {
        if (type === 'session/title') {
          state.appends.push({ sessionId: id, title: data.title, source: data.source, messageSeqs: data.messageSeqs })
          state.titles.set(id, { ...data, eventSeq: ++state.seq, updatedAt: 1 })
        }
        session.seq += 1
        return []
      }
    }
    return session
  }
  const addAgent = (id, events = []) => {
    const session = makeSession(id, events)
    state.sessions.set(id, session)
    const agent = { session }
    state.agents.set(id, agent)
    return agent
  }
  state.makeSession = makeSession
  state.addAgent = addAgent
  for (const item of agents) {
    if (typeof item === 'string') addAgent(item)
    else addAgent(item.id, item.events ?? [])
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
      if (name === 'sessions') return { get: id => state.sessions.get(id) }
      return undefined
    },
    logger: {
      info() {},
      warn(message) { state.warnings.push(String(message)) },
    },
  }
  return { ctx, state, controller, makeSession, addAgent }
}

/** Build session-controller list items from current known titles (untitled ones carry `title: null`). */
function listFromTitles(state, records) {
  return {
    items: records.map(record => ({
      sessionId: record.sessionId,
      blank: false,
      projections: { kind: 'cached', values: { title: state.titles.get(record.sessionId)?.title ?? null } },
    })),
  }
}

test('titleForSession derives bot, role and uid titles and fits the 80-byte budget without cutting the uid', () => {
  // Labels that already name their platform are used as-is (avoid "微信 · 羊副市长-Wechat").
  assert.equal(titleForSession(recordOf(SOURCE_A), BOTS['bot-a']), '羊副市长-Wechat')
  assert.equal(titleForSession(recordOf(SOURCE_A), BOTS['bot-a'], UID_A), `羊副市长-Wechat · ${UID_A}`)
  assert.equal(titleForSession(recordOf(SOURCE_B), BOTS['bot-b'], UID_B), `羊副市长-feishu · ${UID_B}`)
  assert.equal(titleForSession(recordOf(SOURCE_A, 'admin'), BOTS['bot-a'], UID_A), `管理员 · ${UID_A} · 羊副市长-Wechat`)
  assert.equal(titleForSession(recordOf(SOURCE_A, 'user'), BOTS['bot-a'], UID_A), `普通用户 · ${UID_A} · 羊副市长-Wechat`)
  assert.equal(titleForSession(recordOf(SOURCE_A, 'admin'), BOTS['bot-a']), '管理员 · 羊副市长-Wechat')

  // A generic label gets the platform prefix; an empty label falls back to the bot id.
  const generic = { id: 'bot-c', label: '客服机器人', platform: 'weixin' }
  assert.equal(titleForSession(recordOf('im-connector:bot-c', 'admin'), generic, UID_A), `管理员 · ${UID_A} · 微信 · 客服机器人`)
  assert.equal(titleForSession(recordOf('im-connector:bot-c'), { id: 'bot-c', label: '', platform: 'weixin' }), '微信 · bot-c')
  assert.equal(titleForSession(recordOf('im-connector:bot-c'), { id: 'bot-c', label: 'My Bot', platform: 'telegram' }), 'telegram · My Bot')

  // A long bot label is truncated first so the role and full uid survive within 80 bytes.
  const longLabel = { id: 'bot-d', label: '这是一个非常非常非常非常非常非常长的机器人名称-with-long-suffix', platform: 'weixin' }
  const fitted = titleForSession(recordOf('im-connector:bot-d', 'admin'), longLabel, UID_A)
  assert.ok(Buffer.byteLength(fitted, 'utf8') <= MAX_TITLE_BYTES, 'fitted title must stay inside the default title budget')
  assert.ok(fitted.startsWith(`管理员 · ${UID_A} · `), 'role and uid must not be cut, and must lead the title')
  // An extreme uid still yields a non-empty title within the budget (role is dropped only when the uid alone fills it).
  const hugeUid = `u_${'x'.repeat(120)}`
  const extreme = titleForSession(recordOf(SOURCE_A, 'admin'), BOTS['bot-a'], hugeUid)
  assert.ok(Buffer.byteLength(extreme, 'utf8') <= MAX_TITLE_BYTES)
  assert.ok(extreme.length > 0)

  // Only connector dispatcher records are managed.
  assert.equal(titleForSession({ key: 'im:task:one' }, BOTS['bot-a']), undefined)
  assert.equal(titleForSession({ key: 'im:dispatcher:custom:admin' }, BOTS['bot-a']), undefined)
  assert.equal(titleForSession(recordOf(SOURCE_A), undefined), undefined)
})

test('titleAgent writes a user-source title with the sender uid, refreshes it for a new speaker, and never overwrites manual titles', async () => {
  const native = recordOf(SOURCE_A)
  const { ctx, state } = setup({ records: [native], agents: [{ id: native.sessionId, events: imEvents() }] })
  const titles = createClawTitles(ctx)
  const agent = state.agents.get(native.sessionId)

  assert.equal(await titles.titleAgent(agent), 'renamed')
  assert.equal(state.titles.get(native.sessionId)?.title, `羊副市长-Wechat · ${UID_A}`)
  assert.equal(state.titles.get(native.sessionId)?.source.kind, 'user')
  // Persisted session/title validation requires user titles to carry empty messageSeqs and non-user titles to cite
  // human user messages; IM sessions have none, so generated titles must be user-source.
  assert.deepEqual(state.appends, [{ sessionId: native.sessionId, title: `羊副市长-Wechat · ${UID_A}`, source: { kind: 'user' }, messageSeqs: [] }])
  assert.equal(await titles.titleAgent(agent), 'titled')
  assert.equal(state.appends.length, 1)

  // Another participant in the same (shared) session: observeMessage records the live sender id, which overrides a
  // display-name-looking envelope `from`, and the generated title refreshes to the new uid.
  const admin = recordOf(SOURCE_A, 'admin')
  state.records.set(admin.key, admin)
  const adminAgent = state.addAgent(admin.sessionId, imEvents({ from: '张三' }))
  titles.observeMessage({ message: { chat: { key: CHAT_A }, sender: { id: UID_A, self: false } } })
  assert.equal(await titles.titleAgent(adminAgent), 'renamed')
  assert.equal(state.titles.get(admin.sessionId)?.title, `管理员 · ${UID_A} · 羊副市长-Wechat`)
  const userB = UID_C
  state.records.set(recordOf(SOURCE_A, 'user').key, recordOf(SOURCE_A, 'user'))
  const userAgent = state.addAgent(recordOf(SOURCE_A, 'user').sessionId, imEvents({ from: userB }))
  titles.observeMessage({ message: { chat: { key: CHAT_A }, sender: { id: userB, self: false } } })
  assert.equal(await titles.titleAgent(userAgent), 'renamed')
  assert.equal(state.titles.get(userAgent.session.id)?.title, `普通用户 · ${userB} · 羊副市长-Wechat`)

  // A manual (user) title and an automatic (provider) title are never replaced.
  const manual = recordOf(SOURCE_B)
  state.records.set(manual.key, manual)
  state.titles.set(manual.sessionId, { title: '我的飞书对话', source: { kind: 'user' } })
  const manualAgent = state.addAgent(manual.sessionId, imEvents({ source: SOURCE_B, chatKey: CHAT_B, from: UID_B }))
  assert.equal(await titles.titleAgent(manualAgent), 'titled')
  assert.equal(state.titles.get(manual.sessionId)?.title, '我的飞书对话')
  const automatic = recordOf(SOURCE_B, 'admin')
  state.records.set(automatic.key, automatic)
  state.titles.set(automatic.sessionId, { title: '自动标题', source: { kind: 'provider', provider: 'llm' } })
  const automaticAgent = state.addAgent(automatic.sessionId, imEvents({ source: SOURCE_B, chatKey: CHAT_B, from: UID_B }))
  assert.equal(await titles.titleAgent(automaticAgent), 'titled')
  assert.equal(state.titles.get(automatic.sessionId)?.title, '自动标题')

  // A generated title without uid (e.g. written before a sender was known) gains the uid; a generated title with uid is
  // kept when no uid can be determined (never stripped).
  const noUid = recordOf(SOURCE_B, 'user')
  state.records.set(noUid.key, noUid)
  state.titles.set(noUid.sessionId, { title: '普通用户 · 羊副市长-feishu', source: { kind: 'user' } })
  const noUidAgent = state.addAgent(noUid.sessionId, imEvents({ source: SOURCE_B, chatKey: CHAT_B, from: UID_B }))
  assert.equal(await titles.titleAgent(noUidAgent), 'renamed')
  assert.equal(state.titles.get(noUid.sessionId)?.title, `普通用户 · ${UID_B} · 羊副市长-feishu`)

  const keepUid = recordOf(SOURCE_B, 'user', 'im-keep-uid')
  state.records.set(keepUid.key, keepUid)
  state.titles.set(keepUid.sessionId, { title: `普通用户 · ${UID_B} · 羊副市长-feishu`, source: { kind: 'user' } })
  const plainAgent = state.addAgent(keepUid.sessionId)
  assert.equal(await titles.titleAgent(plainAgent), 'titled')
  assert.equal(state.titles.get(keepUid.sessionId)?.title, `普通用户 · ${UID_B} · 羊副市长-feishu`)

  // Web sessions and non-dispatcher hosted records are ignored.
  assert.equal(await titles.titleAgent({ session: state.makeSession('web-session-1') }), 'not-hosted')
  state.records.set('im:task:one', { key: 'im:task:one', sessionId: 'task-session' })
  assert.equal(await titles.titleAgent({ session: state.makeSession('task-session') }), 'not-dispatcher')
})

test('titleLiveAgents titles untitled live dispatcher agents with their envelope uid and skips titled/non-hosted ones', async () => {
  const native = recordOf(SOURCE_A)
  const admin = recordOf(SOURCE_A, 'admin')
  const { ctx, state } = setup({
    records: [native, admin],
    agents: [
      { id: native.sessionId, events: imEvents() },
      { id: admin.sessionId, events: imEvents() },
      'web-session-1',
    ],
    titles: [[admin.sessionId, { title: '已有标题', source: { kind: 'user' } }]],
  })
  const titles = createClawTitles(ctx)
  assert.deepEqual(await titles.titleLiveAgents(), { renamed: 1, titled: 1, skipped: 1, errors: 0 })
  assert.equal(state.titles.get(native.sessionId)?.title, `羊副市长-Wechat · ${UID_A}`)
  assert.equal(state.titles.get(admin.sessionId)?.title, '已有标题')
})

test('generated-title recognition refreshes platform-prefixed and truncated titles but keeps uid-like manual titles', async () => {
  const SOURCE_C = 'im-connector:bot-c'
  const SOURCE_D = 'im-connector:bot-d'
  const longBot = { id: 'bot-d', label: '这是一个非常非常非常非常非常非常长的机器人名称-with-long-suffix', platform: 'weixin' }
  const generic = { id: 'bot-c', label: '客服机器人', platform: 'weixin' }
  const genericRecord = recordOf(SOURCE_C, 'admin')
  const longRecord = recordOf(SOURCE_D)
  const manualRecord = recordOf(SOURCE_A)
  const { ctx, state, addAgent } = setup({
    bots: { ...BOTS, 'bot-c': generic, 'bot-d': longBot },
    records: [genericRecord, longRecord, manualRecord],
    titles: [
      [genericRecord.sessionId, { title: `管理员 · ${UID_A} · 微信 · 客服机器人`, source: { kind: 'user' } }],
      [longRecord.sessionId, { title: titleForSession(longRecord, longBot, UID_A), source: { kind: 'user' } }],
      // A manual title whose suffix looks like a name but not like a platform sender id must stay fixed.
      [manualRecord.sessionId, { title: '羊副市长-Wechat · Alice', source: { kind: 'user' } }],
    ],
  })
  addAgent(genericRecord.sessionId, imEvents({ source: SOURCE_C, chatKey: 'weixin:app|generic', from: UID_C }))
  addAgent(longRecord.sessionId, imEvents({ source: SOURCE_D, chatKey: 'weixin:app|long', from: UID_C }))
  addAgent(manualRecord.sessionId, imEvents({ source: SOURCE_A, chatKey: CHAT_A, from: UID_C }))
  const titles = createClawTitles(ctx)
  assert.equal(await titles.titleAgent(state.agents.get(genericRecord.sessionId)), 'renamed')
  assert.equal(await titles.titleAgent(state.agents.get(longRecord.sessionId)), 'renamed')
  assert.equal(await titles.titleAgent(state.agents.get(manualRecord.sessionId)), 'titled')
  assert.equal(state.titles.get(genericRecord.sessionId)?.title, `管理员 · ${UID_C} · 微信 · 客服机器人`)
  assert.equal(state.titles.get(longRecord.sessionId)?.title, titleForSession(longRecord, longBot, UID_C))
  assert.equal(state.titles.get(manualRecord.sessionId)?.title, '羊副市长-Wechat · Alice')
  assert.equal(state.appends.length, 2)
})

test('observeSessionMessage refreshes the generated title uid from the live sender map and ignores manual titles/other sessions', async () => {
  const admin = recordOf(SOURCE_A, 'admin')
  const { ctx, state } = setup({ records: [admin], agents: [{ id: admin.sessionId, events: imEvents() }] })
  const titles = createClawTitles(ctx)
  const agent = state.agents.get(admin.sessionId)
  await titles.titleAgent(agent)
  assert.equal(state.titles.get(admin.sessionId)?.title, `管理员 · ${UID_A} · 羊副市长-Wechat`)

  const uidNew = UID_D
  titles.observeMessage({ message: { chat: { key: CHAT_A }, sender: { id: uidNew, self: false } } })
  const event = {
    type: 'user/message',
    data: { source: { kind: 'im', form: 'relay' }, content: [{ type: 'text', text: imText({ from: '李四' }) }] },
  }
  assert.equal(titles.observeSessionMessage(agent.session, event), 'renamed')
  assert.equal(state.titles.get(admin.sessionId)?.title, `管理员 · ${uidNew} · 羊副市长-Wechat`)

  // A manual rename survives later messages.
  const manual = recordOf(SOURCE_A, 'user')
  state.records.set(manual.key, manual)
  const manualAgent = state.addAgent(manual.sessionId, imEvents())
  state.titles.set(manual.sessionId, { title: '保留我的名字', source: { kind: 'user' } })
  assert.equal(titles.observeSessionMessage(manualAgent.session, event), 'titled')
  assert.equal(state.titles.get(manual.sessionId)?.title, '保留我的名字')

  // Non-IM events, Web sessions and non-dispatcher hosted sessions are ignored.
  assert.equal(titles.observeSessionMessage(agent.session, { type: 'turn/start', data: {} }), undefined)
  assert.equal(titles.observeSessionMessage(state.makeSession('web-1'), event), 'not-hosted')
  state.records.set('im:task:task-1', { key: 'im:task:task-1', sessionId: 'task-1' })
  assert.equal(titles.observeSessionMessage(state.makeSession('task-1'), event), 'not-dispatcher')
})

test('backfill resolves only untitled cold dispatcher sessions, keeps title uids, and skips titled/live-titled/stale ones', async () => {
  const coldLark = recordOf(SOURCE_B)
  const coldAdmin = recordOf(SOURCE_A, 'admin')
  const liveTitled = recordOf(SOURCE_A, 'user', 'im-live-titled')
  const liveUntitled = recordOf(SOURCE_A, 'native', 'im-live-untitled')
  const stale = recordOf('im-connector:bot-gone')
  const task = { key: 'im:task:one', sessionId: 'im-task-one' }
  const listed = [coldLark, coldAdmin, liveTitled, liveUntitled]
  const { ctx, state, controller, addAgent } = setup({
    records: [coldLark, coldAdmin, liveTitled, liveUntitled, stale, task],
    agents: [{ id: liveTitled.sessionId, events: imEvents() }, { id: liveUntitled.sessionId, events: imEvents() }],
    titles: [[liveTitled.sessionId, { title: '手动标题', source: { kind: 'user' } }]],
    resolveAgent: async (sessionId, host) => {
      const events = sessionId === coldLark.sessionId
        ? imEvents({ source: SOURCE_B, chatKey: CHAT_B, from: UID_B })
        : imEvents({ source: SOURCE_A, chatKey: CHAT_A, from: UID_A })
      return { agent: { session: addAgent(sessionId, events).session } }
    },
  })
  state.listResult = current => listFromTitles(current, listed)
  const titles = createClawTitles(ctx)

  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 3, titled: 1, skipped: 0, resolved: 2, errors: 0 })
  assert.deepEqual(state.resolved.sort(), [coldAdmin.sessionId, coldLark.sessionId].sort())
  assert.equal(state.titles.get(coldLark.sessionId)?.title, `羊副市长-feishu · ${UID_B}`)
  assert.equal(state.titles.get(coldAdmin.sessionId)?.title, `管理员 · ${UID_A} · 羊副市长-Wechat`)
  assert.equal(state.titles.get(liveUntitled.sessionId)?.title, `羊副市长-Wechat · ${UID_A}`)
  assert.equal(state.titles.get(liveTitled.sessionId)?.title, '手动标题')

  // A second pass against the updated list (all four titled) opens and renames nothing.
  const settled = await titles.backfill(controller)
  assert.deepEqual(settled, { renamed: 0, titled: 4, skipped: 0, resolved: 0, errors: 0 })
  assert.equal(state.resolved.length, 2)
  assert.equal(state.appends.length, 3)
})

test('backfill titles orphaned IM logs from their <im-chat>/<im-message> envelope and leaves blank/unknown ones alone', async () => {
  const current = recordOf(SOURCE_A)
  const orphanLark = 'im-orphan-lark'
  const orphanGone = 'im-orphan-gone'
  const orphanNoHeader = 'im-orphan-noheader'
  const blankDiag = 'im-blank-diag'
  const sessions = {
    [orphanLark]: imEvents({ source: SOURCE_B, chatKey: CHAT_B, from: UID_B }),
    [orphanGone]: imEvents({ source: 'im-connector:bot-gone', chatKey: 'weixin:app|gone', from: UID_A }),
    [orphanNoHeader]: [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'plain user message' }] } }],
  }
  const { ctx, state, controller, addAgent } = setup({
    records: [current],
    listResult: {
      items: [
        { sessionId: current.sessionId, blank: false, projections: { kind: 'cached', values: { title: '手动标题' } } },
        { sessionId: orphanLark, blank: false, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: blankDiag, blank: true, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: orphanGone, blank: false, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: orphanNoHeader, blank: false, projections: { kind: 'cached', values: { title: null } } },
        { sessionId: 'session-web-1', blank: false, projections: { kind: 'cached', values: { title: null } } },
      ],
    },
    titles: [[current.sessionId, { title: '手动标题', source: { kind: 'user' } }]],
    resolveAgent: async (sessionId) => {
      if (sessions[sessionId] !== undefined) return { agent: { session: addAgent(sessionId, sessions[sessionId]).session } }
      return { error: new Error('not an IM session') }
    },
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 1, titled: 1, skipped: 3, resolved: 3, errors: 0 })
  assert.equal(state.titles.get(orphanLark)?.title, `羊副市长-feishu · ${UID_B}`)
  assert.deepEqual(state.appends, [{ sessionId: orphanLark, title: `羊副市长-feishu · ${UID_B}`, source: { kind: 'user' }, messageSeqs: [] }])
  // Blank logs are never opened; deleted bots and non-IM logs are inspected and left alone.
  assert.ok(!state.resolved.includes(blankDiag))
  assert.ok(!state.resolved.includes('session-web-1'))
  assert.equal(state.titles.has(orphanGone), false)
  assert.equal(state.titles.has(orphanNoHeader), false)
  assert.equal(state.titles.has(blankDiag), false)
})

test('backfill only titles live sessions when the session controller list is unavailable', async () => {
  const cold = recordOf(SOURCE_A)
  const live = recordOf(SOURCE_B)
  const { ctx, state, controller } = setup({
    records: [cold, live],
    agents: [{ id: live.sessionId, events: imEvents({ source: SOURCE_B, chatKey: CHAT_B, from: UID_B }) }],
    listThrows: true,
    resolveAgent: async (sessionId, host) => ({ agent: { session: host.addAgent(sessionId, imEvents()).session } }),
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 1, titled: 0, skipped: 1, resolved: 0, errors: 0 })
  assert.equal(state.titles.get(live.sessionId)?.title, `羊副市长-feishu · ${UID_B}`)
  assert.deepEqual(state.resolved, [], 'cold sessions are not opened when the title list cannot be read')
  assert.ok(state.warnings.some(line => line.includes('could not read session titles')))
})

test('backfill without a session controller stays lazy for cold sessions and still titles live ones', async () => {
  const cold = recordOf(SOURCE_A)
  const live = recordOf(SOURCE_B)
  const { ctx, state } = setup({
    records: [cold, live],
    agents: [{ id: live.sessionId, events: imEvents({ source: SOURCE_B, chatKey: CHAT_B, from: UID_B }) }],
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(undefined)
  assert.deepEqual(stats, { renamed: 1, titled: 0, skipped: 1, resolved: 0, errors: 0 })
  assert.equal(state.titles.get(live.sessionId)?.title, `羊副市长-feishu · ${UID_B}`)

  // When the cold session is later opened (agent/created), it receives its title through the normal hook.
  const coldAgent = state.addAgent(cold.sessionId, imEvents())
  assert.equal(await titles.titleAgent(coldAgent), 'renamed')
  assert.equal(state.titles.get(cold.sessionId)?.title, `羊副市长-Wechat · ${UID_A}`)
})

test('title failures are contained and logged: missing service, throwing append and unresolvable cold sessions', async () => {
  const native = recordOf(SOURCE_A)
  const noService = setup({ records: [native], agents: [{ id: native.sessionId, events: imEvents() }], titleService: false, append: false })
  const noServiceAgent = noService.state.agents.get(native.sessionId)
  assert.equal(await createClawTitles(noService.ctx).titleAgent(noServiceAgent), 'no-service')
  assert.equal(noService.state.appends.length, 0)

  const throwing = setup({ records: [native], agents: [{ id: native.sessionId, events: imEvents() }] })
  const throwingSession = throwing.state.agents.get(native.sessionId).session
  throwingSession.append = () => { throw new Error('title write failed') }
  const failingTitles = createClawTitles(throwing.ctx)
  assert.equal(await failingTitles.titleAgent(throwing.state.agents.get(native.sessionId)), 'error')
  await failingTitles.titleAgent(throwing.state.agents.get(native.sessionId))
  assert.equal(throwing.state.warnings.filter(line => line.includes('could not title session')).length, 1)

  const cold = recordOf(SOURCE_B)
  const { ctx, state, controller } = setup({
    records: [cold],
    listResult: { items: [{ sessionId: cold.sessionId, blank: false, projections: { kind: 'cached', values: { title: null } } }] },
  })
  const titles = createClawTitles(ctx)
  const stats = await titles.backfill(controller)
  assert.deepEqual(stats, { renamed: 0, titled: 0, skipped: 1, resolved: 0, errors: 0 })
  assert.deepEqual(state.resolved, [cold.sessionId])
  assert.equal(state.appends.length, 0)
})
