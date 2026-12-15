/** Chat commands and permissions: extension commands, gating and forwarding allowed native commands. */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  CLAW_COMMAND_BY, DENIED_REPLY, createClawCommands,
} from '../packages/dsh-channel-claw/commands.js'

const SOURCE_ID = 'im-connector:bot-1'
const DISPATCH = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }

/** A fake `llm` service advertising the given levels for the dispatcher route. */
function fakeLlm(ids = ['low', 'high', 'max']) {
  return {
    resolveModelInfo: async (provider, model) => ({
      provider, model, name: model, reasoning: { efforts: ids.map(id => ({ id, name: id.toUpperCase() })) },
    }),
  }
}

/**
 * Build a fake host around `createClawCommands`.
 *
 * `nativeConfig` is the raw config of the fake `im-session-commands` row (read for passthrough names); `clawConfig`
 * is the initial config of the fake `dsh-channel-claw` row, mutated in place by `configEditor.edit` so a following
 * `/effort` call sees what the previous one wrote (like the real profile patch).
 */
function setup({
  config = {},
  botRecord,
  nativeConfig,
  llm,
  sessions = {},
  agents,
  tokenMeter,
  sessionStore,
  roles,
  contextWindow,
  botId = 'bot-1',
  owner,
} = {}) {
  const replies = []
  const edits = []
  const warnings = []
  const nativeEntry = { options: { id: 'im-session-commands', config: nativeConfig } }
  const clawEntry = { options: { id: 'dsh-channel-claw', config: {} } }
  const configEditor = {
    entries: () => [nativeConfig === undefined ? undefined : nativeEntry, clawEntry].filter(Boolean),
    edit: async (entry, change) => {
      const next = change(entry.options.config ?? {}, {})
      entry.options.config = next
      edits.push(next)
    },
  }
  const record = botRecord ?? {
    label: '测试机器人',
    ...(owner === undefined ? {} : { owner }),
    access: { dispatch: DISPATCH },
  }
  const services = {
    imConnector: { get: id => (id === botId ? record : undefined) },
    configEditor,
    ...(llm === undefined ? {} : { llm }),
    ...(tokenMeter === undefined ? {} : { tokenMeter }),
    ...(sessionStore === undefined ? {} : { sessions: sessionStore }),
  }
  const ctx = {
    get(name) { return services[name] },
    im: { sessions: { get: key => sessions[key] } },
    agents: { get: id => agents?.[id] },
    logger: { info() {}, warn: (...args) => warnings.push(args.join(' ')) },
  }
  const handler = createClawCommands(ctx, config, { roles })
  return { handler, replies, edits, warnings, clawEntry, nativeEntry }
}

/** Build one addressed (or not) message event; `next()` records that the native plugin would see it. */
function makeEvent({
  name,
  rawInput = '',
  sender = 'user-1',
  addressed = true,
  thread,
  chat = { key: 'weixin:bot-1|user-1', bot: 'weixin:app-1', ref: { id: 'user-1', type: 'direct' }, source: SOURCE_ID },
  platform = 'weixin',
} = {}) {
  const replies = []
  const message = {
    key: `${chat.key}|${name ?? 'text'}`,
    seq: 1,
    chat,
    ...(thread === undefined ? {} : { thread: { id: thread } }),
    sender: { id: sender, self: false },
    content: null,
    text: name === undefined ? 'hello' : `/${name}${rawInput}`,
    mentions: { self: true, all: false, users: [] },
    addressed,
    ...(name === undefined ? {} : { command: { name, rawInput } }),
    time: Date.now(),
    via: 'platform',
  }
  const event = {
    message,
    source: { id: SOURCE_ID, bot: 'weixin:app-1' },
    bot: { platform, selfId: 'app-1' },
    reply: async (content, options) => { replies.push({ content, options }); return { status: 'confirmed' } },
    send: async () => ({ status: 'confirmed' }),
    deliver: async () => {},
  }
  return { event, replies }
}

/** Run one command through the handler and return its outcome and whether `next()` was reached. */
async function run(handler, event) {
  let nextCalled = 0
  const outcome = await handler.handle(event, async () => { nextCalled += 1; return { kind: 'ignored' } })
  return { outcome, nextCalled }
}

test('/whoami reports sender, chat, bot identity and the current permission mode', async () => {
  const { handler } = setup({ config: { commandAccess: 'admins', commandAdmins: [] }, owner: 'owner-1' })
  const { event, replies } = makeEvent({ name: 'whoami', sender: 'user-1' })
  const { outcome, nextCalled } = await run(handler, event)
  assert.deepEqual(outcome, { kind: 'handled', by: CLAW_COMMAND_BY })
  assert.equal(nextCalled, 0)
  assert.equal(replies.length, 1)
  const text = replies[0].content
  assert.match(text, /发送者：user-1/)
  assert.match(text, /聊天：weixin:bot-1\|user-1（私聊）/)
  assert.match(text, /机器人：weixin · 测试机器人（bot-1）/)
  assert.match(text, /命令权限：仅管理员与机器人所有者；你不是管理员/)
  assert.equal(replies[0].options.operationId, `${CLAW_COMMAND_BY}:reply:${event.message.key}`)
})

test('/whoami recognises the bot owner and configured admins', async () => {
  const { handler } = setup({ config: { commandAccess: 'admins', commandAdmins: ['weixin:user-2'] }, owner: 'owner-1' })
  const ownerEvent = makeEvent({ name: 'whoami', sender: 'owner-1' })
  await run(handler, ownerEvent.event)
  assert.match(ownerEvent.replies[0].content, /你是管理员\/所有者/)

  const adminEvent = makeEvent({ name: 'whoami', sender: 'user-2' })
  await run(handler, adminEvent.event)
  assert.match(adminEvent.replies[0].content, /你是管理员\/所有者/)
})

test('/help lists the native built-ins, Claw commands and permission marks; /status and /help are never restricted', async () => {
  const { handler } = setup({ config: { commandAccess: 'admins', commandAdmins: [], commandRules: { compact: 'all' } } })
  const help = makeEvent({ name: 'help', sender: 'user-1' })
  const result = await run(handler, help.event)
  assert.deepEqual(result.outcome, { kind: 'handled', by: CLAW_COMMAND_BY })
  const text = help.replies[0].content
  for (const expected of ['/stop — 停止当前聊天中正在运行的会话（需管理员）', '/new — 重置会话，开始新的上下文（需管理员）', '/whoami — 查看发送者 ID', '/context — 查看上下文窗口用量', '/effort — 查看当前机器人的模型与思考强度', '/compact — 压缩当前会话历史', '/effort <级别> — 设置当前机器人的思考强度（需管理员）', '命令权限：仅管理员与机器人所有者']) {
    assert.ok(text.includes(expected), `help should include: ${expected}`)
  }
  // `/status` is native read-only: passes straight through even in admins mode.
  const status = makeEvent({ name: 'status', sender: 'user-1' })
  assert.equal((await run(handler, status.event)).nextCalled, 1)

  // A per-command rule of `all` removes the admin mark for `/compact`.
  assert.ok(!text.includes('/compact — 压缩当前会话历史（需管理员）'))
})

test('default policy forwards native privileged commands unchanged and ignores non-commands', async () => {
  const { handler } = setup({ config: {} })
  for (const name of ['stop', 'clear', 'new', 'compact']) {
    const { event } = makeEvent({ name, sender: 'user-1' })
    const result = await run(handler, event)
    assert.equal(result.nextCalled, 1, `/${name} should reach the native plugin under access=all`)
    assert.deepEqual(result.outcome, { kind: 'ignored' })
  }
  const unknown = makeEvent({ name: 'goal', sender: 'user-1' })
  assert.equal((await run(handler, unknown.event)).nextCalled, 1)
  const plain = makeEvent({ sender: 'user-1' })
  assert.equal((await run(handler, plain.event)).nextCalled, 1)
  const unaddressed = makeEvent({ name: 'stop', sender: 'user-1', addressed: false })
  assert.equal((await run(handler, unaddressed.event)).nextCalled, 1)
})

test('admins mode denies privileged commands before they reach the native plugin, and allows them for admins', async () => {
  const { handler, replies } = setup({ config: { commandAccess: 'admins', commandAdmins: ['user-9'] } })
  for (const name of ['stop', 'clear', 'new', 'compact']) {
    const denied = makeEvent({ name, sender: 'user-1' })
    const result = await run(handler, denied.event)
    assert.equal(result.nextCalled, 0, `/${name} must not reach the native plugin for a non-admin`)
    assert.deepEqual(result.outcome, { kind: 'handled', by: CLAW_COMMAND_BY })
    assert.equal(denied.replies[0].content, DENIED_REPLY)
  }
  assert.equal(replies.length, 0, 'the handler has no shared reply buffer; replies belong to events')
  // An admin reaches the native plugin.
  for (const name of ['stop', 'clear', 'new', 'compact']) {
    const allowed = makeEvent({ name, sender: 'user-9' })
    assert.equal((await run(handler, allowed.event)).nextCalled, 1, `/${name} should pass for an admin`)
  }
})

test('admin matching accepts bare id, platform:id, satori bot id and connector bot id', async () => {
  const cases = [
    ['user-1'],
    ['weixin:user-1'],
    ['weixin:app-1|user-1'],
    ['bot-1|user-1'],
  ]
  for (const admins of cases) {
    const { handler } = setup({ config: { commandAccess: 'admins', commandAdmins: admins } })
    const { event } = makeEvent({ name: 'stop', sender: 'user-1' })
    assert.equal((await run(handler, event)).nextCalled, 1, `admin entry ${admins[0]} should match`)
  }
  // A different platform's `platform:id` entry does not match.
  const other = setup({ config: { commandAccess: 'admins', commandAdmins: ['lark:user-1'] } })
  const denied = makeEvent({ name: 'stop', sender: 'user-1' })
  assert.equal((await run(other.handler, denied.event)).nextCalled, 0)
})

test('per-command rules override the global mode in both directions', async () => {
  // Global admins, but `/compact` is open to everyone and `/effort` set stays admin-only by default.
  const open = setup({ config: { commandAccess: 'admins', commandAdmins: [], commandRules: { compact: 'all' } } })
  const compact = makeEvent({ name: 'compact', sender: 'user-1' })
  assert.equal((await run(open.handler, compact.event)).nextCalled, 1)
  const stop = makeEvent({ name: 'stop', sender: 'user-1' })
  assert.equal((await run(open.handler, stop.event)).nextCalled, 0)

  // Global all, but `/stop` is admin-only; `/new` remains open.
  const strict = setup({ config: { commandAccess: 'all', commandAdmins: ['user-9'], commandRules: { stop: 'admins' } } })
  const stopOpen = makeEvent({ name: 'stop', sender: 'user-1' })
  assert.equal((await run(strict.handler, stopOpen.event)).nextCalled, 0)
  const newOpen = makeEvent({ name: 'new', sender: 'user-1' })
  assert.equal((await run(strict.handler, newOpen.event)).nextCalled, 1)
})

test('passthrough names configured on the native row are gated too; defaults to compact', async () => {
  const native = setup({ config: { commandAccess: 'admins', commandAdmins: [] }, nativeConfig: { passthrough: ['compact', 'goal'] } })
  const goal = makeEvent({ name: 'goal', sender: 'user-1' })
  const result = await run(native.handler, goal.event)
  assert.equal(result.nextCalled, 0)
  assert.equal(goal.replies[0].content, DENIED_REPLY)

  // Without a readable native row only `/compact` is guarded; `/goal` is not ours and flows through.
  const plain = setup({ config: { commandAccess: 'admins', commandAdmins: [] } })
  const goalPlain = makeEvent({ name: 'goal', sender: 'user-1' })
  assert.equal((await run(plain.handler, goalPlain.event)).nextCalled, 1)
})

test('/effort view reports the route, override and advertised levels without requiring admin', async () => {
  const { handler } = setup({
    config: { commandAccess: 'admins', commandAdmins: [], botEffort: { [SOURCE_ID]: 'high' } },
    llm: fakeLlm(),
  })
  const { event, replies } = makeEvent({ name: 'effort', sender: 'user-1' })
  const result = await run(handler, event)
  assert.equal(result.nextCalled, 0)
  assert.deepEqual(result.outcome, { kind: 'handled', by: CLAW_COMMAND_BY })
  const text = replies[0].content
  assert.match(text, /模型：opencode-go\/deepseek-v4.1-flash/)
  assert.match(text, /思考强度：high（已覆盖）/)
  assert.match(text, /可用级别：low \/ high \/ max/)
})

test('/effort set validates the level, persists the volatile map through configEditor and respects permissions', async () => {
  const allowed = setup({
    config: { commandAccess: 'admins', commandAdmins: ['user-9'], botEffort: {} },
    llm: fakeLlm(),
  })
  // Non-admin cannot set, but can still view.
  const denied = makeEvent({ name: 'effort', rawInput: 'high', sender: 'user-1' })
  await run(allowed.handler, denied.event)
  assert.equal(denied.replies[0].content, DENIED_REPLY)
  assert.equal(allowed.edits.length, 0)

  // Admin sets a valid level: one config-editor edit carries the new botEffort map.
  const set = makeEvent({ name: 'effort', rawInput: 'HIGH', sender: 'user-9' })
  await run(allowed.handler, set.event)
  assert.match(set.replies[0].content, /已设置思考强度：high（立即生效）/)
  assert.deepEqual(allowed.edits, [{ botEffort: { [SOURCE_ID]: 'high' } }])

  // An unsupported level is refused before any write.
  const bad = makeEvent({ name: 'effort', rawInput: 'ultra', sender: 'user-9' })
  await run(allowed.handler, bad.event)
  assert.match(bad.replies[0].content, /不支持的思考强度：ultra。可用：low \/ high \/ max/)
  assert.equal(allowed.edits.length, 1)

  // `/effort default` removes this bot's override; the previous value was already written by the fake editor, so it
  // is present in the stored map first to mirror a real second call.
  const clear = setup({
    config: { botEffort: { [SOURCE_ID]: 'high', 'im-connector:bot-2': 'low' } },
    llm: fakeLlm(),
  })
  clear.clawEntry.options.config = { botEffort: { [SOURCE_ID]: 'high', 'im-connector:bot-2': 'low' } }
  const cleared = makeEvent({ name: 'effort', rawInput: 'default', sender: 'user-1' })
  await run(clear.handler, cleared.event)
  assert.match(cleared.replies[0].content, /已恢复默认思考强度/)
  assert.deepEqual(clear.edits, [{ botEffort: { 'im-connector:bot-2': 'low' } }])
})

test('/effort reports a missing dispatcher and a missing config editor honestly', async () => {
  // No dispatcher on the connector record and no hosted session record to fall back to.
  const { handler } = setup({ botRecord: { label: '无 Agent 机器人', access: {} }, llm: fakeLlm() })
  const view = makeEvent({ name: 'effort', sender: 'user-1' })
  await run(handler, view.event)
  assert.match(view.replies[0].content, /尚未配置回答 Agent（dispatcher）/)

  // Dispatcher resolved from the hosted session composition (no connector service), but no config editor available.
  const sessions = { [`im:dispatcher:${SOURCE_ID}`]: { composition: DISPATCH } }
  const ctx = {
    get(name) { return name === 'llm' ? fakeLlm() : undefined },
    im: { sessions: { get: key => sessions[key] } },
    logger: { info() {}, warn() {} },
  }
  const direct = createClawCommands(ctx, { botEffort: {} })
  const set = makeEvent({ name: 'effort', rawInput: 'high', sender: 'user-1' })
  await direct.handle(set.event, async () => ({ kind: 'ignored' }))
  assert.match(set.replies[0].content, /无法从聊天写入配置/)
})

test('a native read-only passthrough still works when Claw commands are mounted', async () => {
  const { handler } = setup({ config: { commandAccess: 'all' } })
  const status = makeEvent({ name: 'status', sender: 'user-1' })
  const result = await run(handler, status.event)
  assert.equal(result.nextCalled, 1)
  assert.equal(status.replies.length, 0, 'our layer does not answer /status itself')
})

/** Fake token meter with provider pressure/window and a measured surface (`undefined` fields explicitly mean absent). */
function fakeTokenMeter(options = {}) {
  const { nodes = [], totalTokens = 1600, surfaceTokens = 1300, baselineKind = 'usage' } = options
  const pressureTokens = 'pressureTokens' in options ? options.pressureTokens : 1600
  const contextWindow = 'contextWindow' in options ? options.contextWindow : 128000
  return {
    contextPressure: () => ({
      ...(pressureTokens === undefined ? {} : { pressureTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }),
    measure: () => ({
      nodes,
      totalTokens,
      surfaceTokens,
      baseline: { kind: baselineKind },
    }),
  }
}

const NATIVE_KEY = `im:dispatcher:${SOURCE_ID}`
const ADMIN_KEY = `im:dispatcher:${SOURCE_ID}:admin`
const HOME_BINDING = [{ chat: 'weixin:bot-1|user-1', home: true }]

test('/context reports the native session context, window usage and compactable idle figure (read-only)', async () => {
  const session = { id: 'sess-native', header: { id: 'sess-native' } }
  const nodes = [{ seq: 1, tokens: 200 }, { seq: 2, tokens: 800 }, { seq: 3, tokens: 300 }]
  const { handler } = setup({
    config: { idleMs: 30 * 60 * 1000, minTokens: 8000, commandAccess: 'admins', commandAdmins: [] },
    sessions: {
      [NATIVE_KEY]: {
        key: NATIVE_KEY,
        sessionId: 'sess-native',
        composition: { provider: DISPATCH.provider, model: DISPATCH.model, agentPreset: 'chat' },
        bindings: HOME_BINDING,
      },
    },
    agents: { 'sess-native': { session } },
    tokenMeter: fakeTokenMeter({ nodes }),
  })
  const { event, replies } = makeEvent({ name: 'context', sender: 'user-1' })
  const { outcome, nextCalled } = await run(handler, event)
  assert.deepEqual(outcome, { kind: 'handled', by: CLAW_COMMAND_BY })
  assert.equal(nextCalled, 0)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].options.operationId, `${CLAW_COMMAND_BY}:reply:${event.message.key}`)
  const text = replies[0].content
  assert.match(text, /^会话：sess-native$/m)
  assert.match(text, /^角色：默认 · 预设 chat$/m)
  assert.match(text, /^模型：opencode-go\/deepseek-v4\.1-flash$/m)
  assert.match(text, /^上下文：1,600 \/ 128,000 tokens（1\.3%，剩余 126,400）$/m)
  assert.match(text, /^消息节点：3 条 · 1,300 tokens$/m)
  assert.match(text, /^空闲压缩：可压缩 1,000 tokens，阈值 8,000 tokens，静默 30 分钟后触发（暂不触发）$/m)

  const usage = makeEvent({ name: 'context', rawInput: ' extra' })
  assert.equal((await run(handler, usage.event)).nextCalled, 0)
  assert.equal(usage.replies.at(-1).content, '用法：/context')
})

test('/context follows the sender role session and keeps native-following senders on the native session', async () => {
  let routed = true
  const roles = {
    describeRole: async () => ({
      routed,
      role: 'admin',
      roleLabel: '管理员',
      sourceId: SOURCE_ID,
      key: routed ? ADMIN_KEY : NATIVE_KEY,
      preset: routed ? 'claw-admin' : 'chat',
      nativePreset: 'chat',
    }),
    nativeRouteFor: route => ({
      ...route,
      role: 'native',
      roleLabel: '默认',
      key: NATIVE_KEY,
      routed: true,
      unavailable: false,
      preset: route.nativePreset,
    }),
    hasRoleSessionsForChat: async () => true,
  }
  const adminSession = { id: 'sess-admin', header: { id: 'sess-admin' } }
  const nativeSession = { id: 'sess-native', header: { id: 'sess-native' } }
  const { handler } = setup({
    sessions: {
      [ADMIN_KEY]: { key: ADMIN_KEY, sessionId: 'sess-admin', composition: { provider: DISPATCH.provider, model: DISPATCH.model, agentPreset: 'claw-admin' }, bindings: HOME_BINDING },
      [NATIVE_KEY]: { key: NATIVE_KEY, sessionId: 'sess-native', composition: { provider: DISPATCH.provider, model: DISPATCH.model, agentPreset: 'chat' }, bindings: HOME_BINDING },
    },
    agents: {
      'sess-admin': { session: adminSession },
      'sess-native': { session: nativeSession },
    },
    tokenMeter: fakeTokenMeter({ nodes: [{ seq: 1, tokens: 900 }, { seq: 2, tokens: 400 }] }),
    roles,
  })

  const adminEvent = makeEvent({ name: 'context' })
  await run(handler, adminEvent.event)
  assert.match(adminEvent.replies[0].content, /^会话：sess-admin$/m)
  assert.match(adminEvent.replies[0].content, /^角色：管理员 · 预设 claw-admin$/m)

  routed = false
  const nativeEvent = makeEvent({ name: 'context' })
  await run(handler, nativeEvent.event)
  assert.match(nativeEvent.replies[0].content, /^会话：sess-native$/m)
  assert.match(nativeEvent.replies[0].content, /^角色：默认 · 预设 chat$/m)
})

test('/context explains missing sessions, home-chat scoping and a missing token meter', async () => {
  const missing = setup({})
  const missingEvent = makeEvent({ name: 'context' })
  await run(missing.handler, missingEvent.event)
  assert.equal(missingEvent.replies[0].content, '当前还没有默认会话；发送一条消息后会自动创建。')

  const otherChat = setup({
    sessions: {
      [NATIVE_KEY]: { key: NATIVE_KEY, sessionId: 'sess-native', composition: { provider: DISPATCH.provider, model: DISPATCH.model }, bindings: [{ chat: 'weixin:bot-1|other', home: true }] },
    },
  })
  const otherEvent = makeEvent({ name: 'context' })
  await run(otherChat.handler, otherEvent.event)
  assert.equal(otherEvent.replies[0].content, '当前聊天还没有绑定默认会话。')

  const notHome = setup({
    sessions: {
      [NATIVE_KEY]: { key: NATIVE_KEY, sessionId: 'sess-native', composition: { provider: DISPATCH.provider, model: DISPATCH.model }, bindings: [{ chat: 'weixin:bot-1|user-1', home: false }] },
    },
  })
  const notHomeEvent = makeEvent({ name: 'context' })
  await run(notHome.handler, notHomeEvent.event)
  assert.equal(notHomeEvent.replies[0].content, '当前聊天不是默认会话的主会话；请在主会话查看 /context。')

  const noMeter = setup({
    sessions: {
      [NATIVE_KEY]: { key: NATIVE_KEY, sessionId: 'sess-native', composition: { provider: DISPATCH.provider, model: DISPATCH.model, agentPreset: 'chat' }, bindings: HOME_BINDING },
    },
    agents: { 'sess-native': { session: { id: 'sess-native', header: { id: 'sess-native' } } } },
  })
  const noMeterEvent = makeEvent({ name: 'context' })
  await run(noMeter.handler, noMeterEvent.event)
  assert.match(noMeterEvent.replies[0].content, /^上下文：当前部署未提供 token meter，无法读取上下文用量。$/m)

  // A cold session that is not live can still be read through the optional sessions store.
  const cold = setup({
    sessions: {
      [NATIVE_KEY]: { key: NATIVE_KEY, sessionId: 'sess-cold', composition: { provider: DISPATCH.provider, model: DISPATCH.model }, bindings: HOME_BINDING },
    },
    sessionStore: { get: id => (id === 'sess-cold' ? { id: 'sess-cold', header: { id: 'sess-cold' } } : undefined) },
    tokenMeter: fakeTokenMeter({ pressureTokens: undefined, contextWindow: undefined, nodes: [], totalTokens: 0, surfaceTokens: 0, baselineKind: 'none' }),
  })
  const coldEvent = makeEvent({ name: 'context' })
  await run(cold.handler, coldEvent.event)
  assert.match(coldEvent.replies[0].content, /^上下文：暂无用量记录（尚无模型请求）$/m)
})
