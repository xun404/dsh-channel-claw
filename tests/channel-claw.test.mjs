/**
 * Idle compaction of IM hosted sessions: the window restarts on activity, a busy agent is retried, small histories
 * and ordinary sessions are left alone, and disposing the plugin clears every timer.
 *
 * Test design: the plugin is driven through real timers with tiny windows (tens of milliseconds) so the scheduling,
 * activity reset, busy reschedule and volatile re-arm are the real code paths, not mocked clocks. The seam is the
 * command runtime (`ctx.commands.execute`), which stands in for the preset-scoped `/compact` command: that command is
 * reached on a live session separately (see docs/PLAN.md §12); here only its result shape matters. Hosted sessions
 * are simulated by `im.sessions.of`, which is the exact predicate the plugin uses to decide whether to touch a
 * session.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, apply, DEFAULT_IDLE_MS, DEFAULT_MIN_TOKENS } from '../packages/dsh-channel-claw/index.js'

/** Resolve after `ms`. */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A fake host with the slice of services the plugin uses. */
function setup({ hostedIds = ['sess-im'], pressure, compact } = {}) {
  const listeners = new Map()
  const calls = { compact: [], created: [], disposed: [] }
  const agents = new Map()
  const im = { sessions: { of: id => (hostedIds.includes(id) ? { key: `im:dispatcher:${id}` } : undefined) } }
  // The idle watcher compacts through the preset-scoped `/compact` command, so the fake command runtime is the seam.
  const commands = {
    execute: compact ?? (async (agent) => {
      calls.compact.push(agent.session.id)
      return { commandId: 'c1', result: { kind: 'success', text: 'Compacted 3 history items (~1200 tokens).' } }
    }),
  }
  // `tokenMeter` is read through `ctx.get` (a Host-level service the plugin resolves optionally); passing pressure
  // through the factory keeps the small-history test independent of how the fake command runtime behaves.
  const ctx = {
    im,
    commands,
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
    },
    get(name) {
      if (name === 'tokenMeter' && pressure !== undefined) {
        return { contextPressure: () => ({ pressureTokens: pressure }) }
      }
      return undefined
    },
    logger: { info() {}, warn() {} },
    on(name, listener) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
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
  return { ctx, calls, agents, emit }
}

/** One live agent of a session. */
const makeAgent = (id) => ({ session: { id, header: { id } }, ctx: { get: () => undefined } })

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
