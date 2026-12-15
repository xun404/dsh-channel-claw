/**
 * Inbound decoding: one `WeixinMessage` becomes one IM core `Session`.
 *
 * The element tree stays structured (never flattened): a text item is a `text` run, a picture/file/voice/video is
 * a media element whose `src` is the bot's `satori:` resource URL, and a quoted message becomes a `quote` element
 * with the excerpt the platform gave. `referrer` carries the per-message `context_token`, which the adapter needs
 * verbatim to answer that conversation.
 *
 * @module @dsh-channel/im-adapter-weixin/decode
 */

import { h, Session } from '@deepseek-ai/cordis-plugin-im-core'

/** `MessageItemType` of the wire protocol. */
export const ITEM_TYPE = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
  TOOL_CALL_START: 11,
  TOOL_CALL_RESULT: 12,
}

/** `MessageType`: a message from the bot itself must not be answered. */
const MESSAGE_TYPE_BOT = 2

/** Bounded media cache so a resource URL still resolves after the event was dispatched. */
const MEDIA_CACHE_LIMIT = 512

/** Media element kind of one item type. */
function mediaKindOf(type) {
  switch (type) {
    case ITEM_TYPE.IMAGE:
      return 'image'
    case ITEM_TYPE.VOICE:
      return 'audio'
    case ITEM_TYPE.VIDEO:
      return 'video'
    case ITEM_TYPE.FILE:
      return 'file'
    default:
      return undefined
  }
}

/** Plain text of one item list, used for quote excerpts and command detection. */
export function textOfItems(items) {
  if (!Array.isArray(items)) return ''
  const parts = []
  for (const item of items) {
    if (item?.type === ITEM_TYPE.TEXT && typeof item.text_item?.text === 'string') parts.push(item.text_item.text)
  }
  return parts.join('')
}

/** One-line description of a non-text item. */
function describeItem(item, kind) {
  switch (kind) {
    case 'image':
      return '[图片]'
    case 'video':
      return '[视频]'
    case 'audio':
      return item?.voice_item?.text ? `[语音] ${item.voice_item.text}` : '[语音]'
    case 'file':
      return `[文件] ${item?.file_item?.file_name ?? ''}`.trim()
    default:
      return '[消息]'
  }
}

/**
 * Build the model-facing content of one wire message.
 *
 * Media elements are emitted with a `satori:` source; {@link WeixinBot.getResource} downloads and decrypts them
 * lazily, which is what lets the IM host decide whether a download is wanted at all.
 *
 * @param {object} bot the receiving bot (for `getInternalUrl`).
 * @param {any} message wire message.
 * @returns {import('@deepseek-ai/cordis-plugin-im-core').Element<'message'>}
 */
export function contentOfMessage(bot, message) {
  const children = []
  const items = Array.isArray(message.item_list) ? message.item_list : []

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const type = item?.type
    if (type === ITEM_TYPE.TEXT) {
      const text = item?.text_item?.text
      if (typeof text === 'string' && text) children.push(h.text(text))
      const ref = item?.ref_msg
      if (ref && typeof ref.title === 'string' && ref.title) {
        children.push(h('quote', h.text(ref.title)))
      }
      continue
    }
    const kind = mediaKindOf(type)
    if (kind) {
      const src = bot.getInternalUrl(`/media/${encodeURIComponent(String(message.message_id ?? message.client_id ?? ''))}/${index}`)
      const name = kind === 'file' ? item?.file_item?.file_name : undefined
      const attrs = { src, ...(typeof name === 'string' && name ? { name } : {}) }
      if (kind === 'image') children.push(h('img', attrs))
      else if (kind === 'audio') children.push(h('audio', attrs))
      else if (kind === 'video') children.push(h('video', attrs))
      else children.push(h('file', attrs))
      continue
    }
    // Unknown item families keep a readable placeholder rather than dropping silently.
    children.push(h.text(describeItem(item, 'unknown')))
  }

  if (children.length === 0) children.push(h.text(textOfItems(items) || '[消息]'))
  return h('message', children)
}

/**
 * Remember the media items of one message so its resource URL keeps resolving.
 * @param {Map<string, any[]>} cache bounded cache.
 * @param {any} message wire message.
 */
export function rememberMedia(cache, message) {
  const id = String(message?.message_id ?? message?.client_id ?? '')
  if (!id) return
  const items = (Array.isArray(message.item_list) ? message.item_list : []).filter(item => mediaKindOf(item?.type))
  if (items.length === 0) return
  cache.set(id, items)
  while (cache.size > MEDIA_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * Decode one wire message into the session to publish.
 *
 * @param {object} bot the receiving bot.
 * @param {any} message wire message.
 * @param {number} [now] decode time.
 * @returns {import('@deepseek-ai/cordis-plugin-im-core').Session | undefined} the session, or none for a message
 *   the bot wrote itself or one without an id.
 */
export function decodeMessage(bot, message, now = Date.now()) {
  if (!message || typeof message !== 'object') return undefined
  if (message.message_type === MESSAGE_TYPE_BOT) return undefined
  const id = String(message.message_id ?? message.client_id ?? '')
  const senderId = String(message.from_user_id ?? '')
  if (!id || !senderId) return undefined
  const groupId = typeof message.group_id === 'string' && message.group_id ? message.group_id : undefined
  const chat = groupId
    ? { id: groupId, type: 'group' }
    : { id: senderId, type: 'direct' }
  const quoting = (Array.isArray(message.item_list) ? message.item_list : []).find(item => item?.ref_msg)
  const quoteItem = quoting?.ref_msg?.message_item
  const quoteText = typeof quoting?.ref_msg?.title === 'string' && quoting.ref_msg.title
    ? quoting.ref_msg.title
    : quoteItem
      ? textOfItems([quoteItem])
      : ''
  const time = typeof message.create_time_ms === 'number' ? message.create_time_ms : now
  /** @type {import('@deepseek-ai/cordis-plugin-im-core').InboundMessage} */
  const inbound = {
    id,
    chat,
    sender: { id: senderId },
    content: contentOfMessage(bot, message),
    mentions: { self: true, all: false, users: [] },
    time,
    referrer: {
      contextToken: typeof message.context_token === 'string' ? message.context_token : undefined,
      chatId: chat.id,
      userId: senderId,
      messageId: id,
      groupId,
      ...(quoteText ? { quote: quoteText } : {}),
    },
    raw: message,
  }
  if (quoteText) inbound.quote = { id, content: h('message', h.text(quoteText)) }
  return new Session(bot, { type: 'message', id, timestamp: time, message: inbound, referrer: inbound.referrer, raw: message })
}
