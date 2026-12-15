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
      if (runLength >= MAX_TEXT_CHARS) flush()
    } else if (isBlock(node)) {
      run.push('\n')
    } else if (isMedia(node)) {
      flush()
      drafts.push({ kind: 'media', tag: node.tag, mediaKind: node.mediaKind, ref: node.ref, label: node.label })
    } else {
      // Unknown node: keep its text if it has one.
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
