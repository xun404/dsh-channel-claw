/**
 * Weixin answer delivery and the routing that makes it possible.
 *
 * The reference channel (`Tencent/openclaw-weixin`) delivers an agent's final answer to the chat automatically: the
 * answer is the turn's output, not a tool call. The official DSH IM host leaves that choice to `spec.output`: with
 * `output: 'none'` an agent must call `im_reply`, and a model that forgets the call leaves the user with no answer.
 * This module closes that gap for Weixin only:
 *
 * - **Routing.** One `im/message` listener claims the addressed messages of a `weixin` bot and hands them to the same
 *   dispatcher session the official dispatcher would use (`im:dispatcher:<source id>`, same composition, accumulated
 *   chat bindings, same delivery mode and `<im-chat …/>` header), but records `output: 'weixin-answer'`.
 * - **Answer renderer.** At the end of a completed turn it publishes the assistant's final text if the turn sent
 *   nothing itself. A turn that used `im_reply`/`im_send` already published an own message, so the fallback stays
 *   silent and no duplicate arrives.
 *
 * Commands still run first: `im-session-commands` listens before this plugin, so `/stop`, `/new`, … never reach here.
 *
 * Design notes (the non-obvious parts):
 * - **Why route here at all instead of using the host's default dispatcher?** The host's dispatcher records
 *   `output: 'none'` unless the bot's dispatch config says otherwise; for Weixin the reference behaviour is that the
 *   turn's final text reaches the chat. Re-implementing the small piece of routing (session key, composition, chat
 *   bindings, `<im-chat/>` header) keeps the rest of the host's dispatcher semantics intact while only changing the
 *   output id. The server-side (admin) dispatcher still handles bots with no `event.source.dispatch`.
 * - **The listener claims a message only after the dispatcher exists.** Bots without a configured dispatcher fall
 *   through to the host's own handling (`next()`), so "only receive, never answer" stays the default for them.
 * - **A session is claimed exactly once per message.** `im.sessions.deliveredTo(key, message.key)` is checked before
 *   `deliver`; on a retried `im/message` (for example after a transient failure upstream) the prior session is
 *   returned instead of duplicating the user turn. Per-key serial queues also stop two concurrent messages from
 *   racing the dispatcher's `ensure`/`reset` writes on one record.
 * - **The composition is compared structurally.** When the user edits the bot's dispatch (model, preset, cwd), the
 *   stored dispatcher record's composition no longer matches; the host would reset its own session on that change,
 *   so this listener resets with the same reason code before ensuring. `isDeepStrictEqual` avoids a spurious reset on
 *   every message when nothing changed.
 * - **Answer fallback detection is two-pronged.** The primary signal is the `im/stored` event: any self-authored
 *   message stored since just before the turn started means the turn answered itself (through `im_reply`/`im_send`/
 *   `im_send_file`). Event ordering is not a proof — `im/stored` may land slightly after the turn-end callback — so
 *   the history's latest message is checked as well, and a 2 s grace window before `startedAt` covers a message
 *   appended while the turn was being prepared. Both checks are conservative: a false positive only means "no
 *   duplicate", while a false negative would send the answer twice, which is worse.
 * - **Only text is auto-published, not reasoning/tool traces.** `finalText` joins text segments only; a turn that
 *   did nothing but call tools has no final text and stays silent. Families that need media over the fallback should
 *   keep using `im_send_file` (tracked by the same own-message signal).
 * - **Published text is wrapped in `markdown`.** The Weixin adapter's `text` mode renders a markdown element through
 *   the core fallback table as plain text, matching how the host's own responses reach the mode; sending `markdown`
 *   keeps the content model consistent with the rest of the dispatcher path.
 * - **`delivery` defaults to `steer`.** That matches the host dispatcher's default for an active turn; the bot's
 *   `dispatch.delivery` setting still wins.
 *
 * @module @dsh-channel/im-connector-weixin/answer
 */

import { isDeepStrictEqual } from 'node:util'
import { h } from '@deepseek-ai/cordis-plugin-im-core'

/** Renderer id recorded on the dispatcher sessions of this channel. */
export const WEIXIN_ANSWER_OUTPUT = 'weixin-answer'

/** Owner name of the dispatcher session (the host's `ImDispatchers` owns sessions under the same name). */
const DISPATCHER_OWNER = 'dispatcher'

/** Reset reason of a dispatcher session whose composition changed. */
const COMPOSITION_RESET_REASON = 'dispatcher:composition'

/** A published message whose send finished this close to the turn start counts as this turn's own answer. */
const OWN_ANSWER_GRACE_MS = 2_000

/** Escape one attribute value of the `<im-chat …/>` header. */
function escapeAttribute(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** The header the host puts before a dispatched message. */
function chatHeader(chat) {
  return `<im-chat key="${escapeAttribute(chat.key)}" source="${escapeAttribute(String(chat.source))}" `
    + `type="${escapeAttribute(chat.ref.type)}" />`
}

/** Session key of one source's dispatcher, identical to the host's own key. */
function dispatcherKey(sourceId) {
  return `im:dispatcher:${String(sourceId)}`
}

/** The composition a dispatcher records, from its configured dispatch. */
function compositionOf(dispatch) {
  return {
    agentPreset: dispatch.agentPreset,
    cwd: dispatch.cwd,
    provider: dispatch.provider,
    model: dispatch.model,
    ...dispatch.restrict === undefined ? {} : { restrict: dispatch.restrict },
  }
}

/** The known bindings with the event's chat added (or its write grant refreshed); the first chat is the home. */
function bindingsWith(bindings, event) {
  const chat = event.message.chat.key
  const writable = event.source.writable
  if (bindings.some(binding => binding.chat === chat)) {
    return bindings.map(binding => (binding.chat === chat ? { ...binding, writable } : binding))
  }
  return [...bindings, { chat, writable, ...bindings.length === 0 ? { home: true } : {} }]
}

/** The assistant text of one turn's activity, reasoning excluded. */
function finalText(activity) {
  const parts = []
  for (const segment of activity.segments) {
    if (segment.kind === 'text' && segment.text) parts.push(segment.text)
  }
  return parts.join('').trim()
}

/**
 * Register the routing listener, the answer renderer and the own-message index.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context carrying `im`.
 * @returns {() => void} disposer of everything registered here.
 */
export function registerWeixinAnswer(ctx) {
  const im = ctx.im
  /** Latest own (bot) publication per chat, used to tell "the turn already answered" from "it did not". */
  const lastSelfAt = new Map()
  /** Serialized dispatcher updates per session key (chats dispatch in parallel; one record is written at a time). */
  const queues = new Map()

  /**
   * Run one record update after every earlier update of the same session key.
   *
   * `im.sessions.ensure`/`reset` read-modify-write one record; two chats of the same bot can dispatch concurrently,
   * so an unserialized pair could lose one chat's binding. The chain swallows rejections in the stored tail so one
   * failed update does not poison later messages; the caller still sees `next`'s rejection.
   */
  const runSerial = (key, update) => {
    const previous = queues.get(key) ?? Promise.resolve()
    const next = previous.then(update, update)
    queues.set(key, next.catch(() => {}))
    return next
  }

  const ensureSession = (event, dispatch) => {
    const key = dispatcherKey(event.source.id)
    const composition = compositionOf(dispatch)
    return runSerial(key, async () => {
      let known = im.sessions.get(key)
      // The user changed the bot's dispatch (preset, model, cwd, restriction): the session must restart on the new
      // composition, with the same reason the host uses for its own dispatcher so logs and resets stay comparable.
      // `expectedGeneration` surfaces a concurrent reset instead of clobbering it.
      if (known !== undefined && !isDeepStrictEqual(known.composition, composition)) {
        await im.sessions.reset(key, COMPOSITION_RESET_REASON, { expectedGeneration: known.generation })
        known = im.sessions.get(key)
      }
      return im.sessions.ensure({
        key,
        owner: DISPATCHER_OWNER,
        composition,
        bindings: bindingsWith(known?.bindings ?? [], event),
        output: WEIXIN_ANSWER_OUTPUT,
      })
    })
  }

  /**
   * Publish the final text of one completed turn unless the turn answered itself.
   *
   * Order of checks matters: cheapest and most common first (`status`, text, own-message map), then the history read
   * as a second opinion. Only a completed turn with assistant text can fall back; an aborted or failed turn must not
   * publish a partial answer. The two own-message checks are deliberately redundant (see the module header): a
   * duplicate is a visible bug for the user, while a skipped fallback is only the rare model omission this exists for.
   */
  const publishFinal = async (activity, io) => {
    if (activity.status !== 'done') return
    const text = finalText(activity)
    if (!text) return
    const chat = String(io.chat)
    const since = activity.startedAt - OWN_ANSWER_GRACE_MS
    if ((lastSelfAt.get(chat) ?? 0) >= since) return
    try {
      const tail = im.history?.latest?.(chat)
      if (tail?.sender?.self === true && (tail.time ?? 0) >= since) return
    } catch {
      // A history read must never block the fallback.
    }
    try {
      await io.send(h('message', h('markdown', { content: text })))
    } catch (error) {
      ctx.logger?.warn?.(`weixin: final answer delivery failed: ${String(error)}`)
    }
  }

  const disposers = [
    // The output id is the contract recorded on the dispatcher session: its renderer runs at the end of every turn of
    // that session. `begin` returns the per-turn handle; the adapter does no streaming (Weixin has no in-place edit),
    // so only `end` does work, and only if the turn completed without its own delivery.
    im.outputs.register({
      id: WEIXIN_ANSWER_OUTPUT,
      begin(activity, io) {
        return {
          update() {},
          end(latest) {
            return publishFinal(latest, io)
          },
        }
      },
    }),
    // Self-authored messages include agent sends through `im_reply` (the normal path) and any system notice delivered
    // by the bot. The map keeps the latest time per chat; `publishFinal` compares against the turn's start minus the
    // grace window. `time` can be absent on synthetic events, hence the Date.now() fallback.
    ctx.on('im/stored', (message) => {
      if (message?.sender?.self !== true) return
      const key = message.chat?.key
      if (key === undefined) return
      lastSelfAt.set(String(key), Math.max(lastSelfAt.get(String(key)) ?? 0, message.time ?? Date.now()))
    }),
    ctx.on('im/message', async (event, next) => {
      if (event?.bot?.platform !== 'weixin') return next()
      const message = event.message
      // Own messages and messages not addressed to the bot are never claimed; leaving them `next()` lets the host's
      // dispatcher (if another listener exists) make its own decision.
      if (message.sender.self || !message.addressed) return next()
      // No dispatcher configured for this bot: let the host handle it, preserving "receive but do not answer".
      const dispatch = event.source.dispatch
      if (dispatch === undefined) return next()
      const key = dispatcherKey(event.source.id)
      const record = await ensureSession(event, dispatch)
      // Idempotency: a retried dispatch for the same message key returns the session that already took it instead of
      // feeding the same user turn twice.
      const prior = im.sessions.deliveredTo(key, message.key)
      if (prior !== undefined) return { kind: 'handled', by: WEIXIN_ANSWER_OUTPUT, sessions: [prior] }
      // `header` is the `<im-chat/>` envelope the agent prompt expects; `media: true` passes through attachments and
      // quoted references; `mode` is how the turn joins an active one — steer keeps the host default.
      await event.deliver(record.sessionId, {
        mode: dispatch.delivery ?? 'steer',
        media: true,
        header: chatHeader(message.chat),
      })
      return { kind: 'handled', by: WEIXIN_ANSWER_OUTPUT, sessions: [record.sessionId] }
    }),
  ]

  ctx.logger?.info?.('weixin: answer renderer registered; weixin messages are routed to it')
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {}
    }
  }
}
