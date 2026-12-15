/**
 * The `text` mode: plain text plus one media message per picture/file/voice/video.
 *
 * Weixin bot chats render UTF-8 text and the four media item kinds; there is no rich-text dialect, no markdown
 * rendering and no in-place edit. Everything else takes the core fallback table, which turns rich elements into
 * their text equivalent (a link becomes its URL, a table becomes lines, and so on) without losing text.
 *
 * The mode's three stages:
 * - element handlers produce a node stream (`string` runs, block boundaries, media nodes);
 * - `assemble` folds runs into text drafts split at the platform's message bound and gives every media node its own
 *   draft, which keeps each platform request to one `item_list` entry;
 * - `serialize` returns the request body shape `bot.sendPayload` turns into a `sendmessage` call.
 *
 * Design notes:
 * - **Media gets its own draft and its own request.** Weixin `sendmessage` carries an `item_list`, but the backend's
 *   media handling is per-message; mixing an image and a caption into one request has no reliable rendering across
 *   clients. Emitting one draft per media node and flushing surrounding text keeps every platform request to one
 *   entry, at the cost of a few more messages — the same shape the reference client sends.
 * - **The length bound is applied at serialize time, not before.** `assemble` keeps text runs and splits them at
 *   `MAX_TEXT_CHARS` after collapsing blank lines, so the mode never asks the platform to truncate. `MAX_PARTS`
 *   bounds total requests per publication so a pathological document cannot fan out into hundreds of messages.
 * - **A missing upload throws.** `serialize` is the last point where a media placeholder still lacks its resolved
 *   upload key; silently sending text without the attachment would drop the agent's intent, so this is a loud error.
 *
 * @module @dsh-channel/im-adapter-weixin/modes/text
 */

import { h, toText } from '@deepseek-ai/cordis-plugin-im-core'
import { ElementRegistry, defineMode } from '@deepseek-ai/cordis-plugin-im-core'

/** Longest text one Weixin message carries (a conservative bound; the backend also enforces its own). */
export const MAX_TEXT_CHARS = 4000

/** Largest number of platform messages one logical publication may use. */
const MAX_PARTS = 20

/** One media element: becomes its own platform message. */
export function mediaNode(el, ctx) {
  // Element `type` is the IM core's platform-neutral name; the media kind and label add what the platform message
  // wants to show. `ctx.resource(kind, src, meta)` creates the placeholder the core uploads before serialize runs.
  const kind = el.type === 'img' ? 'image' : el.type === 'audio' ? 'audio' : el.type === 'video' ? 'video' : 'file'
  const meta = {
    ...(el.attrs.name ? { name: el.attrs.name } : {}),
    ...(el.attrs.mime ? { mime: el.attrs.mime } : {}),
    ...(el.attrs.duration ? { duration: el.attrs.duration } : {}),
    ...(el.attrs.width ? { width: el.attrs.width } : {}),
    ...(el.attrs.height ? { height: el.attrs.height } : {}),
  }
  const label = kind === 'image' ? '[图片]' : kind === 'audio' ? '[语音]' : kind === 'video' ? '[视频]' : `[文件] ${el.attrs.name ?? ''}`.trim()
  return { kind: 'media', tag: el.type, mediaKind: kind, ref: ctx.resource(kind, el.attrs.src, meta), label, path: ctx.stableId(el) }
}

/** A block boundary in the node stream. */
const BLOCK = Object.freeze({ kind: 'block' })

/** Whether a node is the block marker. */
const isBlock = node => typeof node === 'object' && node.kind === 'block'

/** Whether a node is a media node. */
const isMedia = node => typeof node === 'object' && node.kind === 'media'

/** Fold nodes into draft bodies: text runs merged with newlines, media split out in order. */
function assemble(nodes, _envelope, ctx) {
  /** @type {any[]} */
  const drafts = []
  /** @type {string[]} */
  let run = []
  let runLength = 0
  const flush = () => {
    const text = run.join('').replace(/\n{3,}/g, '\n\n').trim()
    run = []
    runLength = 0
    if (!text) return
    for (let offset = 0; offset < text.length; offset += MAX_TEXT_CHARS) {
      drafts.push({ kind: 'text', text: text.slice(offset, offset + MAX_TEXT_CHARS) })
    }
  }
  for (const node of nodes) {
    if (typeof node === 'string') {
      run.push(node)
      runLength += node.length
      // Flush early once a run crosses the bound: the next string nodes continue in a fresh draft, which keeps the
      // output ASCII/UTF-16 safe at the split point (slicing is by code unit like the core's own limit accounting).
      if (runLength >= MAX_TEXT_CHARS) flush()
    } else if (isBlock(node)) {
      run.push('\n')
    } else if (isMedia(node)) {
      // Flush pending text before the media so document order survives message splitting, then queue the media as
      // its own draft.
      flush()
      drafts.push({ kind: 'media', tag: node.tag, mediaKind: node.mediaKind, ref: node.ref, label: node.label })
    } else {
      // Unknown node (a rich element the host rendered as an object): keep its label if it has one instead of
      // dropping the attachment/mention entirely.
      const text = String(node?.label ?? '')
      if (text) run.push(text)
    }
  }
  flush()
  if (drafts.length === 0) drafts.push({ kind: 'text', text: '' })
  const parts = []
  for (const draft of drafts) {
    if (draft.kind === 'text' && !draft.text.trim()) continue
    parts.push(draft)
  }
  return (parts.length > 0 ? parts : [{ kind: 'text', text: '' }]).slice(0, MAX_PARTS)
}

/** Serialize one draft into the payload `sendPayload` consumes. */
function serialize(msg, _ctx) {
  const draft = msg.draft
  if (draft.kind === 'text') return { kind: 'text', text: draft.text }
  // The core uploads every resource placeholder before serialize; a missing key means the upload failed silently and
  // sending only the label would misrepresent the message.
  const resolved = msg.resolved.get(draft.ref)
  if (!resolved) throw new Error('weixin text mode: media resource was not uploaded')
  return { kind: 'media', mediaKind: draft.mediaKind, tag: draft.tag, key: resolved.key, label: draft.label }
}

const elements = new ElementRegistry()
  .register('text', el => el.attrs.content)
  .register('p', (el, ctx) => [...ctx.render(el.children), BLOCK])
  .register('br', () => '\n')
  .register('img', mediaNode, { variants: ['inline'] })
  .register('audio', mediaNode)
  .register('video', mediaNode)
  .register('file', mediaNode)

/** The mode object handed to the adapter. */
export const textMode = defineMode()({
  id: 'text',
  elements,
  limits: {
    'limit.text.chars': MAX_TEXT_CHARS,
    'limit.message.parts': MAX_PARTS,
  },
  assemble,
  serialize,
})

/** Re-exported for tests and for the adapter's media labels. */
export { toText }
