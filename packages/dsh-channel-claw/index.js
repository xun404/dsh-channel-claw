/**
 * dsh-channel-claw — idle compaction of IM hosted sessions.
 *
 * A bot conversation that goes quiet leaves a long history behind: the provider's prompt cache expires during the
 * idle window, so the next message re-sends the whole conversation at full price. This plugin watches each hosted IM
 * session (the dispatcher session of every Feishu/Weixin bot of the official IM bundle) and, once a configurable idle
 * window passes with no new activity, runs `/compact` in that agent's own scope — the same idle-maintenance path the
 * interactive command uses. The next turn then starts from the compacted history, which is short enough to be cached
 * again after its first request instead of replaying an expired prefix.
 *
 * The plugin is independent of any channel: it is composed beside the IM host and works for every connector platform.
 * Claw tools is a toolbox, not a single feature: future bot-facing tools/settings belong here as additional
 * capabilities and configuration-page sections (see `client.js`), sharing the same package, row and page.
 *
 * Rules:
 * - Only **hosted IM sessions** are considered (`ctx.im.sessions.of(sessionId)` names one); ordinary Web sessions are
 *   never touched.
 * - Activity is any durable user message, turn or step of that session; work in progress restarts the idle window.
 * - `/compact` refuses an active agent (the command reports busy); the attempt is rescheduled, never forced.
 * - A session below `minTokens` of context pressure is left alone: compacting a tiny history costs a summary request
 *   and buys nothing.
 * - Both settings are `volatile`, so the row's configuration page edits them live: `loader/volatile-update` re-arms
 *   every timer with the new window instead of remounting the plugin.
 * - Failures are logged and retried on the next idle window, never raised into the agent.
 *
 * @module @dsh-channel/dsh-channel-claw
 */

import z from '@deepseek-ai/schemastery'

/** Default idle window: 30 minutes without any message. */
export const DEFAULT_IDLE_MS = 30 * 60 * 1000

/** Default context-pressure floor below which an idle session is not compacted. */
export const DEFAULT_MIN_TOKENS = 8_000

/** Plugin name. */
export const name = 'dsh-channel-claw'

/**
 * The IM host, the live-agent registry and the command runtime. The shipped presets isolate `compaction` inside the
 * agent composition (the agent's own context cannot reach it); the `/compact` command registered in that same scope is
 * the supported entry point, so the idle watcher runs the command instead of calling the engine directly.
 */
export const inject = ['im', 'agents', 'commands']

/** Row configuration; both fields are editable live from the row's page in Plugins. */
export const Config = z.object({
  idleMs: z.natural().role('ms').min(1_000).default(DEFAULT_IDLE_MS).volatile()
    .description('无消息多久后压缩（毫秒）'),
  minTokens: z.natural().min(0).default(DEFAULT_MIN_TOKENS).volatile()
    .description('上下文压力低于该值时不压缩'),
}).description('空闲压缩设置')

/** Read one configuration field that may be a live reference. */
function readNumber(field, fallback) {
  const value = field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Mount the idle watcher.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 * @param {{idleMs?: unknown, minTokens?: unknown}} [config] row configuration.
 * @returns {() => void} disposer of the watcher (also registered on the plugin context).
 */
export function apply(ctx, config = {}) {
  const idleMsOf = () => Math.max(1, readNumber(config.idleMs, DEFAULT_IDLE_MS))
  const minTokensOf = () => readNumber(config.minTokens, DEFAULT_MIN_TOKENS)

  /** Pending idle timers by session id. */
  const timers = new Map()

  /** Whether a session belongs to a hosted bot conversation. */
  const hosted = (sessionId) => {
    try {
      return ctx.im.sessions.of(sessionId) !== undefined
    } catch {
      return false
    }
  }

  /** Clear the timer of one session. */
  const clear = (sessionId) => {
    const timer = timers.get(sessionId)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(sessionId)
    }
  }

  /** Context pressure of one live agent, when the deployment measures it. */
  const pressureOf = (agent) => {
    try {
      const tokenMeter = ctx.get('tokenMeter')
      if (!tokenMeter) return undefined
      return tokenMeter.contextPressure(agent.session).pressureTokens
    } catch {
      return undefined
    }
  }

  /** One idle window passed: compact when the agent is live, idle and worth it. */
  const fire = async (sessionId) => {
    timers.delete(sessionId)
    const agent = ctx.agents.get(sessionId)
    if (agent === undefined) return
    if (!hosted(sessionId)) return
    const pressure = pressureOf(agent)
    const minTokens = minTokensOf()
    if (pressure !== undefined && minTokens > 0 && pressure < minTokens) {
      ctx.logger.info(`dsh-channel-claw: skipped ${sessionId} (${pressure} < ${minTokens} tokens)`)
      return
    }
    const controller = new AbortController()
    try {
      // `/compact` is the idle-maintenance entry point registered inside the agent preset scope; it runs
      // `compaction.compactNow` against the same isolated engine the interactive command uses.
      const execution = await ctx.commands.execute(agent, '/compact', [], controller.signal)
      if (execution === undefined) {
        ctx.logger.warn(`dsh-channel-claw: ${sessionId} has no /compact command in its composition; skipped`)
        return
      }
      const result = execution.result
      if (result.kind === 'success') {
        ctx.logger.info(`dsh-channel-claw: ${sessionId} after ${idleMsOf()} ms idle: ${result.text ?? 'compacted'}`)
        return
      }
      if (/busy|not idle|active compaction/i.test(result.text ?? '')) {
        // A turn or another maintenance task is active: try again after another idle window.
        schedule(sessionId)
        return
      }
      ctx.logger.warn(`dsh-channel-claw: ${sessionId} was not compacted: ${result.text ?? 'error'}`)
    } catch (error) {
      if (controller.signal.aborted) return
      ctx.logger.warn(`dsh-channel-claw: ${sessionId} /compact failed: ${String(error)}`)
    }
  }

  /** (Re)arm the idle timer of one session with the current window. */
  const schedule = (sessionId) => {
    if (!hosted(sessionId)) return
    clear(sessionId)
    const timer = setTimeout(() => { void fire(sessionId) }, idleMsOf())
    timers.set(sessionId, timer)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /** Re-arm every watched session, e.g. after the row configuration changed live. */
  const rescheduleAll = () => {
    for (const sessionId of [...timers.keys()]) schedule(sessionId)
    for (const agent of ctx.agents.list()) {
      if (hosted(agent.session.id)) schedule(agent.session.id)
    }
  }

  const disposers = [
    // Any durable activity of a hosted session restarts its idle window: a user message, a turn, or a step.
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message' || event.type === 'turn/start' || event.type === 'turn/end') {
        schedule(session.header.id)
      }
    }),
    // A freshly opened session (the first message of a chat) is watched too.
    ctx.on('agent/created', ({ agent }) => {
      if (hosted(agent.session.id)) schedule(agent.session.id)
    }),
    // A disposed agent has no live context to compact; a later message opens a new one and schedules again.
    ctx.on('agent/disposed', ({ agent }) => {
      clear(agent.session.id)
    }),
    // A configuration page write commits volatile fields in place; re-arm the timers with the new window.
    ctx.on('loader/volatile-update', (paths) => {
      if (Array.isArray(paths) && paths.length > 0 && !paths.some(path => path[0] === 'idleMs' || path[0] === 'minTokens')) return
      ctx.logger.info(`dsh-channel-claw: configuration updated (idle ${idleMsOf()} ms, min ${minTokensOf()} tokens)`)
      rescheduleAll()
    }),
  ]

  // Sessions that were already live when this plugin mounted (a reload) start their window now.
  for (const agent of ctx.agents.list()) {
    if (hosted(agent.session.id)) schedule(agent.session.id)
  }

  // The row ships its own configuration page, so no schema-generated page applies to it.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['settings'], (scope) => {
        scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber), 'dsh-channel-claw: settings page policy')
      })
    } catch {
      // A composition without Settings keeps the plugin fully functional.
    }
  }

  ctx.logger.info(`dsh-channel-claw: watching hosted IM sessions (idle ${idleMsOf()} ms, min ${minTokensOf()} tokens)`)

  /** Release the timers and listeners of this mount. */
  const stop = () => {
    for (const sessionId of [...timers.keys()]) clear(sessionId)
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {}
    }
  }
  ctx.effect(() => stop, 'dsh-channel-claw: watcher')
  return stop
}
