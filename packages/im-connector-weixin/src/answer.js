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

  /** Publish the final text of one completed turn unless the turn answered itself. */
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
    ctx.on('im/stored', (message) => {
      if (message?.sender?.self !== true) return
      const key = message.chat?.key
      if (key === undefined) return
      lastSelfAt.set(String(key), Math.max(lastSelfAt.get(String(key)) ?? 0, message.time ?? Date.now()))
    }),
    ctx.on('im/message', async (event, next) => {
      if (event?.bot?.platform !== 'weixin') return next()
      const message = event.message
      if (message.sender.self || !message.addressed) return next()
      const dispatch = event.source.dispatch
      if (dispatch === undefined) return next()
      const key = dispatcherKey(event.source.id)
      const record = await ensureSession(event, dispatch)
      const prior = im.sessions.deliveredTo(key, message.key)
      if (prior !== undefined) return { kind: 'handled', by: WEIXIN_ANSWER_OUTPUT, sessions: [prior] }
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
