/**
 * Role Agent presets: sender-role routing into independent admin/user dispatcher sessions, role-aware commands,
 * prompt guidance, output selection and the final-answer fallback.
 *
 * Test design: `createClawRoles`, `createClawCommands` and `createClawRoleOutput` run against a fake IM host that
 * mirrors the native session contract (`get`/`ensure`/`reset` with expectedGeneration/generation advance,
 * `deliveredTo`, `of`, `agent`, `stop`), a fake `agentPresets` registry and a fake command runtime. The tests assert
 * the semantics this layer owns: role/preset resolution (owner + admin list, built-in defaults vs explicit follow
 * native), independent session keys and compositions, native fallback when a preset is unavailable or follows the
 * Bots-page preset, output selection (native output → Claw fallback), idempotent delivery, and that role-scoped
 * commands only touch the sender's own role session. The real hosted reset/agent implementations are native; a live
 * check with a temporary bot exercises the same code path end-to-end.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createClawCommands } from '../packages/dsh-channel-claw/commands.js'
import { createClawIdentity } from '../packages/dsh-channel-claw/identity.js'
import {
  CLAW_ROLE_BY,
  createClawRoleOutput,
  createClawRoles,
  DEFAULT_ADMIN_PRESET,
  DEFAULT_USER_PRESET,
  roleSessionInfo,
  ROLE_OUTPUT,
  ROLE_RESUME_REASON,
  sessionKeyFor,
} from '../packages/dsh-channel-claw/roles.js'

const SOURCE = 'im-connector:bot-a'
const BOT_ID = 'bot-a'
const CHAT = 'weixin:app|chat1'
const CHAT2 = 'weixin:app|chat2'
const OWNER = 'owner-1'
const ADMIN_LISTED = 'listed-admin'
const NORMAL = 'user-2'

const NATIVE_DISPATCH = {
  agentPreset: 'chat',
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  cwd: '/tmp/role-cwd',
  delivery: 'steer',
  output: 'none',
  prompt: 'GUIDANCE: answer with im_reply.',
}

/** Fake host that mirrors the IM session/agent/command surfaces the role layer uses. */
function setup({
  config = {},
  presets = ['claw-admin', 'claw-user', 'standard', 'chat'],
  owner = OWNER,
  dispatch = NATIVE_DISPATCH,
  records = {},
  agents = {},
  history = { latest: () => undefined },
  commandNames = ['compact'],
  outputRegister,
  nativeRow,
} = {}) {
  const state = {
    config,
    dispatch: { ...dispatch },
    presets: new Set(presets),
    resetCalls: [],
    stopCalls: [],
    executeCalls: [],
    deliveries: [],
    replies: [],
    warnings: [],
    nextCalls: 0,
    sessions: new Map(Object.entries(records)),
    delivered: new Map(),
    agents: new Map(Object.entries(agents)),
  }
  let seq = 0
  const nextSessionId = () => `im-sess-${++seq}`
  const findRecordBySession = sessionId => [...state.sessions.values()].find(record => record.sessionId === sessionId)

  const im = {
    sessions: {
      get: key => state.sessions.get(typeof key === 'string' ? key : key),
      list: () => [...state.sessions.values()],
      forChat: chat => [...state.sessions.values()].filter(record => (record.bindings ?? []).some(binding => binding.chat === chat)),
      of: sessionId => findRecordBySession(sessionId),
      ensure: async (spec) => {
        const previous = state.sessions.get(spec.key)
        const record = {
          ...spec,
          generation: previous?.generation ?? 0,
          sessionId: previous?.sessionId ?? nextSessionId(),
          createdAt: previous?.createdAt ?? 1000,
          lastActiveAt: 2000,
        }
        state.sessions.set(spec.key, record)
        return record
      },
      reset: async (key, reason, options = {}) => {
        state.resetCalls.push({ key, reason, options: { ...options } })
        const current = state.sessions.get(key)
        if (current === undefined) return undefined
        if (options.expectedGeneration !== undefined && current.generation !== options.expectedGeneration) return undefined
        const next = { ...current, generation: current.generation + 1, sessionId: nextSessionId() }
        state.sessions.set(key, next)
        for (const [deliveryKey, sessionId] of [...state.delivered.entries()]) {
          if (sessionId === current.sessionId) state.delivered.delete(deliveryKey)
        }
        return current.sessionId
      },
      deliveredTo: (key, deliveryId) => state.delivered.get(`${key}|${deliveryId}`),
      agent: async (target) => {
        const record = typeof target === 'string' && state.sessions.has(target)
          ? state.sessions.get(target)
          : findRecordBySession(target)
        if (record === undefined) throw new Error(`unavailable: ${String(target)}`)
        let agent = state.agents.get(record.sessionId)
        if (agent === undefined) {
          agent = { session: { id: record.sessionId, header: { id: record.sessionId } }, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
          state.agents.set(record.sessionId, agent)
        }
        return agent
      },
      stop: async (key) => {
        state.stopCalls.push(key)
        const record = state.sessions.get(key)
        if (record === undefined) return false
        const agent = state.agents.get(record.sessionId)
        if (agent?.status !== 'running') return false
        agent.status = 'idle'
        return true
      },
    },
    sources: { get: id => (id === SOURCE ? { id: SOURCE, bot: 'weixin:app', writable: true, dispatch: state.dispatch } : undefined) },
    outputs: {
      register: outputRegister ?? (() => () => {}),
    },
    history,
  }

  const ctx = {
    im,
    get(name) {
      if (name === 'imConnector') {
        return {
          list: () => [{ id: BOT_ID, label: '机器人 A', platform: 'weixin', owner }],
          get: id => (id === BOT_ID ? {
            id: BOT_ID, label: '机器人 A', platform: 'weixin', owner,
            access: { dispatch: { ...state.dispatch } },
          } : undefined),
        }
      }
      if (name === 'agentPresets') {
        return {
          resolve: async (id) => {
            if (!state.presets.has(id)) throw new Error(`Unknown agent preset: ${id}`)
            return { id }
          },
        }
      }
      if (name === 'configEditor' && nativeRow !== undefined) {
        return {
          entries: () => [{ options: { id: 'im-session-commands', config: nativeRow } }],
        }
      }
      return undefined
    },
    agents: {
      get: id => state.agents.get(id),
      list: () => [...state.agents.values()],
    },
    commands: {
      list: agent => (state.agents.get(agent.session.id) === undefined ? [] : commandNames.map(name => ({ name, description: name }))),
      execute: async (agent, command, args, signal) => {
        state.executeCalls.push({ agent, command, args, hasSignal: signal instanceof AbortSignal })
        return { commandId: 'c1', result: { kind: 'success', text: 'Compacted 3 history items (~1200 tokens).' } }
      },
    },
    on(name, listener) {
      // Capture the im/stored tracker for the output-renderer test.
      if (name === 'im/stored') state.storedListener = listener
      return () => {}
    },
    logger: {
      info() {},
      warn(message) { state.warnings.push(String(message)) },
    },
  }
  return { ctx, state, nextSessionId }
}

/** One addressed non-command message event. */
function makeEvent(state, {
  sender = NORMAL,
  messageKey = 'm1',
  command,
  text = 'hello',
  chatKey = CHAT,
  chatType = 'direct',
} = {}) {
  const event = {
    message: {
      key: messageKey,
      sender: { id: sender, self: false },
      chat: { key: chatKey, bot: 'weixin:app', source: SOURCE, ref: { type: chatType } },
      addressed: true,
      ...(command === undefined ? {} : { command }),
      text,
    },
    bot: { platform: 'weixin' },
    source: { id: SOURCE, bot: 'weixin:app', writable: true, dispatch: { ...state.dispatch } },
    deliver: async (sessionId, options) => {
      state.deliveries.push({ sessionId, options })
      const record = [...state.sessions.values()].find(entry => entry.sessionId === sessionId)
      if (record !== undefined) state.delivered.set(`${record.key}|${event.message.key}`, sessionId)
    },
    reply: async (content, options) => {
      state.replies.push({ content, options })
      return { status: 'confirmed' }
    },
  }
  return event
}

const next = async () => { return { kind: 'ignored' } }

test('sessionKeyFor / roleSessionInfo round-trip native, admin and user dispatcher keys', () => {
  assert.equal(sessionKeyFor(SOURCE, 'native'), `im:dispatcher:${SOURCE}`)
  assert.equal(sessionKeyFor(SOURCE, 'admin'), `im:dispatcher:${SOURCE}:admin`)
  assert.equal(sessionKeyFor(SOURCE, 'user'), `im:dispatcher:${SOURCE}:user`)
  assert.deepEqual(roleSessionInfo(sessionKeyFor(SOURCE, 'native')), { sourceId: SOURCE, role: 'native' })
  assert.deepEqual(roleSessionInfo(sessionKeyFor(SOURCE, 'admin')), { sourceId: SOURCE, role: 'admin' })
  assert.deepEqual(roleSessionInfo(sessionKeyFor(SOURCE, 'user')), { sourceId: SOURCE, role: 'user' })
  assert.deepEqual(roleSessionInfo({ key: sessionKeyFor(SOURCE, 'admin') }), { sourceId: SOURCE, role: 'admin' })
  assert.equal(roleSessionInfo('im:task:other'), undefined)
  assert.throws(() => sessionKeyFor(SOURCE, 'owner'))
})

test('admin and normal senders get independent sessions with claw-admin and claw-user by default', async () => {
  const { ctx, state } = setup({ config: { commandAdmins: [ADMIN_LISTED] } })
  const roles = createClawRoles(ctx, state.config)

  // The bot owner counts as admin; a listed admin too; another sender is normal.
  const admin = makeEvent(state, { sender: OWNER, messageKey: 'm-admin' })
  const listed = makeEvent(state, { sender: ADMIN_LISTED, messageKey: 'm-listed' })
  const user = makeEvent(state, { sender: NORMAL, messageKey: 'm-user' })
  let calls = 0
  const countedNext = async () => { calls += 1; return { kind: 'ignored' } }

  const adminOutcome = await roles.handle(admin, countedNext)
  assert.equal(adminOutcome.kind, 'handled')
  assert.equal(adminOutcome.by, CLAW_ROLE_BY)
  const listedOutcome = await roles.handle(listed, countedNext)
  assert.equal(listedOutcome.by, CLAW_ROLE_BY)
  const userOutcome = await roles.handle(user, countedNext)
  assert.equal(userOutcome.by, CLAW_ROLE_BY)
  assert.equal(calls, 0, 'routed messages must not reach the native dispatcher')

  const adminKey = sessionKeyFor(SOURCE, 'admin')
  const userKey = sessionKeyFor(SOURCE, 'user')
  const adminRecord = state.sessions.get(adminKey)
  const userRecord = state.sessions.get(userKey)
  assert.ok(adminRecord && userRecord)
  assert.equal(adminRecord.composition.agentPreset, DEFAULT_ADMIN_PRESET)
  assert.equal(userRecord.composition.agentPreset, DEFAULT_USER_PRESET)
  assert.equal(adminRecord.owner, 'claw-role')
  assert.equal(userRecord.owner, 'claw-role')
  assert.equal(adminRecord.composition.provider, NATIVE_DISPATCH.provider)
  assert.equal(adminRecord.composition.model, NATIVE_DISPATCH.model)
  assert.equal(adminRecord.composition.cwd, NATIVE_DISPATCH.cwd)
  assert.deepEqual(adminRecord.bindings, [{ chat: CHAT, writable: true, home: true }])
  // Both admins share one admin session: the listed admin's message reached the owner's admin session.
  assert.deepEqual(listedOutcome.sessions, [adminRecord.sessionId])
  assert.deepEqual(userOutcome.sessions, [userRecord.sessionId])
  // Delivery carries the same `<im-chat/>` header and steer/media defaults as the native dispatcher.
  assert.equal(state.deliveries.length, 3)
  assert.equal(state.deliveries[0].options.mode, 'steer')
  assert.equal(state.deliveries[0].options.media, true)
  assert.match(state.deliveries[0].options.header, /^<im-chat key="weixin:app\|chat1" source="im-connector:bot-a" type="direct" \/>$/)
})

test('role maps override presets per bot; empty string follows the Bots-page preset and falls back to native', async () => {
  const config = {
    commandAdmins: [ADMIN_LISTED],
    botAdminPreset: { [SOURCE]: 'standard' },
    botUserPreset: { [SOURCE]: '' },
  }
  const { ctx, state } = setup({ config })
  const roles = createClawRoles(ctx, state.config)

  // Admin uses the overridden preset; normal users follow the native `chat` preset and stay on the native path.
  const admin = makeEvent(state, { sender: ADMIN_LISTED, messageKey: 'm1' })
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }
  const adminOutcome = await roles.handle(admin, nextFn)
  assert.equal(adminOutcome.by, CLAW_ROLE_BY)
  assert.equal(state.sessions.get(sessionKeyFor(SOURCE, 'admin')).composition.agentPreset, 'standard')
  const user = makeEvent(state, { sender: NORMAL, messageKey: 'm2' })
  assert.deepEqual(await roles.handle(user, nextFn), { kind: 'native' })
  assert.equal(nextCalls, 1)
  assert.equal(state.sessions.has(sessionKeyFor(SOURCE, 'user')), false, 'a native-following role must not create a role session')

  // With an empty admin map entry, admins also follow the native preset (next() for both roles).
  const following = setup({ config: { commandAdmins: [ADMIN_LISTED], botAdminPreset: { [SOURCE]: '' }, botUserPreset: { [SOURCE]: '' } } })
  const followingRoles = createClawRoles(following.ctx, following.state.config)
  let followNext = 0
  const followNextFn = async () => { followNext += 1; return { kind: 'native' } }
  await followingRoles.handle(makeEvent(following.state, { sender: OWNER, messageKey: 'm3' }), followNextFn)
  await followingRoles.handle(makeEvent(following.state, { sender: NORMAL, messageKey: 'm4' }), followNextFn)
  assert.equal(followNext, 2)
  assert.equal(following.state.sessions.size, 0)

  // A bot whose native preset already equals the role default skips the role session for that role.
  const nativeAdmin = setup({ dispatch: { ...NATIVE_DISPATCH, agentPreset: 'claw-admin' } })
  const nativeAdminRoles = createClawRoles(nativeAdmin.ctx, nativeAdmin.state.config)
  let nativeNext = 0
  const nativeNextFn = async () => { nativeNext += 1; return { kind: 'native' } }
  await nativeAdminRoles.handle(makeEvent(nativeAdmin.state, { sender: OWNER, messageKey: 'm5' }), nativeNextFn)
  assert.equal(nativeNext, 1, 'the admin role matches the native preset and passes through')
  assert.equal(nativeAdmin.state.sessions.has(sessionKeyFor(SOURCE, 'admin')), false)
  await nativeAdminRoles.handle(makeEvent(nativeAdmin.state, { sender: NORMAL, messageKey: 'm6' }), nativeNextFn)
  assert.equal(nativeAdmin.state.sessions.get(sessionKeyFor(SOURCE, 'user')).composition.agentPreset, 'claw-user')
})

test('an unavailable preset logs a warning and falls back to the native dispatcher', async () => {
  const { ctx, state } = setup({ presets: ['chat'], config: {} })
  const roles = createClawRoles(ctx, state.config)
  let nextCalls = 0
  const outcome = await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm1' }), async () => {
    nextCalls += 1
    return { kind: 'native' }
  })
  assert.deepEqual(outcome, { kind: 'native' })
  assert.equal(nextCalls, 1)
  assert.equal(state.sessions.size, 0)
  assert.ok(state.warnings.some(line => line.includes('claw-admin') && line.includes('unavailable')), 'the missing preset is logged')

  // A later configuration update can drop the stale verdict.
  state.presets.add('claw-admin')
  roles.invalidatePresetCache()
  const retry = await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm2' }), async () => ({ kind: 'native' }))
  assert.equal(retry.by, CLAW_ROLE_BY)
})

test('role session output prefers the bot output, then the native record output, then the Claw fallback', async () => {
  // No native record and dispatch output none -> Claw's own fallback renderer.
  const fresh = setup({})
  const freshRoles = createClawRoles(fresh.ctx, fresh.state.config)
  await freshRoles.handle(makeEvent(fresh.state, { sender: OWNER, messageKey: 'm1' }), next)
  assert.equal(fresh.state.sessions.get(sessionKeyFor(SOURCE, 'admin')).output, ROLE_OUTPUT)

  // An existing native Weixin dispatcher record keeps its weixin-answer output for role sessions too.
  const existing = setup({
    records: {
      [sessionKeyFor(SOURCE, 'native')]: {
        key: sessionKeyFor(SOURCE, 'native'), owner: 'dispatcher', output: 'weixin-answer',
        composition: { ...NATIVE_DISPATCH }, bindings: [{ chat: CHAT, writable: true, home: true }],
        sessionId: 'im-native-1', generation: 0, createdAt: 1, lastActiveAt: 2,
      },
    },
  })
  const existingRoles = createClawRoles(existing.ctx, existing.state.config)
  await existingRoles.handle(makeEvent(existing.state, { sender: NORMAL, messageKey: 'm2' }), next)
  assert.equal(existing.state.sessions.get(sessionKeyFor(SOURCE, 'user')).output, 'weixin-answer')

  // An existing native record with output none preserves the platform's no-auto-answer behaviour (e.g. Lark);
  // Claw's fallback is only for a bot with no native record yet.
  const quiet = setup({
    records: {
      [sessionKeyFor(SOURCE, 'native')]: {
        key: sessionKeyFor(SOURCE, 'native'), owner: 'dispatcher', output: 'none',
        composition: { ...NATIVE_DISPATCH }, bindings: [{ chat: CHAT, writable: true, home: true }],
        sessionId: 'im-native-2', generation: 0, createdAt: 1, lastActiveAt: 2,
      },
    },
  })
  const quietRoles = createClawRoles(quiet.ctx, quiet.state.config)
  await quietRoles.handle(makeEvent(quiet.state, { sender: NORMAL, messageKey: 'm2b' }), next)
  assert.equal(quiet.state.sessions.get(sessionKeyFor(SOURCE, 'user')).output, 'none')

  // An explicit non-none dispatch output wins over both.
  const explicit = setup({ dispatch: { ...NATIVE_DISPATCH, output: 'custom-output' } })
  const explicitRoles = createClawRoles(explicit.ctx, explicit.state.config)
  await explicitRoles.handle(makeEvent(explicit.state, { sender: OWNER, messageKey: 'm3' }), next)
  assert.equal(explicit.state.sessions.get(sessionKeyFor(SOURCE, 'admin')).output, 'custom-output')
})

test('changing the preset resets that role session; a redelivered message is not delivered twice', async () => {
  const config = { commandAdmins: [], botAdminPreset: { [SOURCE]: 'claw-admin' } }
  const { ctx, state } = setup({ config })
  const roles = createClawRoles(ctx, state.config)
  const first = await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm1' }), next)
  const adminKey = sessionKeyFor(SOURCE, 'admin')
  const before = state.sessions.get(adminKey)
  assert.equal(before.generation, 0)

  // The operator changes the admin preset: the next admin message resets the admin session to the new composition.
  state.config.botAdminPreset = { [SOURCE]: 'standard' }
  const second = await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm2' }), next)
  assert.equal(state.resetCalls.length, 1)
  assert.deepEqual(state.resetCalls[0], { key: adminKey, reason: 'dispatcher:composition', options: { expectedGeneration: 0 } })
  const after = state.sessions.get(adminKey)
  assert.equal(after.generation, 1)
  assert.equal(after.composition.agentPreset, 'standard')
  assert.notEqual(after.sessionId, before.sessionId)
  assert.deepEqual(second.sessions, [after.sessionId])
  assert.equal(first.sessions[0], before.sessionId)

  // Redelivering the same message key returns the already-delivered session without another delivery.
  const deliveriesBefore = state.deliveries.length
  const redelivered = await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm2' }), next)
  assert.deepEqual(redelivered.sessions, [after.sessionId])
  assert.equal(state.deliveries.length, deliveriesBefore)
})

test('role routing ignores non-addressed/self messages but routes unknown commands to the sender role session', async () => {
  // A chat may have one role following native and the other routed (mixed configuration).
  const config = { botAdminPreset: { [SOURCE]: 'claw-admin' }, botUserPreset: { [SOURCE]: '' } }
  const { ctx, state } = setup({ config })
  const roles = createClawRoles(ctx, state.config)
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }
  const own = makeEvent(state, { sender: OWNER, messageKey: 'm1' })
  own.message.sender.self = true
  await roles.handle(own, nextFn)
  const unaddressed = makeEvent(state, { sender: OWNER, messageKey: 'm2' })
  unaddressed.message.addressed = false
  await roles.handle(unaddressed, nextFn)
  assert.equal(nextCalls, 2)
  assert.equal(state.sessions.size, 0)

  // Commands the Claw/native command layers decline (an unknown `/name`, a missing passthrough) reach the role
  // router as model input. A routed sender must use the role session — not `next()` into the native dispatcher, which
  // would apply the bot's native preset (possibly admin-capable tools) to the user's message.
  const unknownAdmin = await roles.handle(
    makeEvent(state, { sender: OWNER, messageKey: 'm3', command: { name: 'unknowncmd', rawInput: 'x' }, text: '/unknowncmd x' }),
    nextFn,
  )
  assert.equal(unknownAdmin.by, CLAW_ROLE_BY)
  assert.equal(nextCalls, 2)
  assert.equal(state.sessions.size, 1)
  const adminRecord = state.sessions.get(sessionKeyFor(SOURCE, 'admin'))
  assert.equal(adminRecord.composition.agentPreset, 'claw-admin')
  assert.equal(state.deliveries.at(-1).sessionId, adminRecord.sessionId)

  // The same unknown command from a native-following sender keeps the native path.
  const unknownUser = await roles.handle(
    makeEvent(state, { sender: NORMAL, messageKey: 'm4', command: { name: 'unknowncmd', rawInput: 'y' }, text: '/unknowncmd y' }),
    nextFn,
  )
  assert.deepEqual(unknownUser, { kind: 'native' })
  assert.equal(nextCalls, 3)
  assert.equal(state.sessions.has(sessionKeyFor(SOURCE, 'user')), false)
})

/** Create both role sessions through the router, returning their records. */
async function seedRoleSessions() {
  const config = { commandAccess: 'all', commandAdmins: [ADMIN_LISTED] }
  const host = setup({ config })
  const roles = createClawRoles(host.ctx, host.state.config)
  await roles.handle(makeEvent(host.state, { sender: OWNER, messageKey: 'seed-admin' }), next)
  await roles.handle(makeEvent(host.state, { sender: NORMAL, messageKey: 'seed-user' }), next)
  const identity = createClawIdentity(host.ctx, host.state.config)
  const commands = createClawCommands(host.ctx, host.state.config, { identity, roles })
  return { ...host, roles, identity, commands }
}

test('/status and /whoami report the sender role and preset without touching the other role session', async () => {
  const { ctx, state, commands, roles } = await seedRoleSessions()
  const adminRecord = state.sessions.get(sessionKeyFor(SOURCE, 'admin'))
  const userRecord = state.sessions.get(sessionKeyFor(SOURCE, 'user'))

  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'c1', command: { name: 'status', rawInput: '' } }), nextFn)
  assert.equal(nextCalls, 0)
  const adminStatus = state.replies.at(-1).content
  assert.match(adminStatus, new RegExp(`会话：${adminRecord.sessionId}`))
  assert.match(adminStatus, /角色：管理员 · 预设 claw-admin/)
  assert.match(adminStatus, /模型：opencode-go\/deepseek-v4.1-flash/)
  assert.match(adminStatus, /状态：空闲/)

  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'c2', command: { name: 'status', rawInput: '' } }), nextFn)
  const userStatus = state.replies.at(-1).content
  assert.match(userStatus, new RegExp(`会话：${userRecord.sessionId}`))
  assert.match(userStatus, /角色：普通用户 · 预设 claw-user/)

  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'c3', command: { name: 'whoami', rawInput: '' } }), nextFn)
  assert.match(state.replies.at(-1).content, /角色：管理员（独立会话 · 预设 claw-admin）/)
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'c4', command: { name: 'whoami', rawInput: '' } }), nextFn)
  assert.match(state.replies.at(-1).content, /角色：普通用户（独立会话 · 预设 claw-user）/)
  assert.equal(nextCalls, 0)

  // The same command layer surfaces the role note in /help.
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'c5', command: { name: 'help', rawInput: '' } }), nextFn)
  assert.match(state.replies.at(-1).content, /角色会话（启用角色预设时）：管理员与普通用户各自使用独立会话与 Agent 预设/)
  assert.equal(nextCalls, 0)
})

test('role-scoped /new, /clear and /stop touch only the sender role session', async () => {
  const { state, commands } = await seedRoleSessions()
  const adminKey = sessionKeyFor(SOURCE, 'admin')
  const userKey = sessionKeyFor(SOURCE, 'user')
  const adminBefore = state.sessions.get(adminKey)
  const userBefore = state.sessions.get(userKey)
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  // A normal user's /new resets only the user session, even though both sessions hold home bindings for the chat.
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'n1', command: { name: 'new', rawInput: '' } }), nextFn)
  assert.equal(nextCalls, 0)
  assert.equal(state.resetCalls.length, 1)
  assert.equal(state.resetCalls[0].key, userKey)
  assert.equal(state.resetCalls[0].reason, 'claw-roles:/new')
  assert.match(state.resetCalls[0].options.operationId, /^claw-roles:new:n1$/)
  assert.equal(state.sessions.get(adminKey).generation, 0, 'the admin session must not be reset by a normal user')
  assert.equal(state.sessions.get(userKey).generation, 1)
  assert.match(state.replies.at(-1).content, /已重置普通用户会话/)

  // /clear behaves like /new for the sender's role.
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'n2', command: { name: 'clear', rawInput: '' } }), nextFn)
  assert.equal(state.resetCalls.length, 2)
  assert.equal(state.resetCalls[1].key, adminKey)
  assert.equal(state.sessions.get(adminKey).generation, 1)
  assert.match(state.replies.at(-1).content, /已重置管理员会话/)

  // /stop cancels only the sender's running role agent.
  const adminRecord = state.sessions.get(adminKey)
  const userRecord = state.sessions.get(userKey)
  state.agents.set(adminRecord.sessionId, { session: { id: adminRecord.sessionId }, status: 'running', inbox: { nextTurn: [], nextStep: [] } })
  state.agents.set(userRecord.sessionId, { session: { id: userRecord.sessionId }, status: 'running', inbox: { nextTurn: [], nextStep: [] } })
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'n3', command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.deepEqual(state.stopCalls, [userKey])
  assert.equal(state.agents.get(userRecord.sessionId).status, 'idle')
  assert.equal(state.agents.get(adminRecord.sessionId).status, 'running')
  assert.match(state.replies.at(-1).content, /已停止普通用户会话/)

  // Repeating /stop when nothing runs reports there is nothing to stop.
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'n4', command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.match(state.replies.at(-1).content, /没有正在运行的会话/)
  assert.equal(nextCalls, 0)
  // Silence unused variables kept for readability of the seeded records.
  assert.ok(adminBefore && userBefore)
})

test('role commands honour command permissions and reset first when no role session exists', async () => {
  // Admin-only mode: a normal user is denied /new; the admin passes and gets a "no session yet" reply.
  const config = { commandAccess: 'admins', commandAdmins: [] }
  const { ctx, state } = setup({ config })
  const roles = createClawRoles(ctx, state.config)
  const identity = createClawIdentity(ctx, state.config)
  const commands = createClawCommands(ctx, state.config, { identity, roles })
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'd1', command: { name: 'new', rawInput: '' } }), nextFn)
  assert.equal(state.replies.at(-1).content, '你没有权限执行这个命令。')
  assert.equal(state.resetCalls.length, 0)
  assert.equal(nextCalls, 0)

  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'd2', command: { name: 'new', rawInput: '' } }), nextFn)
  assert.match(state.replies.at(-1).content, /当前还没有管理员会话/)
  assert.equal(state.resetCalls.length, 0)
  assert.equal(nextCalls, 0)

  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'd3', command: { name: 'status', rawInput: '' } }), nextFn)
  assert.match(state.replies.at(-1).content, /当前还没有管理员会话/)
})

test('role passthrough /compact runs on the role agent; missing command or session is explained', async () => {
  const { state, commands } = await seedRoleSessions()
  const adminRecord = state.sessions.get(sessionKeyFor(SOURCE, 'admin'))
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'p1', command: { name: 'compact', rawInput: '' } }), nextFn)
  assert.equal(nextCalls, 0)
  assert.equal(state.executeCalls.length, 1)
  assert.equal(state.executeCalls[0].command, '/compact')
  assert.equal(state.executeCalls[0].agent.session.id, adminRecord.sessionId)
  assert.equal(state.executeCalls[0].hasSignal, true)
  assert.equal(state.replies.at(-1).content, 'Compacted 3 history items (~1200 tokens).')

  // A role without a session cannot run the passthrough command.
  const fresh = setup({ config: {} })
  fresh.state.sessions.delete(sessionKeyFor(SOURCE, 'admin'))
  const freshRoles = createClawRoles(fresh.ctx, fresh.state.config)
  const freshIdentity = createClawIdentity(fresh.ctx, fresh.state.config)
  const freshCommands = createClawCommands(fresh.ctx, fresh.state.config, { identity: freshIdentity, roles: freshRoles })
  await freshCommands.handle(makeEvent(fresh.state, { sender: OWNER, messageKey: 'p2', command: { name: 'compact', rawInput: '' } }), nextFn)
  assert.match(fresh.state.replies.at(-1).content, /当前还没有管理员会话，无法执行 \/compact/)
  assert.equal(fresh.state.executeCalls.length, 0)
})

test('a bot following the native preset keeps native commands and dispatcher routing', async () => {
  const config = { commandAccess: 'all', botAdminPreset: { [SOURCE]: '' }, botUserPreset: { [SOURCE]: '' } }
  const { ctx, state } = setup({ config })
  const roles = createClawRoles(ctx, state.config)
  const identity = createClawIdentity(ctx, state.config)
  const commands = createClawCommands(ctx, state.config, { identity, roles })
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 't1', command: { name: 'new', rawInput: '' } }), nextFn)
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 't2', command: { name: 'status', rawInput: '' } }), nextFn)
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 't3' }), nextFn)
  assert.equal(nextCalls, 3, 'commands and messages fall through to the native path when presets follow the Bots page')
  assert.equal(state.resetCalls.length, 0)
  assert.equal(state.replies.length, 0)
  assert.equal(state.sessions.size, 0)
})

test('role prompt guidance is returned only for role sessions, using the bot dispatch prompt', async () => {
  const { ctx, state, roles } = await seedRoleSessions()
  const adminRecord = state.sessions.get(sessionKeyFor(SOURCE, 'admin'))
  const userRecord = state.sessions.get(sessionKeyFor(SOURCE, 'user'))
  assert.equal(roles.promptFor({ session: { id: adminRecord.sessionId } }), NATIVE_DISPATCH.prompt)
  assert.equal(roles.promptFor({ session: { id: userRecord.sessionId } }), NATIVE_DISPATCH.prompt)
  // A native dispatcher record gets its guidance from the native `im:dispatcher` section, not this one.
  const nativeRecord = { key: sessionKeyFor(SOURCE, 'native'), sessionId: 'im-native-session' }
  state.sessions.set(nativeRecord.key, nativeRecord)
  assert.equal(roles.promptFor({ session: { id: 'im-native-session' } }), '')
  assert.equal(roles.promptFor({ session: { id: 'not-a-hosted-session' } }), '')
  assert.equal(roles.promptFor(undefined), '')
})

test('the Claw final-answer fallback publishes only a completed turn that answered nothing itself', async () => {
  let renderer
  const outputRegister = (registered) => { renderer = registered; return () => { renderer = undefined } }
  const { ctx, state } = setup({ outputRegister })
  const dispose = createClawRoleOutput(ctx)
  assert.equal(renderer.id, ROLE_OUTPUT)
  const sent = []
  const io = { chat: CHAT, send: async content => { sent.push(content); return { status: 'confirmed' } } }
  const activity = { status: 'done', startedAt: 10_000, segments: [{ kind: 'text', text: 'Hello from the role agent.' }] }

  // A completed turn with text and no self answer publishes markdown through io.send.
  const handle = renderer.begin(activity, io)
  await handle.end(activity)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'message')
  // A turn that published through im_reply (an im/stored self message after the turn start) stays silent.
  state.storedListener({ sender: { self: true }, chat: { key: CHAT }, time: 10_500 })
  sent.length = 0
  await handle.end({ ...activity, startedAt: 11_000 })
  assert.equal(sent.length, 0)
  // Non-done turns and turns without assistant text never trigger the fallback.
  await handle.end({ ...activity, status: 'aborted' })
  await handle.end({ ...activity, segments: [{ kind: 'reasoning', text: 'thinking' }] })
  assert.equal(sent.length, 0)
  dispose()
  assert.equal(renderer, undefined)
})


test('a missing configured preset falls back to the role built-in before the native dispatcher', async () => {
  // The bot native preset is `chat`; the configured user preset is a typo. Normal users must stay on the safe built-in
  // `claw-user`, never silently gain the native (possibly `standard`) preset.
  const { ctx, state } = setup({ config: { botUserPreset: { [SOURCE]: 'ghost' } } })
  const roles = createClawRoles(ctx, state.config)
  let nextCalls = 0
  const outcome = await roles.handle(makeEvent(state, { sender: NORMAL, messageKey: 'm1' }), async () => {
    nextCalls += 1
    return { kind: 'native' }
  })
  assert.equal(outcome.by, CLAW_ROLE_BY)
  assert.equal(nextCalls, 0)
  assert.equal(state.sessions.get(sessionKeyFor(SOURCE, 'user')).composition.agentPreset, 'claw-user')
  assert.ok(state.warnings.some(line => line.includes('ghost') && line.includes('claw-user')), 'the fallback is logged')
})

test('a normal user fails closed when neither the configured nor built-in preset is usable', async () => {
  const { ctx, state } = setup({ presets: ['chat'], config: { botUserPreset: { [SOURCE]: 'ghost' } } })
  const roles = createClawRoles(ctx, state.config)
  let nextCalls = 0
  const outcome = await roles.handle(makeEvent(state, { sender: NORMAL, messageKey: 'm1' }), async () => {
    nextCalls += 1
    return { kind: 'native' }
  })
  assert.equal(outcome.by, CLAW_ROLE_BY)
  assert.equal(nextCalls, 0, 'a normal user must not fall back to the native preset when the user preset is unusable')
  assert.equal(state.sessions.size, 0)
  assert.equal(state.deliveries.length, 0)
  assert.match(state.replies.at(-1).content, /无法加载普通用户的 Agent 预设（ghost 不可用）/)
  assert.match(state.replies.at(-1).content, /以免回退到管理员预设/)

  // `botUserPreset: ''` is the explicit follow-native choice and still takes the native path, even when claw-user is
  // not installed: only a missing *configured* preset is treated as an unavailable role preset.
  const following = setup({ presets: ['chat'], config: { botUserPreset: { [SOURCE]: '' } } })
  const followingRoles = createClawRoles(following.ctx, following.state.config)
  let followNext = 0
  await followingRoles.handle(makeEvent(following.state, { sender: NORMAL, messageKey: 'm2' }), async () => {
    followNext += 1
    return { kind: 'native' }
  })
  assert.equal(followNext, 1)
})

test('a delivery failure fails closed instead of falling back to native; only an admin pre-delivery failure falls back', async () => {
  const { ctx, state } = setup({})
  const roles = createClawRoles(ctx, state.config)
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  const failingUser = makeEvent(state, { sender: NORMAL, messageKey: 'm1' })
  failingUser.deliver = async () => { throw new Error('store unavailable') }
  const userOutcome = await roles.handle(failingUser, nextFn)
  assert.equal(userOutcome.by, CLAW_ROLE_BY)
  assert.equal(nextCalls, 0, 'a failed role delivery must not be duplicated into the native session')
  assert.match(state.replies.at(-1).content, /角色会话投递失败/)

  // An admin delivery failure is also not duplicated into the native session.
  const failingAdmin = makeEvent(state, { sender: OWNER, messageKey: 'm2' })
  failingAdmin.deliver = async () => { throw new Error('store unavailable') }
  const adminOutcome = await roles.handle(failingAdmin, nextFn)
  assert.equal(adminOutcome.by, CLAW_ROLE_BY)
  assert.equal(nextCalls, 0)

  // Pre-delivery failure for an admin (no pending intent yet) may still fall back to native safely.
  const originalEnsure = ctx.im.sessions.ensure
  ctx.im.sessions.ensure = async () => { throw new Error('cannot create role session') }
  const preDelivery = await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm3' }), nextFn)
  ctx.im.sessions.ensure = originalEnsure
  assert.deepEqual(preDelivery, { kind: 'native' })
  assert.equal(nextCalls, 1)
})

test('a native-following sender is scoped to the native session when the chat also has role sessions', async () => {
  const config = { botAdminPreset: { [SOURCE]: 'claw-admin' }, botUserPreset: { [SOURCE]: '' } }
  const nativeKey = sessionKeyFor(SOURCE, 'native')
  const adminKey = sessionKeyFor(SOURCE, 'admin')
  const nativeAgent = { session: { id: 'im-native-1', header: { id: 'im-native-1' } }, status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  const { ctx, state } = setup({
    config,
    records: {
      [nativeKey]: {
        key: nativeKey, owner: 'dispatcher', output: 'none', composition: { ...NATIVE_DISPATCH },
        bindings: [{ chat: CHAT, writable: true, home: true }], sessionId: 'im-native-1', generation: 0,
        createdAt: 1, lastActiveAt: 2,
      },
    },
    agents: { 'im-native-1': nativeAgent },
  })
  const roles = createClawRoles(ctx, state.config)
  await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'seed-admin' }), next)
  const adminRecord = state.sessions.get(adminKey)
  const adminAgent = { session: { id: adminRecord.sessionId, header: { id: adminRecord.sessionId } }, status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  state.agents.set(adminRecord.sessionId, adminAgent)
  const identity = createClawIdentity(ctx, state.config)
  const commands = createClawCommands(ctx, state.config, { identity, roles })
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  // Normal user follows native; /stop must cancel the native agent only, never the admin role agent.
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 's1', command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.equal(nextCalls, 0)
  assert.deepEqual(state.stopCalls, [nativeKey])
  assert.equal(nativeAgent.status, 'idle')
  assert.equal(adminAgent.status, 'running')
  assert.match(state.replies.at(-1).content, /已停止默认会话/)

  // /status reports the native session, not the admin role session (which would leak the admin session id).
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 's2', command: { name: 'status', rawInput: '' } }), nextFn)
  assert.equal(nextCalls, 0)
  assert.match(state.replies.at(-1).content, /会话：im-native-1/)
  assert.match(state.replies.at(-1).content, /角色：默认 · 预设 chat/)
  assert.doesNotMatch(state.replies.at(-1).content, new RegExp(adminRecord.sessionId))

  // /new resets the native session only.
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 's3', command: { name: 'new', rawInput: '' } }), nextFn)
  assert.equal(state.resetCalls.length, 1)
  assert.equal(state.resetCalls[0].key, nativeKey)
  assert.equal(state.sessions.get(adminKey).generation, adminRecord.generation)

  // /compact runs against the native agent only (the native session was reset above, so compare with its current id).
  const nativeNow = state.sessions.get(nativeKey).sessionId
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 's4', command: { name: 'compact', rawInput: '' } }), nextFn)
  assert.equal(state.executeCalls.length, 1)
  assert.equal(state.executeCalls[0].agent.session.id, nativeNow)
  assert.notEqual(state.executeCalls[0].agent.session.id, adminRecord.sessionId)

  // The routed admin's /stop still targets the admin role agent only.
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 's5', command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.equal(adminAgent.status, 'idle')
  assert.equal(nativeAgent.status, 'idle')
  assert.ok(state.stopCalls.includes(adminKey))
  assert.equal(nextCalls, 0)
})

test('native allow=admins is mirrored before redirecting a native-following sender', async () => {
  const config = { botAdminPreset: { [SOURCE]: 'claw-admin' }, botUserPreset: { [SOURCE]: '' } }
  const { ctx, state } = setup({ config, nativeRow: { allow: 'admins', admins: [OWNER] } })
  const roles = createClawRoles(ctx, state.config)
  await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'seed-admin' }), next)
  const adminRecord = state.sessions.get(sessionKeyFor(SOURCE, 'admin'))
  const adminAgent = { session: { id: adminRecord.sessionId, header: { id: adminRecord.sessionId } }, status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  state.agents.set(adminRecord.sessionId, adminAgent)
  const identity = createClawIdentity(ctx, state.config)
  const commands = createClawCommands(ctx, state.config, { identity, roles })
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }
  // The normal user is allowed by Claw's default gate but denied by the native row; forwarding lets the native plugin
  // deny the command without stopping anything, rather than bypassing its authority.
  await commands.handle(makeEvent(state, { sender: NORMAL, messageKey: 'a1', command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.equal(nextCalls, 1)
  assert.deepEqual(state.stopCalls, [])
  assert.equal(adminAgent.status, 'running')
})

test('role /new, /status and passthrough commands require the role session home chat; /stop works from any bound chat', async () => {
  const { state, commands } = await seedRoleSessions()
  const adminKey = sessionKeyFor(SOURCE, 'admin')
  const adminRecord = state.sessions.get(adminKey)
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  // The test commands instance already holds its own role router; append the second chat binding to the admin role
  // record (the same shape bindingsWith produces for a routed message from CHAT2) without changing its home.
  state.sessions.set(adminKey, {
    ...adminRecord,
    bindings: [...adminRecord.bindings, { chat: CHAT2, writable: true }],
  })
  const adminAgent = { session: { id: adminRecord.sessionId, header: { id: adminRecord.sessionId } }, status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  state.agents.set(adminRecord.sessionId, adminAgent)

  // Non-home chat: /new, /status and /compact are refused; nothing is reset or executed.
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'h1', chatKey: CHAT2, command: { name: 'new', rawInput: '' } }), nextFn)
  assert.equal(nextCalls, 0)
  assert.equal(state.resetCalls.length, 0)
  assert.equal(state.sessions.get(adminKey).generation, adminRecord.generation)
  assert.match(state.replies.at(-1).content, /不是管理员会话的主会话，无法重置/)

  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'h2', chatKey: CHAT2, command: { name: 'status', rawInput: '' } }), nextFn)
  assert.match(state.replies.at(-1).content, /不是管理员会话的主会话；请在主会话查看 \/status/)

  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'h3', chatKey: CHAT2, command: { name: 'compact', rawInput: '' } }), nextFn)
  assert.equal(state.executeCalls.length, 0)
  assert.match(state.replies.at(-1).content, /不是管理员会话的主会话，无法在此执行 \/compact/)

  // /stop is allowed from any bound chat (native `/stop` also targets any chat-bound record).
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'h4', chatKey: CHAT2, command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.equal(adminAgent.status, 'idle')
  assert.deepEqual(state.stopCalls, [adminKey])

  // Home chat: /new resets the admin session as usual.
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'h5', chatKey: CHAT, command: { name: 'new', rawInput: '' } }), nextFn)
  assert.equal(state.resetCalls.length, 1)
  assert.equal(state.resetCalls[0].key, adminKey)
  assert.equal(state.sessions.get(adminKey).generation, adminRecord.generation + 1)
  assert.equal(nextCalls, 0)
})

test('role command redeliveries replay the recorded reply without re-running side effects', async () => {
  const { state, commands } = await seedRoleSessions()
  const adminRecord = state.sessions.get(sessionKeyFor(SOURCE, 'admin'))
  const adminAgent = { session: { id: adminRecord.sessionId, header: { id: adminRecord.sessionId } }, status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  state.agents.set(adminRecord.sessionId, adminAgent)
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  // First /compact executes once; a redelivery of the same message key replays the reply and does not execute again.
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'r1', command: { name: 'compact', rawInput: '' } }), nextFn)
  assert.equal(state.executeCalls.length, 1)
  const firstReply = state.replies.at(-1).content
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'r1', command: { name: 'compact', rawInput: '' } }), nextFn)
  assert.equal(state.executeCalls.length, 1)
  assert.equal(state.replies.at(-1).content, firstReply)

  // First /stop cancels the admin agent; a redelivery must not stop a later running turn.
  adminAgent.status = 'running'
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'r2', command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.equal(adminAgent.status, 'idle')
  const stopCalls = state.stopCalls.length
  adminAgent.status = 'running' // a later turn started
  await commands.handle(makeEvent(state, { sender: OWNER, messageKey: 'r2', command: { name: 'stop', rawInput: '' } }), nextFn)
  assert.equal(state.stopCalls.length, stopCalls)
  assert.equal(adminAgent.status, 'running', 'the redelivered /stop must not cancel the later turn')
  assert.equal(nextCalls, 0)
})


test('returning from a follow-native period with native activity resets the old role session once', async () => {
  const config = { botAdminPreset: { [SOURCE]: 'claw-admin' } }
  const { ctx, state } = setup({ config })
  const roles = createClawRoles(ctx, state.config)
  let nextCalls = 0
  const nextFn = async () => { nextCalls += 1; return { kind: 'native' } }

  await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm1' }), nextFn)
  const adminKey = sessionKeyFor(SOURCE, 'admin')
  assert.equal(state.sessions.get(adminKey).generation, 0)

  // The operator switches the admin role to follow the Bots-page preset; a message goes to the native session while
  // the role session sits idle.
  config.botAdminPreset = { [SOURCE]: '' }
  await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm2' }), nextFn)
  assert.equal(nextCalls, 1)

  // Switching back must not resume the pre-switch role context (two conversations would be mixed): the next routed
  // message resets the role session once, then reuses the fresh one.
  config.botAdminPreset = { [SOURCE]: 'claw-admin' }
  const resumed = await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm3' }), nextFn)
  assert.equal(resumed.by, CLAW_ROLE_BY)
  assert.equal(nextCalls, 1)
  assert.equal(state.resetCalls.length, 1)
  assert.equal(state.resetCalls[0].key, adminKey)
  assert.equal(state.resetCalls[0].reason, ROLE_RESUME_REASON)
  assert.equal(state.sessions.get(adminKey).generation, 1)
  const firstAfterResume = state.sessions.get(adminKey).sessionId
  assert.equal(state.deliveries.at(-1).sessionId, firstAfterResume)

  await roles.handle(makeEvent(state, { sender: OWNER, messageKey: 'm4' }), nextFn)
  assert.equal(state.resetCalls.length, 1, 'the follow-native marker was consumed; later messages reuse the fresh session')
  assert.equal(state.sessions.get(adminKey).sessionId, firstAfterResume)
})
