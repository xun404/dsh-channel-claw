/**
 * The Weixin answer route and renderer: messages are claimed by a dispatcher session whose output publishes the final
 * answer, and a turn that already sent something publishes nothing twice.
 *
 * Test design: the listener is a pure function of `ctx.im` events, so the fake host mirrors only the slice the module
 * touches (`sessions`, `outputs`, `history`, `on`) and records every mutation. No dispatcher, agent or network is
 * involved: the contract under test is the session record written on claim and the publish/skip decision at turn end.
 * The grace-window edge is covered through the `im/stored` listener instead of sleeping, so the suite stays fast
 * and deterministic; an integration that needs the real event order belongs in a live profile check.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { registerWeixinAnswer, WEIXIN_ANSWER_OUTPUT } from '../packages/im-connector-weixin/src/index.js'

/** One dispatcher configuration. */
const dispatch = {
  agentPreset: 'chat',
  cwd: '/home/linux/workspace/sheep-claw',
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  delivery: 'steer',
  prompt: 'answer',
}

/**
 * A fake host with the slice of `ctx.im` the module uses.
 *
 * `deliver` is recorded on the returned event rather than on the host so each test can assert exactly what one
 * message delivered. `deliveredTo` is backed by a Set that tests flip to simulate a retried dispatch.
 */
function setup() {
  const listeners = { 'im/message': [], 'im/stored': [] }
  const records = new Map()
  const delivered = new Set()
  const calls = { ensure: [], reset: 0, deliver: [], renderers: new Map() }
  const im = {
    outputs: {
      register(renderer) {
        calls.renderers.set(renderer.id, renderer)
        return () => calls.renderers.delete(renderer.id)
      },
    },
    sessions: {
      get: key => records.get(key),
      deliver: async () => {},
      ensure: async (spec) => {
        const record = { ...spec, sessionId: 'sess-1', generation: 0 }
        records.set(spec.key, record)
        calls.ensure.push(spec)
        return record
      },
      reset: async () => { calls.reset += 1 },
      deliveredTo: (_key, id) => (delivered.has(id) ? 'sess-1' : undefined),
    },
    history: { latest: () => undefined },
  }
  const ctx = {
    im,
    logger: { warn() {}, info() {}, error() {} },
    on(name, listener) {
      const list = (listeners[name] ??= [])
      list.push(listener)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(body) { return body() },
    get() { return undefined },
  }
  return { ctx, listeners, calls, records, delivered }
}

/** One inbound addressed Weixin message. */
function messageEvent(overrides = {}) {
  const delivered = []
  const event = {
    bot: { platform: 'weixin' },
    source: { id: 'im-connector:bot-1', writable: true, dispatch },
    message: {
      key: 'weixin:bot|user|m1',
      chat: { key: 'weixin:bot|user', source: 'im-connector:bot-1', ref: { id: 'user', type: 'direct' } },
      sender: { self: false },
      addressed: true,
    },
    deliver: async (sessionId, options) => { delivered.push({ sessionId, options }) },
    ...overrides,
  }
  return { event, delivered }
}

test('claims a weixin message for a session whose output publishes the answer', async () => {
  const { ctx, listeners, calls } = setup()
  const dispose = registerWeixinAnswer(ctx)
  const { event, delivered } = messageEvent()
  let nextCalled = false
  const outcome = await listeners['im/message'][0](event, async () => { nextCalled = true; return { kind: 'ignored' } })
  assert.equal(nextCalled, false)
  assert.deepEqual(outcome, { kind: 'handled', by: WEIXIN_ANSWER_OUTPUT, sessions: ['sess-1'] })
  assert.equal(calls.ensure.length, 1)
  assert.equal(calls.ensure[0].output, WEIXIN_ANSWER_OUTPUT)
  assert.deepEqual(calls.ensure[0].composition, {
    agentPreset: dispatch.agentPreset, cwd: dispatch.cwd, provider: dispatch.provider, model: dispatch.model,
  })
  assert.deepEqual(calls.ensure[0].bindings, [{ chat: 'weixin:bot|user', writable: true, home: true }])
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].sessionId, 'sess-1')
  assert.equal(delivered[0].options.mode, 'steer')
  assert.equal(delivered[0].options.media, true)
  assert.match(delivered[0].options.header, /<im-chat key="weixin:bot\|user"/)
  dispose()
  assert.equal(calls.renderers.size, 0)
})

test('an already delivered message is acknowledged without a second delivery', async () => {
  const { ctx, listeners, delivered } = setup()
  // The fake host reports the message as delivered by this session.
  const dispose = registerWeixinAnswer(ctx)
  const { event, delivered: sent } = messageEvent()
  const host = ctx.im.sessions
  const original = host.deliveredTo
  host.deliveredTo = () => 'sess-1'
  const outcome = await listeners['im/message'][0](event, async () => ({ kind: 'ignored' }))
  host.deliveredTo = original
  assert.deepEqual(outcome.sessions, ['sess-1'])
  assert.equal(sent.length, 0)
  assert.ok(delivered)
  dispose()
})

test('other platforms and unaddressed messages fall through to the next listener', async () => {
  const { ctx, listeners } = setup()
  const dispose = registerWeixinAnswer(ctx)
  const { event } = messageEvent()
  event.bot = { platform: 'lark' }
  let nextCalls = 0
  const outcome = await listeners['im/message'][0](event, async () => { nextCalls += 1; return { kind: 'ignored' } })
  assert.equal(nextCalls, 1)
  assert.deepEqual(outcome, { kind: 'ignored' })

  const own = messageEvent()
  own.event.message.sender.self = true
  await listeners['im/message'][0](own.event, async () => { nextCalls += 1; return { kind: 'ignored' } })
  assert.equal(nextCalls, 2)
  dispose()
})

test('publishes the final answer when the turn sent nothing itself', async () => {
  const { ctx, calls } = setup()
  const dispose = registerWeixinAnswer(ctx)
  const renderer = calls.renderers.get(WEIXIN_ANSWER_OUTPUT)
  const sent = []
  const io = { chat: 'weixin:bot|user', send: async content => { sent.push(content); return { status: 'confirmed' } } }
  const activity = {
    session: { key: 'im:dispatcher:im-connector:bot-1' },
    turn: 1,
    status: 'running',
    segments: [
      { kind: 'reasoning', text: '思考' },
      { kind: 'text', text: '你好，我是机器人。' },
    ],
    startedAt: Date.now(),
    updatedAt: Date.now(),
  }
  const output = renderer.begin(activity, io)
  await output.end({ ...activity, status: 'done' })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'message')
  assert.equal(sent[0].children[0].type, 'markdown')
  assert.equal(sent[0].children[0].attrs.content, '你好，我是机器人。')
  dispose()
})

test('does not duplicate an answer the turn already sent, and skips failed turns', async () => {
  const { ctx, calls, listeners } = setup()
  const dispose = registerWeixinAnswer(ctx)
  const renderer = calls.renderers.get(WEIXIN_ANSWER_OUTPUT)
  const sent = []
  const io = { chat: 'weixin:bot|user', send: async content => { sent.push(content); return { status: 'confirmed' } } }
  const startedAt = Date.now()
  // The agent called im_reply during the turn, so an own message was stored after the turn started.
  listeners['im/stored'][0]({ sender: { self: true }, chat: { key: 'weixin:bot|user' }, time: startedAt + 50 })
  const activity = {
    session: { key: 'im:dispatcher:im-connector:bot-1' },
    turn: 2,
    status: 'running',
    segments: [{ kind: 'text', text: '用工具回复过了' }],
    startedAt,
    updatedAt: Date.now(),
  }
  const output = renderer.begin(activity, io)
  await output.end({ ...activity, status: 'done' })
  assert.equal(sent.length, 0)

  // A cancelled turn publishes nothing even when it produced text.
  const cancelled = renderer.begin({ ...activity, startedAt: Date.now() + 10_000 }, io)
  await cancelled.end({ ...activity, startedAt: Date.now() + 10_000, status: 'cancelled' })
  assert.equal(sent.length, 0)
  dispose()
})
