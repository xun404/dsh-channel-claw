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
 * Besides idle compaction, Claw tools carries the **bot model reasoning effort** setting: per-bot `botEffort` entries
 * (keyed by IM source id, e.g. `im-connector:bot-…`) select a thinking level for a bot's dispatcher agent. This is an
 * additive hook that leaves the official IM/Bots plugins untouched:
 * - the native IM host opens its dispatcher agent with `{ provider, model }` and never sets an effort;
 * - on `agent/created` (and, for already-live agents, on mount or a volatile config write) this plugin reads the
 *   bot's dispatcher record from `ctx.im.sessions.of(sessionId)` (its key `im:dispatcher:<source id>` names the bot),
 *   validates the effort against `ctx.llm.resolveModelInfo(provider, model)`, and appends a durable
 *   `agent.model.select({ provider, model, reasoningEffort })` selection. Sessions are created/restored by the host,
 *   so the hook must not fail them: every failure is caught and logged.
 * - an unset/empty effort is the default and changes nothing; a route the user switched manually (current
 *   provider/model differs from the dispatcher composition) is respected and skipped; clearing an effort reverts only
 *   a selection this plugin recorded in the current process.
 *
 * Claw tools also **completes the IM chat commands and gates privileged ones** (`./commands.js`): a prepended
 * `im/message` listener runs before the native `im-session-commands` plugin, answers `/whoami` and `/effort`
 * (view/set the per-bot thinking level, persisted through the profile configuration editor), re-renders `/help` with
 * the full command list and permission marks, and enforces the configurable command policy (`commandAccess`,
 * `commandAdmins`, `commandRules`) for `/stop`, `/clear`, `/new`, passthrough commands such as `/compact`, and
 * `/effort <level>`. Read-only commands stay open to everyone; the bot's recorded owner always counts as an admin.
 * Allowed native commands are forwarded with `next()`, so the native plugin keeps owning execution and receipts;
 * disabling Claw tools restores native-only behaviour.
 *
 * Finally, Claw tools exposes a **one-click bot-session clear** surface (`./sessions.js`): an authenticated same-origin
 * Connection fetch route (`GET/POST /api/claw-tools/sessions`) lists each connector bot with its dispatcher sessions
 * and clears one session, one bot or all bots through the native `ctx.im.sessions.reset` (the same operation as
 * `/new`). Only dispatcher sessions of current connector bots are reachable; message logs, bot configuration and
 * credentials are untouched, and the old session log stays in the session store.
 *
 * Claw tools also **ships two Agent presets and routes bot messages by sender role** (`./roles.js`): `claw-admin`
 * (full shell/file/web/skill/subagent tools) for the bot's recorded owner and `commandAdmins`, `claw-user` (safe
 * chat/web capability set) for every other sender. Each role gets its own dispatcher session
 * (`im:dispatcher:<source>:admin` / `:user`) with its own preset, context and bindings; the role listener is
 * prepended but registered before the command listener, so the command layer runs first and executes session
 * commands against the sender's role session only. A separate `systemPrompt` section supplies dispatcher guidance
 * for role sessions, and Claw's own final-answer renderer covers role sessions whose platform has no output
 * renderer. The defaults (`claw-admin` / `claw-user`) are declared by this bundle's patch as ordinary
 * `@deepseek-ai/dsh-agent-preset` rows; a bot's map entry may be set to `''` to follow that bot's native Bots-page
 * preset for the role, or to another preset id from the roster.
 *
 * Claw tools also gives IM dispatcher conversations a readable **sidebar title** (`./titles.js`): DSH's session-title
 * service only auto-titles `user/message` events whose source is `{kind:'user'}`, while IM deliveries are
 * `{kind:'im', form:'relay'}`, so Feishu/Weixin sessions (native and role) would otherwise stay "未命名". Claw tools
 * fills connector dispatcher sessions with `<bot> · <uid>` (native) or `管理员|普通用户 · <uid> · <bot>` (role) as a
 * `fallback`-sourced `session/title` event, so the uid refreshes when a shared role session gets a new speaker; a
 * manual (`user`) or automatic (`provider`) title is never overwritten. The uid comes from the live `im/message`
 * sender (recorded per chat by the frontmost command listener) and is applied on `agent/created`, on `session/event`
 * `user/message` events, at mount, and by the one-time cold/orphan backfill (only untitled sessions are resolved;
 * old logs are matched to their bot via the `<im-chat source>` envelope and to the sender via `<im-message from>`).
 *
 * Rules:
 * - Only **hosted IM sessions** are considered (`ctx.im.sessions.of(sessionId)` names one); ordinary Web sessions are
 *   never touched.
 * - Activity is any durable user message, turn or step of that session; work in progress restarts the idle window.
 * - `/compact` refuses an active agent (the command reports busy); the attempt is rescheduled, never forced.
 * - A session whose compactable history is below `minTokens` is left alone: `/compact` shadows everything except the
 *   retained last surface node, so a tiny history can only produce a summary that is not smaller (a DSH compaction
 *   error), while raw prompt pressure includes the large fixed system/tools overhead and stays high after compaction.
 *   and buys nothing.
 * - Both settings are `volatile`, so the row's configuration page edits them live: `loader/volatile-update` re-arms
 *   every timer with the new window instead of remounting the plugin.
 * - Failures are logged and retried on the next idle window, never raised into the agent.
 *
 * @module @dsh-channel/dsh-channel-claw
 */

import z from '@deepseek-ai/schemastery'
import { createClawCommands } from './commands.js'
import { createClawIdentity } from './identity.js'
import { createClawRoleOutput, createClawRoles, ROLE_PROMPT_SECTION, roleSessionInfo } from './roles.js'
import { SESSIONS_PATH, createClawSessionRoutes } from './sessions.js'
import { createClawTitles } from './titles.js'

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

/**
 * Row configuration.
 *
 * Every field is volatile: the Plugins page saves them live, the plugin reads the current reference through
 * `.get()`, and `loader/volatile-update` lets it re-arm timers and re-apply bot efforts without a remount.
 */
export const Config = z.object({
  idleMs: z.natural().role('ms').min(1_000).default(DEFAULT_IDLE_MS).volatile()
    .description('无消息多久后压缩（毫秒）'),
  minTokens: z.natural().min(0).default(DEFAULT_MIN_TOKENS).volatile()
    .description('可压缩历史低于该值时不压缩'),
  /**
   * Per-bot reasoning effort overrides, keyed by the bot's IM source id (`im-connector:bot-<hex>`).
   *
   * A map instead of one global value because every bot can run a different provider/model with different levels,
   * and one bot's choice must not leak into another. Absent/empty means the native behaviour (adapter default).
   * Validation against the model's advertised levels happens in the host plugin, so a hand-written profile value
   * that the model does not offer is skipped with a warning rather than breaking the bot's next model request.
   */
  botEffort: z.dict(z.string()).volatile().default({})
    .description('按机器人（IM source id）设置的模型思考强度；未列出的机器人跟随模型默认'),
  /**
   * Per-bot admin Agent preset, keyed by IM source id. Absent means the built-in `claw-admin` shipped by this bundle;
   * an explicit empty string means "follow the bot's native Bots-page preset" for admins. The selected preset only
   * changes which capability composition the admin's role session uses; model route/effort and cwd still come from
   * the bot's dispatcher config. The role router resolves the preset against the live `agentPresets` registry and
   * falls back to the native dispatcher when it is missing or broken.
   */
  botAdminPreset: z.dict(z.string()).volatile().default({})
    .description('按机器人设置的管理员 Agent 预设；未列出用 claw-admin，空字符串跟随 Bots 页预设'),
  /**
   * Per-bot normal-user Agent preset, keyed by IM source id. Same resolution as `botAdminPreset`: absent means the
   * built-in `claw-user`, empty string follows the bot's native Bots-page preset.
   */
  botUserPreset: z.dict(z.string()).volatile().default({})
    .description('按机器人设置的普通用户 Agent 预设；未列出用 claw-user，空字符串跟随 Bots 页预设'),
  /**
   * Default permission mode for privileged chat commands (`/stop`, `/clear`, `/new`, `/compact`, `/effort <level>`).
   *
   * `all` preserves the native default so installing Claw tools changes nothing until configured; `admins` restricts
   * those commands to `commandAdmins` plus the bot's recorded owner. Read-only commands (`/help`, `/status`,
   * `/whoami`, bare `/effort`) are always allowed, matching the native plugin's rule for `/status` and `/help`.
   */
  commandAccess: z.union(['all', 'admins']).default('all').volatile()
    .description('特权命令权限：all 所有人 / admins 仅管理员与机器人所有者'),
  /**
   * Admin sender entries: bare platform user id, `platform:userId`, or `botId|userId`. The bot's recorded owner is
   * always treated as an admin, so the person who created the bot is never locked out.
   */
  commandAdmins: z.array(z.string()).default([]).volatile()
    .description('管理员发送者 ID 列表（支持 用户ID / 平台:用户ID / botId|用户ID）'),
  /**
   * Optional per-command overrides of `commandAccess`: `{ stop: 'admins', compact: 'all', effort: 'admins' }`.
   * Keys not listed follow `commandAccess`; unknown keys are ignored by the command layer.
   */
  commandRules: z.dict(z.string()).volatile().default({})
    .description('按命令覆盖权限：{ 命令名: all | admins }，未列出的跟随全局模式'),
}).description('Claw tools 设置')

/** Read one configuration field that may be a live reference. */
function readNumber(field, fallback) {
  const value = field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/** Current privileged-command mode for the startup log (`all` unless configured to `admins`). */
function readCommandAccess(config) {
  const value = config.commandAccess !== null && typeof config.commandAccess === 'object' && typeof config.commandAccess.get === 'function'
    ? config.commandAccess.get()
    : config.commandAccess
  return value === 'admins' ? 'admins' : 'all'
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

  // ---------------------------------------------------------------------------------------------------------------
  // Bot model reasoning effort (additive: the native IM host never sets one)

  /** Prefix of a dispatcher session key; role session keys are parsed by `roleSessionInfo` from `roles.js`. */

  /** Read the per-bot effort map from the volatile reference (or a plain object in tests). */
  const effortMap = () => {
    const value = config.botEffort && typeof config.botEffort === 'object' && typeof config.botEffort.get === 'function'
      ? config.botEffort.get()
      : config.botEffort
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }

  /** The configured effort of one source id, trimmed; empty string means "follow the model default". */
  const effortFor = (sourceId) => {
    const raw = effortMap()[sourceId]
    return typeof raw === 'string' ? raw.trim() : ''
  }

  /**
   * Resolve the bot dispatcher behind one live session.
   *
   * Native (`im:dispatcher:<source id>`) and role (`im:dispatcher:<source id>:admin|user`) sessions all belong to a
   * bot's answering agents; other hosted sessions (tasks, one-shots) are left alone. `roleSessionInfo` maps the key
   * back to the bot's source id so `botEffort` applies to both role sessions as well as the native one.
   * `composition` is the session's declared provider/model/cwd — the route the effort belongs to and the route a
   * session must still be on before this plugin touches its selection.
   */
  const dispatcherOf = (sessionId) => {
    let record
    try {
      record = ctx.im.sessions.of(sessionId)
    } catch {
      return undefined
    }
    const info = roleSessionInfo(typeof record?.key === 'string' ? record.key : undefined)
    if (info === undefined) return undefined
    const composition = record.composition ?? {}
    if (typeof composition.provider !== 'string' || typeof composition.model !== 'string') return undefined
    return {
      sourceId: info.sourceId,
      role: info.role,
      provider: composition.provider,
      model: composition.model,
    }
  }

  /**
   * Efforts this plugin applied in this process, per session id.
   *
   * The map is what makes "reset to default" safe: clearing `botEffort` only reverts a recorded effort this plugin
   * itself set (and only while the selection still matches it), never a level a person chose another way. It is
   * intentionally process-local: after a restart an already-recorded effort stays in the session log until the user
   * changes the model or the session is reset.
   */
  const appliedEfforts = new Map()

  /** Cache of `provider/model -> { efforts }` or `{ error }`, cleared when the configuration changes. */
  const effortCapabilities = new Map()

  /**
   * Validate one effort against the model's advertised levels.
   *
   * `agent.model.select` documents that callers own capability validation; selecting an unknown effort would be
   * recorded into the session and only fail at request time, so the plugin checks `ctx.llm.resolveModelInfo` first
   * and skips the effort with a warning when the model does not offer it. The `llm` service is resolved optionally
   * so Claw tools still starts in a composition without it (the check then fails closed: no effort is applied).
   */
  const effortAllowed = async (provider, model, effort) => {
    const key = `${provider}\u0000${model}`
    let capabilities = effortCapabilities.get(key)
    if (capabilities === undefined) {
      try {
        const llm = ctx.get('llm')
        if (!llm || typeof llm.resolveModelInfo !== 'function') {
          capabilities = { error: 'the llm service is not available' }
        } else {
          const info = await llm.resolveModelInfo(provider, model)
          const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts.map(level => level?.id).filter(id => typeof id === 'string') : []
          capabilities = { efforts }
        }
      } catch (error) {
        capabilities = { error: error instanceof Error ? error.message : String(error) }
      }
      effortCapabilities.set(key, capabilities)
    }
    if (capabilities.error !== undefined) return { ok: false, available: [], error: capabilities.error }
    return capabilities.efforts.includes(effort)
      ? { ok: true, available: capabilities.efforts }
      : { ok: false, available: capabilities.efforts }
  }

  /**
   * Apply (or revert) the configured effort on one live dispatcher agent.
   *
   * Runs on `agent/created`, after this plugin mounts over live agents, and after a volatile configuration write.
   * The order of checks is deliberate: cheap route/config checks first, capability validation only when an effort is
   * actually configured, and every exit path leaves the selection as the user or the native host left it.
   */
  const applyBotEffort = async (agent) => {
    const model = agent?.model
    if (!model || typeof model.current !== 'function' || typeof model.select !== 'function') return
    const sessionId = agent.session?.id
    if (typeof sessionId !== 'string') return
    const dispatcher = dispatcherOf(sessionId)
    if (dispatcher === undefined) return

    const desired = effortFor(dispatcher.sourceId)
    const applied = appliedEfforts.get(sessionId)
    const current = model.current()

    // No effort configured for this bot. Only undo an effort this plugin set earlier in this process; anything else
    // (adapter default, a person's manual /model choice) stays untouched.
    if (desired === '') {
      if (
        applied !== undefined
        && current !== undefined
        && current.provider === applied.provider
        && current.model === applied.model
        && current.reasoningEffort === applied.effort
      ) {
        try {
          model.select({ provider: current.provider, model: current.model })
          appliedEfforts.delete(sessionId)
          ctx.logger.info(`dsh-channel-claw: cleared reasoning effort on ${dispatcher.sourceId} (${sessionId})`)
        } catch (error) {
          ctx.logger.warn(`dsh-channel-claw: could not clear reasoning effort on ${sessionId}: ${String(error)}`)
        }
      }
      return
    }

    if (current === undefined) return
    // Respect an explicit route change: if the session is no longer on the dispatcher's declared provider/model,
    // effort configured for that route does not apply.
    if (current.provider !== dispatcher.provider || current.model !== dispatcher.model) {
      if (applied !== undefined) appliedEfforts.delete(sessionId)
      return
    }

    const allowed = await effortAllowed(dispatcher.provider, dispatcher.model, desired)
    if (!allowed.ok) {
      const reason = allowed.error !== undefined
        ? allowed.error
        : `available levels: ${allowed.available.length > 0 ? allowed.available.join(', ') : 'none'}`
      ctx.logger.warn(`dsh-channel-claw: reasoning effort "${desired}" is not offered by ${dispatcher.provider}/${dispatcher.model} (${reason}); ${sessionId} left unchanged`)
      return
    }

    // Already at the requested level: record ownership only when this plugin applied it before, so a manual choice
    // that happens to equal the configured value is not later cleared by a config reset.
    if (current.reasoningEffort === desired) {
      if (applied !== undefined) {
        appliedEfforts.set(sessionId, { provider: dispatcher.provider, model: dispatcher.model, effort: desired })
      }
      return
    }

    try {
      model.select({ provider: current.provider, model: current.model, reasoningEffort: desired })
      appliedEfforts.set(sessionId, { provider: dispatcher.provider, model: dispatcher.model, effort: desired })
      ctx.logger.info(`dsh-channel-claw: set reasoning effort "${desired}" on ${dispatcher.sourceId} (${sessionId})`)
    } catch (error) {
      ctx.logger.warn(`dsh-channel-claw: could not set reasoning effort on ${sessionId}: ${String(error)}`)
    }
  }

  /** Re-evaluate every live agent after a configuration change (capability cache is cleared by the caller). */
  const refreshLiveEfforts = async () => {
    for (const agent of ctx.agents.list()) {
      try {
        await applyBotEffort(agent)
      } catch (error) {
        ctx.logger.warn(`dsh-channel-claw: reasoning effort refresh failed for ${agent?.session?.id}: ${String(error)}`)
      }
    }
  }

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

  /**
   * History tokens an idle `/compact` would actually shadow: the current surface minus a leading system prompt and
   * the one retained tail node. Manual/idle compaction retains no token budget, so DSH selects every earlier surface
   * node (region.ts `selectCompactableRange(..., 0)`); using that sum avoids summarising a tiny checkpoint/tail that
   * can never shrink, while `contextPressure` (latest provider prompt size) includes the large fixed system/tools
   * overhead and can stay above `minTokens` even when the compactable history is tiny. Returns undefined when the
   * token meter or its `measure` API is unavailable, so the caller can fall back to the pressure check.
   */
  const compactableTokensOf = (agent) => {
    try {
      const tokenMeter = ctx.get('tokenMeter')
      if (!tokenMeter || typeof tokenMeter.measure !== 'function') return undefined
      const measurement = tokenMeter.measure(agent.session)
      const nodes = Array.isArray(measurement?.nodes) ? measurement.nodes : []
      if (nodes.length === 0) return 0
      let first = 0
      try {
        if (agent.session.eventAt?.(nodes[0].seq)?.type === 'system/message') first = 1
      } catch {
        // Without event lookup, count from the first node; still a useful lower bound for the size gate.
      }
      let tokens = 0
      for (let index = first; index < nodes.length - 1; index += 1) tokens += Number(nodes[index]?.tokens) || 0
      return tokens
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
    const compactable = compactableTokensOf(agent)
    const historyTokens = compactable ?? pressureOf(agent)
    const minTokens = minTokensOf()
    if (historyTokens !== undefined && minTokens > 0 && historyTokens < minTokens) {
      ctx.logger.info(`dsh-channel-claw: skipped ${sessionId} (compactable ${historyTokens} < ${minTokens} tokens)`)
      return
    }
    if (compactable === 0) {
      ctx.logger.info(`dsh-channel-claw: skipped ${sessionId} (no compactable history)`)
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

  // Chat commands, permission layer and role-preset routing. Both are prepended `im/message` listeners; Cordis
  // unshifts prepended listeners, so the command listener registered *second* runs first: commands are answered or
  // gated before the role router, and only messages the command layer declines reach role routing. Disposing this
  // plugin removes both listeners and leaves the native commands/dispatcher in charge.
  const identity = createClawIdentity(ctx, config)
  const roles = createClawRoles(ctx, config, { identity })
  const clawCommands = createClawCommands(ctx, config, { identity, roles })
  const titles = createClawTitles(ctx)
  let roleListener
  let commandListener
  const unmountMessageListeners = () => {
    if (roleListener !== undefined) {
      try { roleListener() } catch {}
      roleListener = undefined
    }
    if (commandListener !== undefined) {
      try { commandListener() } catch {}
      commandListener = undefined
    }
  }
  const mountMessageListeners = () => {
    unmountMessageListeners()
    // Role router first, command layer second: unshift order means the command layer ends up in front and runs first.
    roleListener = ctx.on('im/message', (event, next) => roles.handle(event, next), { prepend: true })
    // The frontmost listener also records the live sender id for the session-title uid; observeMessage has no effect
    // on routing and the command layer still sees every message first.
    commandListener = ctx.on('im/message', (event, next) => {
      try { titles.observeMessage(event) } catch {}
      return clawCommands.handle(event, next)
    }, { prepend: true })
  }
  mountMessageListeners()
  // The native `im-session-commands` plugin also prepends its listener. Loader entries mount concurrently and a
  // reload/toggle of that row prepends it again *in front of* ours, which would let native `/help`, `/status`, `/new`,
  // `/stop` and `/compact` run before the Claw permission gate and role scoping. Re-prepend whenever a
  // `session-commands` fiber becomes active so Claw deterministically judges first without depending on load timing.
  const nativeOrderListener = ctx.on('internal/status', (fiber) => {
    if (fiber?.state !== 2) return
    const nativeCommands = fiber?.runtime?.name === 'session-commands'
      || fiber?.entry?.options?.id === 'im-session-commands'
    if (!nativeCommands) return
    mountMessageListeners()
    ctx.logger?.info?.('dsh-channel-claw: native session-commands became active; command/role listeners re-prepended ahead of it')
  })

  // Dispatcher guidance for role sessions. The native `im:dispatcher` section (order 81) only knows native
  // dispatchers; this section returns the bot's dispatch prompt for role sessions and an empty string otherwise.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['systemPrompt'], (scope) => {
        scope.effect(() => scope.systemPrompt.section({
          name: ROLE_PROMPT_SECTION.name,
          order: ROLE_PROMPT_SECTION.order,
          interpolate: false,
          text: ({ agent }) => roles.promptFor(agent),
        }), 'dsh-channel-claw: role dispatcher prompt section')
      })
    } catch (error) {
      ctx.logger.warn(`dsh-channel-claw: role prompt section unavailable: ${String(error)}`)
    }
  }

  // Claw's final-answer fallback for role sessions without another output renderer. Native sessions keep their own
  // output; only sessions recording `claw-role-answer` run this renderer.
  let disposeRoleOutput
  try {
    disposeRoleOutput = createClawRoleOutput(ctx)
  } catch (error) {
    ctx.logger.warn(`dsh-channel-claw: role answer renderer unavailable: ${String(error)}`)
  }

  const disposers = [
    () => { unmountMessageListeners() },
    nativeOrderListener,
    ...(typeof disposeRoleOutput === 'function' ? [disposeRoleOutput] : []),
    // Any real activity of a hosted session restarts its idle window: a user message, a turn, or a step. An IM
    // user/message also refreshes the session-title uid (the live sender map is already populated by observeMessage).
    // Replacement/system messages are not activity: the checkpoint `/compact` synthesizes (source.kind
    // 'compact-checkpoint') and turn runtime-context snapshots must not re-arm the timer, otherwise a successful idle
    // compaction would schedule itself again 30 minutes later with no new conversation and re-summarise its own
    // checkpoint (which fails when the new summary is not smaller than the shadowed checkpoint).
    ctx.on('session/event', (session, event) => {
      if (event.type === 'user/message') {
        try { titles.observeSessionMessage(session, event) } catch {}
      }
      const sourceKind = event.type === 'user/message' ? event.data?.source?.kind : undefined
      const realUserMessage = event.type === 'user/message'
        && sourceKind !== 'compact-checkpoint'
        && sourceKind !== 'runtime-context'
      if (realUserMessage || event.type === 'turn/start' || event.type === 'turn/end') {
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
      appliedEfforts.delete(agent.session.id)
    }),
    // Fill/refresh the sidebar title of a newly opened dispatcher agent (native or role). IM deliveries are
    // `im/relay` messages, which the session-title service never auto-titles; a manual/automatic title is preserved
    // by titles.js and a fallback title gets the latest sender uid. Errors never fail agent creation.
    ctx.on('agent/created', async ({ agent }) => {
      try {
        await titles.titleAgent(agent)
      } catch (error) {
        ctx.logger.warn(`dsh-channel-claw: session title hook failed for ${agent?.session?.id}: ${String(error)}`)
      }
    }),
    // Apply the bot's configured thinking level to a newly opened dispatcher agent before its first turn. The
    // listener is serial and awaited by the agent registry, so `select` lands before any request is prepared; an
    // error here must never fail agent creation (the native host owns creation), hence the catch.
    ctx.on('agent/created', async ({ agent }) => {
      try {
        await applyBotEffort(agent)
      } catch (error) {
        ctx.logger.warn(`dsh-channel-claw: reasoning effort hook failed for ${agent?.session?.id}: ${String(error)}`)
      }
    }),
    // A configuration page write commits volatile fields in place: re-arm the timers with the new window and
    // re-evaluate bot efforts on live agents (clearing the capability cache so a model change re-validates).
    ctx.on('loader/volatile-update', (paths) => {
      const changed = Array.isArray(paths) ? paths.map(path => path?.[0]) : []
      const any = changed.length === 0
      const timerChanged = any || changed.some(field => field === 'idleMs' || field === 'minTokens')
      const effortChanged = any || changed.some(field => field === 'botEffort')
      const presetsChanged = any || changed.some(field => field === 'botAdminPreset' || field === 'botUserPreset')
      if (presetsChanged) {
        roles.invalidatePresetCache()
        ctx.logger.info('dsh-channel-claw: role Agent preset configuration updated')
      }
      if (timerChanged) {
        ctx.logger.info(`dsh-channel-claw: configuration updated (idle ${idleMsOf()} ms, min ${minTokensOf()} tokens)`)
        rescheduleAll()
      }
      if (effortChanged) {
        effortCapabilities.clear()
        ctx.logger.info('dsh-channel-claw: bot reasoning effort configuration updated')
        void refreshLiveEfforts()
      }
    }),
  ]

  // Sessions that were already live when this plugin mounted (a reload) start their window now, and their
  // dispatcher agents pick up any configured effort (idempotent: an equal recorded selection is a no-op).
  for (const agent of ctx.agents.list()) {
    if (hosted(agent.session.id)) schedule(agent.session.id)
  }
  void refreshLiveEfforts()

  // Existing dispatcher sessions (created before this feature, or by another path) get their sidebar titles once the
  // web session services are ready: live agents are titled directly, and cold untitled sessions are resolved for the
  // title append only (the controller's list tells which already have a title, so titled conversations are not
  // reopened). A composition without sessionController/sessionTitle simply keeps the agent/created hook.
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['sessionTitle', 'sessionController'], (scope) => {
        scope.effect(() => {
          let cancelled = false
          const timer = setTimeout(() => {
            if (cancelled) return
            void (async () => {
              try {
                const live = await titles.titleLiveAgents()
                const backfilled = await titles.backfill(scope.get('sessionController'))
                const changed = live.renamed + backfilled.renamed
                const errors = live.errors + backfilled.errors
                if (changed > 0 || errors > 0) {
                  ctx.logger.info(
                    `dsh-channel-claw: session titles updated (live=${live.renamed}, backfilled=${backfilled.renamed}, `
                    + `resolved=${backfilled.resolved}, titled=${backfilled.titled}, skipped=${backfilled.skipped}, errors=${errors})`,
                  )
                }
              } catch (error) {
                ctx.logger.warn(`dsh-channel-claw: session title backfill failed: ${String(error)}`)
              }
            })()
          }, 400)
          return () => {
            cancelled = true
            clearTimeout(timer)
          }
        }, 'dsh-channel-claw: session title backfill')
      })
    } catch (error) {
      ctx.logger.warn(`dsh-channel-claw: session title backfill unavailable: ${String(error)}`)
    }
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
    // Bot-session maintenance API for the configuration page: optional Connection service, authenticated same-origin
    // fetch route (GET list / POST clear). Without a web connection there is simply no HTTP surface.
    try {
      ctx.inject(['connection'], (scope) => {
        const routes = createClawSessionRoutes(scope)
        scope.effect(() => scope.connection.fetch.register({
          path: SESSIONS_PATH,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: request => routes.fetch(request),
        }), 'dsh-channel-claw: bot session routes')
      })
    } catch {
      // A composition without Connection keeps the plugin fully functional.
    }
  }

  ctx.logger.info(`dsh-channel-claw: watching hosted IM sessions (idle ${idleMsOf()} ms, min ${minTokensOf()} tokens)`)
  ctx.logger.info(`dsh-channel-claw: chat commands active (privileged: ${readCommandAccess(config)})`)
  ctx.logger.info('dsh-channel-claw: role presets active (defaults: claw-admin for admins, claw-user for others)')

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
