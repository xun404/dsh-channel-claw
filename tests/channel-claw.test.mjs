/** Claw host plugin: idle-compaction scheduling/history gate and per-bot reasoning effort. */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { Config, apply, DEFAULT_IDLE_MS, DEFAULT_MIN_TOKENS } from '../packages/dsh-channel-claw/index.js'

/** Resolve after `ms`. */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Composition of the fake dispatcher sessions; the effort hook uses its provider/model as the route to check. */
const DISPATCH_COMPOSITION = {
  agentPreset: 'chat',
  cwd: '/home/linux/workspace/sheep-claw',
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
}

/**
 * A fake host with the slice of services the plugin uses.
 *
 * `sessions` overrides the default hosted-session record per session id (for dispatcher-key/composition variants);
 * `llm` is returned by `ctx.get('llm')` and is where capability validation reads the advertised levels.
 */
function setup({ hostedIds = ['sess-im'], pressure, contextWindow, measure, compact, sessions, llm, sessionTitle, imConnector } = {}) {
  const listeners = new Map()
  const listenerOptions = []
  const calls = { compact: [], created: [], disposed: [], commands: [], commandDisposed: 0 }
  const agents = new Map()
  const im = {
    sessions: {
      of: (id) => {
        if (sessions && Object.prototype.hasOwnProperty.call(sessions, id)) return sessions[id]
        return hostedIds.includes(id) ? { key: `im:dispatcher:${id}`, composition: DISPATCH_COMPOSITION } : undefined
      },
    },
  }
  // The idle watcher compacts through the preset-scoped `/compact` command, so the fake command runtime is the seam.
  const commands = {
    execute: compact ?? (async (agent) => {
      calls.compact.push(agent.session.id)
      return { commandId: 'c1', result: { kind: 'success', text: 'Compacted 3 history items (~1200 tokens).' } }
    }),
    register: (definition) => {
      calls.commands.push(definition)
      return () => { calls.commandDisposed += 1 }
    },
  }
  // `tokenMeter` is read through `ctx.get` (a Host-level service the plugin resolves optionally); passing pressure
  // or surface nodes through the factory keeps the small-history tests independent of the fake command runtime.
  // `measure` is the list of surface nodes `tokenMeter.measure(session)` reports (`{seq, tokens}`); `pressure` is the
  // legacy `contextPressure` fallback used when `measure` is absent.
  const ctx = {
    im,
    commands,
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
    },
    get(name) {
      if (name === 'tokenMeter' && (pressure !== undefined || contextWindow !== undefined || measure !== undefined)) {
        return {
          contextPressure: () => ({
            ...(pressure === undefined ? {} : { pressureTokens: pressure }),
            ...(contextWindow === undefined ? {} : { contextWindow }),
          }),
          ...(measure === undefined ? {} : {
            measure: () => ({
              nodes: measure,
              totalTokens: pressure ?? measure.reduce((sum, node) => sum + (Number(node.tokens) || 0), 0),
              surfaceTokens: measure.reduce((sum, node) => sum + (Number(node.tokens) || 0), 0),
              baseline: { kind: pressure === undefined ? 'estimated' : 'usage' },
            }),
          }),
        }
      }
      if (name === 'llm') return llm
      if (name === 'sessionTitle') return sessionTitle
      if (name === 'imConnector') return imConnector
      return undefined
    },
    logger: { info() {}, warn() {} },
    on(name, listener, options) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      listenerOptions.push({ name, options })
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(body) {
      const dispose = body()
      return dispose
    },
  }
  const emit = (name, ...args) => {
    for (const listener of listeners.get(name) ?? []) listener(...args)
  }
  return { ctx, calls, agents, emit, listenerOptions }
}

/** One live agent of a session. */
const makeAgent = (id) => ({ session: { id, header: { id } }, ctx: { get: () => undefined } })

/**
 * One live agent with the `agent.model` surface the effort hook uses.
 *
 * `selection` is what `current()` returns; `select` records every write and replaces it, mirroring the durable
 * `model/selection` append. An absent `reasoningEffort` is kept absent (adapter default), not `undefined`-valued,
 * so assertions can distinguish "level cleared" from "level set to undefined".
 */
function makeEffortAgent(id, { provider = DISPATCH_COMPOSITION.provider, model = DISPATCH_COMPOSITION.model, effort } = {}) {
  let selection = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
  const writes = []
  return {
    session: { id, header: { id } },
    model: {
      current: () => selection,
      select: (next) => {
        writes.push({ ...next })
        selection = next.reasoningEffort === undefined
          ? { provider: next.provider, model: next.model }
          : { provider: next.provider, model: next.model, reasoningEffort: next.reasoningEffort }
      },
    },
    get selection() { return selection },
    get writes() { return writes },
  }
}

/** A fake `llm` service advertising the given effort ids for any route. */
function fakeLlm(ids = ['low', 'high', 'max']) {
  const calls = []
  return {
    calls,
    service: {
      resolveModelInfo: async (provider, model) => {
        calls.push({ provider, model })
        return { provider, model, name: model, reasoning: { efforts: ids.map(id => ({ id, name: id })) } }
      },
    },
  }
}

/** The dispatcher session record of a bot source, with the composition the effort hook checks. */
function dispatcherSession(sourceId, composition = DISPATCH_COMPOSITION) {
  return { key: `im:dispatcher:${sourceId}`, composition }
}

/** Let queued microtasks (the async effort hook) settle. */
const settle = () => sleep(10)

test('compacts a hosted session once its idle window passes', async () => {
  const { ctx, calls, agents, emit } = setup()
  const dispose = apply(ctx, { idleMs: 40, minTokens: 0 })
  const agent = makeAgent('sess-im')
  agents.set('sess-im', agent)
  emit('agent/created', { agent })
  await sleep(120)
  assert.deepEqual(calls.compact, ['sess-im'])
  dispose()
})

test('activity inside the window restarts it, and a busy agent retries instead of interrupting', async () => {
  let attempts = 0
  const compact = async (agent) => {
    attempts += 1
    if (attempts === 1) {
      return { commandId: 'c1', result: { kind: 'error', text: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.' } }
    }
    return { commandId: 'c2', result: { kind: 'success', text: 'Compacted 3 history items (~1200 tokens).' } }
  }
  const { ctx, calls, agents, emit } = setup({ compact })
  const dispose = apply(ctx, { idleMs: 40, minTokens: 0 })
  const agent = makeAgent('sess-im')
  agents.set('sess-im', agent)
  emit('agent/created', { agent })
  await sleep(30)
  // A user message before the window ends must postpone the compaction.
  emit('session/event', { header: { id: 'sess-im' } }, { type: 'user/message' })
  await sleep(60)
  assert.deepEqual(calls.compact, [], 'the first window should have been restarted')
  await sleep(120)
  assert.equal(attempts, 2, 'the busy attempt is retried on the next window')
  dispose()
})

test('ignores ordinary sessions and small histories', async () => {
  const { ctx, calls, agents, emit } = setup({ hostedIds: [], pressure: 10 })
  const dispose = apply(ctx, { idleMs: 40, minTokens: 8_000 })
  const ordinary = makeAgent('session-web')
  agents.set('session-web', ordinary)
  emit('agent/created', { agent: ordinary })
  await sleep(120)
  assert.deepEqual(calls.compact, [])

  const { ctx: ctx2, calls: calls2, agents: agents2, emit: emit2 } = setup({ pressure: 10 })
  const dispose2 = apply(ctx2, { idleMs: 40, minTokens: 8_000 })
  const small = makeAgent('sess-im')
  agents2.set('sess-im', small)
  emit2('agent/created', { agent: small })
  await sleep(120)
  assert.deepEqual(calls2.compact, [])
  dispose()
  dispose2()
})

test('the minTokens gate measures compactable history, not raw prompt pressure or fixed system overhead', async () => {
  // High provider-reported prompt pressure (system prompt + tools) with a tiny compactable history: skip.
  const small = setup({ pressure: 50_000, measure: [{ seq: 1, tokens: 3_000 }, { seq: 2, tokens: 1_000 }, { seq: 3, tokens: 500 }] })
  const disposeSmall = apply(small.ctx, { idleMs: 40, minTokens: 8_000 })
  const smallAgent = makeAgent('sess-im')
  small.agents.set('sess-im', smallAgent)
  small.emit('agent/created', { agent: smallAgent })
  await sleep(120)
  assert.deepEqual(small.calls.compact, [], '4000 compactable history tokens are below 8000 even though prompt pressure is 50k')
  disposeSmall()

  // A system prompt counted in the surface nodes is excluded from the compactable sum.
  const withSystem = setup({
    pressure: 50_000,
    measure: [{ seq: 1, tokens: 7_000 }, { seq: 2, tokens: 1_000 }, { seq: 3, tokens: 500 }],
  })
  const disposeSystem = apply(withSystem.ctx, { idleMs: 40, minTokens: 8_000 })
  const systemAgent = {
    session: {
      id: 'sess-im',
      header: { id: 'sess-im' },
      eventAt: seq => (seq === 1 ? { type: 'system/message' } : { type: 'user/message' }),
    },
    ctx: { get: () => undefined },
  }
  withSystem.agents.set('sess-im', systemAgent)
  withSystem.emit('agent/created', { agent: systemAgent })
  await sleep(120)
  assert.deepEqual(withSystem.calls.compact, [], 'the 7000-token system prompt must not count as compactable history')
  disposeSystem()

  // Enough compactable history: compact even when the provider pressure field is absent.
  const enough = setup({ measure: [{ seq: 1, tokens: 9_000 }, { seq: 2, tokens: 1_000 }, { seq: 3, tokens: 500 }] })
  const disposeEnough = apply(enough.ctx, { idleMs: 40, minTokens: 8_000 })
  const enoughAgent = makeAgent('sess-im')
  enough.agents.set('sess-im', enoughAgent)
  enough.emit('agent/created', { agent: enoughAgent })
  await sleep(120)
  assert.deepEqual(enough.calls.compact, ['sess-im'], '10000 compactable tokens pass the 8000 floor')
  disposeEnough()

  // No compactable history at all (only one surface node): skip even with the threshold disabled.
  const empty = setup({ measure: [{ seq: 1, tokens: 5_000 }] })
  const disposeEmpty = apply(empty.ctx, { idleMs: 40, minTokens: 0 })
  const emptyAgent = makeAgent('sess-im')
  empty.agents.set('sess-im', emptyAgent)
  empty.emit('agent/created', { agent: emptyAgent })
  await sleep(120)
  assert.deepEqual(empty.calls.compact, [], 'a single retained node cannot be compacted')
  disposeEmpty()
})

test('compaction checkpoints and runtime-context snapshots do not re-arm the idle timer', async () => {
  const { ctx, calls, agents, emit } = setup()
  const dispose = apply(ctx, { idleMs: 40, minTokens: 0 })
  const agent = makeAgent('sess-im')
  agents.set('sess-im', agent)
  emit('agent/created', { agent })
  await sleep(80)
  assert.deepEqual(calls.compact, ['sess-im'], 'first idle window compacts once')

  // The synthesized checkpoint (source.kind compact-checkpoint) must not schedule another idle compaction.
  emit('session/event', { header: { id: 'sess-im' } }, { type: 'user/message', data: { source: { kind: 'compact-checkpoint' } } })
  await sleep(100)
  assert.deepEqual(calls.compact, ['sess-im'], 'a checkpoint message must not start another idle window')

  // A turn runtime-context snapshot is not real activity either.
  emit('session/event', { header: { id: 'sess-im' } }, { type: 'user/message', data: { source: { kind: 'runtime-context' } } })
  await sleep(100)
  assert.deepEqual(calls.compact, ['sess-im'], 'a runtime-context snapshot must not start another idle window')

  // A real user message is activity and starts the window again.
  emit('session/event', { header: { id: 'sess-im' } }, { type: 'user/message', data: { source: { kind: 'im', form: 'relay' } } })
  await sleep(80)
  assert.deepEqual(calls.compact, ['sess-im', 'sess-im'], 'a real user message re-arms the idle window')
  dispose()
})

test('clears timers on dispose and exposes sane defaults', async () => {
  assert.equal(DEFAULT_IDLE_MS, 30 * 60 * 1000)
  assert.equal(DEFAULT_MIN_TOKENS, 8_000)
  const { ctx, calls, agents, emit } = setup()
  const dispose = apply(ctx, { idleMs: 40, minTokens: 0 })
  const agent = makeAgent('sess-im')
  agents.set('sess-im', agent)
  emit('agent/created', { agent })
  dispose()
  await sleep(120)
  assert.deepEqual(calls.compact, [], 'a disposed watcher must not compact')
})


test('the row configuration exposes both fields as live (volatile) settings', () => {
  // Config is the contract the settings page and the profile validation both rely on: fields must be volatile so a
  // page save re-arms timers in place, and defaults must stay bounded.
  const value = Config({})
  assert.equal(typeof value.idleMs?.get, 'function', 'idleMs must be volatile so the page edits it live')
  assert.equal(typeof value.minTokens?.get, 'function', 'minTokens must be volatile')
  assert.equal(value.idleMs.get(), DEFAULT_IDLE_MS)
  assert.equal(value.minTokens.get(), DEFAULT_MIN_TOKENS)
  // The per-bot effort map is a volatile dict as well: clearing every override must reach the running plugin live.
  assert.equal(typeof value.botEffort?.get, 'function', 'botEffort must be volatile')
  assert.deepEqual(value.botEffort.get(), {})
  assert.deepEqual(Config({ botEffort: { 'im-connector:bot-1': 'high' } }).botEffort.get(), { 'im-connector:bot-1': 'high' })
  // Command permission fields are live too: the page edits them without remounting the command listener.
  assert.equal(typeof value.commandAccess?.get, 'function', 'commandAccess must be volatile')
  assert.equal(value.commandAccess.get(), 'all')
  assert.equal(typeof value.commandAdmins?.get, 'function', 'commandAdmins must be volatile')
  assert.deepEqual(value.commandAdmins.get(), [])
  assert.equal(typeof value.commandRules?.get, 'function', 'commandRules must be volatile')
  assert.deepEqual(value.commandRules.get(), {})
  // Role Agent preset maps are volatile too and default to empty: an absent entry resolves to the bundle presets
  // claw-admin / claw-user in roles.js, while an explicit '' follows the bot's Bots-page preset.
  assert.equal(typeof value.botAdminPreset?.get, 'function', 'botAdminPreset must be volatile')
  assert.equal(typeof value.botUserPreset?.get, 'function', 'botUserPreset must be volatile')
  assert.deepEqual(value.botAdminPreset.get(), {})
  assert.deepEqual(value.botUserPreset.get(), {})
  assert.deepEqual(Config({ botAdminPreset: { 'im-connector:bot-1': 'standard' } }).botAdminPreset.get(), { 'im-connector:bot-1': 'standard' })
  assert.deepEqual(Config({ botUserPreset: { 'im-connector:bot-1': '' } }).botUserPreset.get(), { 'im-connector:bot-1': '' })
  assert.throws(() => Config({ botAdminPreset: { 'im-connector:bot-1': 5 } }))
  assert.throws(() => Config({ commandAccess: 'everyone' }))
  // Defaults stay bounded: a window under one second is rejected.
  assert.throws(() => Config({ idleMs: 10 }))
  assert.throws(() => Config({ minTokens: -1 }))
})

test('a live configuration update re-arms the idle timers', async () => {
  // Mirrors what the Host does on a volatile save: commit a new value behind the `.get()` reference and emit
  // `loader/volatile-update`. The ten-minute initial value proves the first timer did not fire early; the short
  // second value proves the existing timer was replaced rather than left at the old deadline.
  let idleMs = 10 * 60 * 1000
  const { ctx, calls, agents, emit } = setup()
  const dispose = apply(ctx, { idleMs: { get: () => idleMs }, minTokens: { get: () => 0 } })
  const agent = makeAgent('sess-im')
  agents.set('sess-im', agent)
  emit('agent/created', { agent })
  await sleep(30)
  assert.deepEqual(calls.compact, [], 'the ten-minute window must not fire yet')
  // The configuration page saved a shorter window; the Host committed it as a volatile update.
  idleMs = 40
  emit('loader/volatile-update', [['idleMs']])
  await sleep(160)
  assert.deepEqual(calls.compact, ['sess-im'], 'the re-armed timer uses the saved window')
  dispose()
})


test('applies the configured reasoning effort to a bot dispatcher agent when it opens', async () => {
  const { service } = fakeLlm()
  const { ctx, agents, emit } = setup({
    sessions: { 'sess-bot': dispatcherSession('im-connector:bot-1') },
    llm: service,
  })
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000, botEffort: { 'im-connector:bot-1': 'high' } })
  const agent = makeEffortAgent('sess-bot')
  agents.set('sess-bot', agent)
  emit('agent/created', { agent })
  await settle()
  assert.deepEqual(agent.writes, [{ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }])
  assert.equal(agent.selection.reasoningEffort, 'high')
  dispose()
})

test('leaves the native selection untouched without config, for unlisted bots and non-dispatcher sessions', async () => {
  const { service } = fakeLlm()
  const { ctx, agents, emit } = setup({
    sessions: {
      'sess-bot': dispatcherSession('im-connector:bot-1'),
      'sess-task': { key: 'im:task:one', composition: DISPATCH_COMPOSITION },
    },
    llm: service,
  })
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000, botEffort: {} })
  // No config at all: the plugin must not touch any agent's model selection.
  const withoutConfig = makeEffortAgent('sess-bot')
  agents.set('sess-bot', withoutConfig)
  emit('agent/created', { agent: withoutConfig })
  await settle()
  assert.deepEqual(withoutConfig.writes, [])

  // A non-dispatcher hosted session is not a bot's answering agent.
  const task = makeEffortAgent('sess-task')
  agents.set('sess-task', task)
  emit('agent/created', { agent: task })
  await settle()
  assert.deepEqual(task.writes, [])

  // A bot absent from botEffort follows the model default even when another bot is configured.
  const other = makeEffortAgent('sess-other')
  agents.set('sess-other', other)
  const config = { idleMs: 10 * 60 * 1000, minTokens: 8000, botEffort: { 'im-connector:bot-1': 'high' } }
  const second = apply(ctx, config)
  emit('agent/created', { agent: other })
  await settle()
  assert.deepEqual(other.writes, [])
  dispose()
  second()
})

test('skips an effort the model does not offer and respects a manually switched route', async () => {
  const { service } = fakeLlm(['low', 'high'])
  const { ctx, agents, emit } = setup({
    sessions: {
      'sess-bot': dispatcherSession('im-connector:bot-1'),
      'sess-moved': dispatcherSession('im-connector:bot-2'),
    },
    llm: service,
  })
  const dispose = apply(ctx, {
    idleMs: 10 * 60 * 1000,
    minTokens: 8000,
    botEffort: { 'im-connector:bot-1': 'max', 'im-connector:bot-2': 'high' },
  })
  // The catalog only offers low/high, so max must be skipped rather than recorded as an invalid request control.
  const unsupported = makeEffortAgent('sess-bot')
  agents.set('sess-bot', unsupported)
  emit('agent/created', { agent: unsupported })
  await settle()
  assert.deepEqual(unsupported.writes, [])

  // The user moved this session to another model: the bot's effort belongs to the dispatcher route and must not
  // override the manual choice.
  const moved = makeEffortAgent('sess-moved', { model: 'another-model' })
  agents.set('sess-moved', moved)
  emit('agent/created', { agent: moved })
  await settle()
  assert.deepEqual(moved.writes, [])
  dispose()
})

test('applies a live effort change to open agents and clears only an effort it applied itself', async () => {
  let effortMap = { 'im-connector:bot-1': 'high' }
  const { service, calls } = fakeLlm()
  const { ctx, agents, emit } = setup({
    sessions: { 'sess-bot': dispatcherSession('im-connector:bot-1') },
    llm: service,
  })
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000, botEffort: { get: () => effortMap } })
  const agent = makeEffortAgent('sess-bot')
  agents.set('sess-bot', agent)
  emit('agent/created', { agent })
  await settle()
  assert.equal(agent.selection.reasoningEffort, 'high')

  // A configuration-page write changes the level; the running dispatcher agent switches immediately.
  effortMap = { 'im-connector:bot-1': 'low' }
  emit('loader/volatile-update', [['botEffort']])
  await settle()
  assert.equal(agent.selection.reasoningEffort, 'low')

  // Clearing the override reverts the level this plugin set, restoring the adapter default (no explicit effort).
  effortMap = {}
  emit('loader/volatile-update', [['botEffort']])
  await settle()
  assert.equal('reasoningEffort' in agent.selection, false)
  assert.deepEqual(agent.writes, [
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  ])
  // Capability lookups are cached per route; the cache is cleared on a config write, so the three applies resolved
  // the route only as often as it changed.
  assert.ok(calls.length >= 1)
  dispose()
})

test('applies a bot effort to its independent admin and user role sessions too', async () => {
  const { service } = fakeLlm()
  const { ctx, agents, emit } = setup({
    sessions: {
      'sess-role-admin': { key: 'im:dispatcher:im-connector:bot-1:admin', composition: DISPATCH_COMPOSITION },
      'sess-role-user': { key: 'im:dispatcher:im-connector:bot-1:user', composition: DISPATCH_COMPOSITION },
    },
    llm: service,
  })
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000, botEffort: { 'im-connector:bot-1': 'high' } })
  const admin = makeEffortAgent('sess-role-admin')
  const user = makeEffortAgent('sess-role-user')
  agents.set('sess-role-admin', admin)
  agents.set('sess-role-user', user)
  emit('agent/created', { agent: admin })
  emit('agent/created', { agent: user })
  await settle()
  // `roleSessionInfo` maps both `:admin` and `:user` keys back to the bot source id, so one botEffort entry applies
  // to every role agent the bot opens.
  assert.equal(admin.selection.reasoningEffort, 'high')
  assert.equal(user.selection.reasoningEffort, 'high')
  dispose()
})

test('a manual level equal to the configured value is not claimed or cleared by the plugin', async () => {
  const { service } = fakeLlm()
  const { ctx, agents, emit } = setup({
    sessions: { 'sess-bot': dispatcherSession('im-connector:bot-1') },
    llm: service,
  })
  const agent = makeEffortAgent('sess-bot', { effort: 'high' })
  agents.set('sess-bot', agent)
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000, botEffort: { 'im-connector:bot-1': 'high' } })
  emit('agent/created', { agent })
  await settle()
  // Already equal: no durable selection is appended and the plugin does not record ownership.
  assert.deepEqual(agent.writes, [])

  // Clearing the override therefore leaves the user's existing level in place.
  emit('loader/volatile-update', [['botEffort']])
  const cleared = { ...ctx, botEffort: {} }
  // A config write with an empty map: apply through the same config reference to prove no revert happens.
  const empty = apply(cleared, { idleMs: 10 * 60 * 1000, minTokens: 8000, botEffort: {} })
  await settle()
  assert.equal(agent.selection.reasoningEffort, 'high')
  assert.deepEqual(agent.writes, [])
  dispose()
  empty()
})


test('mounts the role router and command layer as prepended im/message listeners and disposes both with the plugin', async () => {
  const { ctx, listenerOptions } = setup()
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000 })
  // Registration order is role router first, command layer second: Cordis unshifts prepended listeners, so the
  // command layer ends up in front and commands are answered/gated before role routing.
  const messageListeners = listenerOptions.filter(entry => entry.name === 'im/message')
  assert.equal(messageListeners.length, 2, 'the plugin must register the role router and the command layer')
  assert.deepEqual(messageListeners.map(entry => entry.options), [{ prepend: true }, { prepend: true }])
  // The listeners are removed when the plugin stops (the fake context tracks them in its disposer closure).
  dispose()
})

test('re-prepends the command and role listeners when native session-commands becomes active or reloads', async () => {
  const { ctx, listenerOptions, emit } = setup()
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000 })
  const prepended = () => listenerOptions.filter(entry => entry.name === 'im/message' && entry.options?.prepend === true)
  assert.equal(prepended().length, 2)
  // The native im-session-commands row also prepends. A later mount/reload would put it in front of the Claw command
  // gate and role router; the internal/status hook re-prepends both Claw listeners ahead of it.
  emit('internal/status', { state: 2, runtime: { name: 'session-commands' } }, 0)
  assert.equal(prepended().length, 4)
  // Other fibers and inactive transitions do not churn the listeners.
  emit('internal/status', { state: 2, runtime: { name: 'other-plugin' } }, 0)
  emit('internal/status', { state: 1, runtime: { name: 'session-commands' } }, 2)
  assert.equal(prepended().length, 4)
  dispose()
})

test('titles a newly created dispatcher agent through sessionTitle and never overwrites an existing title', async () => {
  const renames = []
  const titles = new Map()
  const sessionTitle = {
    get: session => titles.get(session.id),
    rename: (session, title) => {
      renames.push({ sessionId: session.id, title })
      titles.set(session.id, { title, source: { kind: 'user' } })
    },
  }
  const bot = { id: 'bot-1', label: '羊副市长-Wechat', platform: 'weixin' }
  const imConnector = { list: () => [bot], get: id => (id === 'bot-1' ? bot : undefined) }
  const { ctx, agents, emit } = setup({
    sessions: { 'sess-im': { key: 'im:dispatcher:im-connector:bot-1', sessionId: 'sess-im' } },
    sessionTitle,
    imConnector,
  })
  const dispose = apply(ctx, { idleMs: 10 * 60 * 1000, minTokens: 8000 })
  const agent = { session: { id: 'sess-im', header: { id: 'sess-im' } } }
  agents.set('sess-im', agent)
  emit('agent/created', { agent })
  await settle()
  assert.deepEqual(renames, [{ sessionId: 'sess-im', title: '羊副市长-Wechat' }])
  // A second agent/created (or any later open) sees the title and leaves it alone.
  emit('agent/created', { agent })
  await settle()
  assert.equal(renames.length, 1)
  dispose()
})

test('the bundle patch declares both role presets with the intended capability split', () => {
  const patch = readFileSync(new URL('../packages/dsh-channel-claw/cordis.patch.yml', import.meta.url), 'utf8')
  const userStart = patch.indexOf('- id: preset-claw-user')
  const adminStart = patch.indexOf('- id: preset-claw-admin')
  assert.ok(userStart > 0 && adminStart > userStart, 'both preset rows must be declared in merge order')
  const userBlock = patch.slice(userStart, adminStart)
  const adminBlock = patch.slice(adminStart)
  assert.match(userBlock, /id: claw-user/)
  assert.match(adminBlock, /id: claw-admin/)
  // The normal-user preset is the safe conversational set: web + compaction, no shell/filesystem/skills/subagents.
  assert.match(userBlock, /@deepseek-ai\/dsh-tool-web/)
  assert.match(userBlock, /@deepseek-ai\/dsh-command-compact/)
  for (const forbidden of ['dsh-tool-bash', 'dsh-tool-fs', 'dsh-tool-skill', 'dsh-tool-subagent', 'dsh-tool-workflow', 'dsh-skill-filesystem']) {
    assert.ok(!userBlock.includes(forbidden), `claw-user must not include ${forbidden}`)
  }
  // The admin preset mirrors standard minus the Web-profile management tools (and the document tool).
  for (const required of ['dsh-tool-bash', 'dsh-tool-fs', 'dsh-tool-skill', 'dsh-tool-subagent', 'dsh-tool-workflow', 'dsh-command-compact']) {
    assert.ok(adminBlock.includes(required), `claw-admin must include ${required}`)
  }
  for (const forbidden of ['dsh-tool-plugin-manager', 'dsh-tool-plugin-market', 'dsh-tool-cordis', 'dsh-present', 'dsh-tool-document']) {
    assert.ok(!adminBlock.includes(forbidden), `claw-admin must not include ${forbidden}`)
  }
})

test('registers /context as a global agent command for Web/Desktop sessions and disposes it', async () => {
  const { ctx, calls } = setup({
    pressure: 1600,
    contextWindow: 128000,
    measure: [{ seq: 1, tokens: 200 }, { seq: 2, tokens: 800 }, { seq: 3, tokens: 300 }],
  })
  const dispose = apply(ctx, { idleMs: 60 * 60 * 1000, minTokens: 80_000 })
  const definition = calls.commands.find(command => command.name === 'context')
  assert.ok(definition, 'a context command is registered when the runtime exposes register()')
  const agent = {
    session: { id: 'web-session', header: { id: 'web-session' } },
    model: { current: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }) },
  }
  const result = await definition.handler({ agent, rawInput: '' })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^会话：web-session$/m)
  assert.match(result.text, /^模型：opencode-go\/deepseek-v4\.1-flash$/m)
  assert.match(result.text, /^上下文：1,600 \/ 128,000 tokens（1\.3%，剩余 126,400）$/m)
  assert.match(result.text, /^消息节点：3 条 · 1,300 tokens$/m)
  assert.ok(!result.text.includes('空闲压缩'), 'Web /context does not show the IM-only idle-watcher line')
  assert.deepEqual(await definition.handler({ agent, rawInput: ' foo' }), { kind: 'error', text: '用法：/context' })
  assert.deepEqual(await definition.handler({ agent: {}, rawInput: '' }), { kind: 'error', text: '当前会话不可用。' })
  // A session without a live model selection falls back to the request header.
  const fromHeader = await definition.handler({
    agent: {
      session: { id: 'web-session', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
    },
    rawInput: '',
  })
  assert.match(fromHeader.text, /^模型：p\/m$/m)
  dispose()
  assert.equal(calls.commandDisposed, 1)
})
