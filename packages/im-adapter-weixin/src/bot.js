/**
 * The Weixin bot: one instance per bot record, mounted by the IM connector.
 *
 * Responsibilities:
 * - the `getupdates` long-poll loop (`connect` / `disconnect`), with backoff and an explicit offline state on an
 *   expired session so the Bots page can report it;
 * - inbound decoding into IM core sessions (`./decode.js`);
 * - the `text` mode (`./modes/text.js`) and the outbound `sendmessage` call, resolving hops through the CDN;
 * - `satori:` resource reads for inbound pictures/files, downloaded lazily and decrypted on demand.
 *
 * Design notes (why this class is shaped this way):
 * - **Adapter, not a daemon.** The official IM connector mounts one instance per bot and owns start/stop/status.
 *   `connect` starts the poll loop and returns immediately; `disconnect` aborts it, flushes durable state and sends
 *   a best-effort stop notice. Nothing here registers global services, so unloading the row disposes the bot cleanly.
 * - **Recovery facts are persisted, not rebuilt.** The `get_updates_buf` cursor and per-chat `context_token` are
 *   written through the `weixin_channel` storage domain (see `state.js`) and restored before the first poll. Writes
 *   are debounced 500 ms because one poll can advance the cursor and several tokens at once; `closeState` flushes the
 *   pending write so a clean shutdown never loses the latest cursor.
 * - **Lazy media.** Inbound media is never downloaded during decode: the content element carries a `satori:` URL and
 *   the IM host fetches it only when the agent asks for it. `mediaCache` is a bounded (512) process-local map from
 *   message id to media items; after a restart an old resource URL returns 404 until the message is seen again —
 *   an accepted tradeoff against persisting media metadata (the CDN copy is what actually matters).
 * - **Typing is cosmetic.** Ticket lookup, send and clear are all best-effort and never fail a turn; the ticket is
 *   cached per user because it is valid for an hour and the reference client fetches it the same way.
 * - **One send path.** Every outbound message goes through `sendPayload`, which resolves the `context_token` (reply
 *   context), builds the single `item_list`, records the returned message id and clears typing in a `finally`.
 *   Idempotency keys from the core map onto `client_id`, so a retried publication reuses the same client id and the
 *   backend can deduplicate it.
 *
 * @module @dsh-channel/im-adapter-weixin/bot
 */

import { randomUUID } from 'node:crypto'
import { Adapter, PlatformError, Status } from '@deepseek-ai/cordis-plugin-im-core'
import { createWeixinApi, WeixinApiError } from './api.js'
import { downloadMedia, parseUploadKey, uploadMedia } from './cdn.js'
import { Config, resolveConfig } from './config.js'
import { ITEM_TYPE, decodeMessage, rememberMedia } from './decode.js'
import { textMode } from './modes/text.js'
import { openWeixinState } from './state.js'

/** Longest backoff the loop sleeps between failed polls (ms). */
const MAX_BACKOFF_MS = 60_000

/** Wait `ms`, resolving early on abort without throwing. */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * Client id of one outbound message; stable across the retries of one publication.
 *
 * The core passes `idempotencyKey` when it may retry a publication (for example after a transport failure with
 * `published: 'unknown'`). Reusing it as the `client_id` lets the backend collapse duplicates; without a key the
 * message gets a fresh UUID so two identical texts in a row stay two messages.
 */
function clientIdFor(options) {
  return options?.idempotencyKey ? `dsh-weixin-${options.idempotencyKey}` : `dsh-weixin-${randomUUID()}`
}

/**
 * Build the `image_item`/`file_item`/… of one uploaded media key.
 * @param {'image'|'audio'|'video'|'file'} mediaKind element kind.
 * @param {string} key resolved upload key (JSON, see `cdn.uploadMedia`).
 * @param {string} label display name for a file.
 * @returns {any} one `item_list` entry.
 */
function mediaItemOf(mediaKind, key, label) {
  const upload = parseUploadKey(key)
  if (!upload) throw new PlatformError('invalid', 'weixin: upload key is malformed')
  // Protocol quirk that must be preserved: `image_item.media.aes_key`, `file_item`, `voice_item` and `video_item`
  // carry `base64(hex string)` (the key's 32 hex characters encoded as ASCII), while `image_item.aeskey` carries the
  // raw 16 bytes. `cdn.parseAesKey` accepts both encodings, so a mismatch here would only show up on download, not
  // on upload. Do not "unify" these two lines without checking the reference clients.
  const aesKeyBase64 = Buffer.from(upload.aeskeyHex, 'hex').toString('base64')
  const media = {
    encrypt_query_param: upload.downloadParam,
    aes_key: aesKeyBase64,
    ...(upload.cipherSize ? { filesize: upload.cipherSize } : {}),
    ...(upload.plainSize ? { rawsize: upload.plainSize } : {}),
  }
  switch (mediaKind) {
    case 'image':
      return {
        type: ITEM_TYPE.IMAGE,
        image_item: {
          media,
          aeskey: upload.aeskeyHex,
          mid_size: upload.plainSize,
          hd_size: upload.cipherSize,
        },
      }
    case 'video':
      return {
        type: ITEM_TYPE.VIDEO,
        video_item: {
          media: { ...media, aes_key: Buffer.from(upload.aeskeyHex, 'utf8').toString('base64') },
          video_size: upload.plainSize,
        },
      }
    case 'audio':
      return {
        type: ITEM_TYPE.VOICE,
        voice_item: {
          media: { ...media, aes_key: Buffer.from(upload.aeskeyHex, 'utf8').toString('base64') },
          encode_type: 7,
        },
      }
    default:
      return {
        type: ITEM_TYPE.FILE,
        file_item: {
          media: { ...media, aes_key: Buffer.from(upload.aeskeyHex, 'utf8').toString('base64') },
          file_name: label || 'file',
          len: String(upload.plainSize),
        },
      }
  }
}

/** Weixin bot adapter. */
export class WeixinBot extends Adapter {
  /** Configuration schema, so the connector can validate one bot's config. */
  static Config = Config

  /** Mode preference: only `text` exists. */
  modeOrder = ['text']

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
   * @param {object} rawConfig adapter configuration from the connector.
   */
  constructor(ctx, rawConfig) {
    const config = resolveConfig(rawConfig ?? {})
    super(ctx, config, { id: `weixin:${config.appId}`, platform: 'weixin', adapter: 'weixin' })
    this.selfId = config.appId
    this.api = createWeixinApi({
      baseUrl: config.baseUrl,
      token: config.token,
      routeTag: config.routeTag,
      requestTimeoutMs: config.requestTimeoutMs,
      longPollTimeoutMs: config.longPollTimeoutMs,
    })
    this.mediaCache = new Map()
    this.contextTokens = new Map()
    this.syncBuf = ''
    this.failures = 0
    this.controller = undefined
    this.loop = undefined
    this._modes = undefined
    this.state = undefined
    this.stateTable = undefined
    this.stateTimer = undefined
    /** `typing_ticket` per user, valid for one hour (the reference fetches it the same way). Keeping the cache in
     * memory only is fine: a restart simply fetches a fresh ticket on the next message. */
    this.typingTickets = new Map()
    /** Users whose typing indicator is currently on, so `stopTyping` only sends status 2 when it was sent status 1. */
    this.typingSent = new Set()
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Durable recovery state

  /** Load the cursor and context tokens saved by an earlier process. */
  async restoreState() {
    this.state = await openWeixinState(this.ctx)
    if (!this.state) return
    this.stateTable = this.state.table()
    try {
      const record = this.stateTable.get(this.config.appId)
      if (!record) return
      this.syncBuf = record.syncBuf || ''
      for (const [chat, token] of Object.entries(record.contextTokens ?? {})) {
        if (typeof token === 'string' && token) this.contextTokens.set(chat, token)
      }
      this.ctx.logger.info(`weixin[${this.selfId}]: restored cursor (${record.syncBuf ? 'set' : 'empty'}) and ${this.contextTokens.size} context token(s)`)
    } catch (error) {
      this.ctx.logger.warn(`weixin[${this.selfId}]: state restore failed: ${String(error)}`)
    }
  }

  /**
   * Schedule one durable write of the current state; bursts coalesce.
   *
   * A single `getupdates` answer can carry several messages, each updating a context token, plus a new cursor. One
   * debounced write per burst keeps the storage file from being rewritten per message; the 500 ms window is well
   * inside one long-poll cycle, so the persisted cursor lags the server by at most one poll.
   */
  persistSoon() {
    if (!this.stateTable || this.stateTimer) return
    this.stateTimer = setTimeout(() => {
      this.stateTimer = undefined
      void this.persistNow()
    }, 500)
  }

  /** Write the current state durably. */
  async persistNow() {
    if (!this.stateTable) return
    try {
      await this.stateTable.put(this.config.appId, {
        syncBuf: this.syncBuf,
        contextTokens: Object.fromEntries(this.contextTokens),
        updatedAt: Date.now(),
      })
    } catch (error) {
      this.ctx.logger.warn(`weixin[${this.selfId}]: state save failed: ${String(error)}`)
    }
  }

  /** Forget the saved state (the server cursor is meaningless after the session expired). */
  async clearState() {
    if (!this.stateTable) return
    try {
      await this.stateTable.delete(this.config.appId)
    } catch (error) {
      this.ctx.logger.warn(`weixin[${this.selfId}]: state clear failed: ${String(error)}`)
    }
  }

  /** Flush and release the state domain. */
  async closeState() {
    if (this.stateTimer) {
      clearTimeout(this.stateTimer)
      this.stateTimer = undefined
    }
    await this.persistNow()
    try {
      await this.state?.close()
    } catch {}
    this.state = undefined
    this.stateTable = undefined
  }

  /** The one mode, built on first use. */
  get modes() {
    return (this._modes ??= { text: textMode })
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Connection lifecycle

  /** Start the long-poll loop; `Bot.start` has already set the CONNECT status. */
  async connect() {
    await this.restoreState()
    const controller = new AbortController()
    this.controller = controller
    this.loop = this.runLoop(controller.signal)
  }

  /** Stop the loop and tell the backend this client is going away. */
  async disconnect() {
    this.controller?.abort()
    this.controller = undefined
    const loop = this.loop
    this.loop = undefined
    await loop?.catch(() => {})
    await this.closeState()
    try {
      await this.api.notifyStop()
    } catch {
      // best effort: a stopping client must not fail its unload
    }
  }

  /**
   * Poll `getupdates` until the bot stops.
   * A client-side long-poll timeout is an empty answer; a network failure backs off; an expired session marks the bot
   * offline and ends the loop so the Bots page can report the re-login need.
   * @param {AbortSignal} signal loop lifetime.
   */
  async runLoop(signal) {
    try {
      await this.api.notifyStart({ signal })
    } catch {
      // best effort
    }
    while (!signal.aborted) {
      try {
        const result = await this.api.getUpdates({
          syncBuf: this.syncBuf,
          timeoutMs: this.config.longPollTimeoutMs,
          signal,
        })
        if (result.syncBuf && result.syncBuf !== this.syncBuf) {
          this.syncBuf = result.syncBuf
          this.persistSoon()
        }
        // The backend may ask for a different long-poll window; adopt it but clamp to a sane range so a bad answer
        // cannot make the loop spin (too small) or ignore disconnect for minutes (too large). The clamp is also the
        // reason this stays a runtime field instead of the persisted config.
        if (typeof result.longPollingTimeoutMs === 'number' && result.longPollingTimeoutMs > 0) {
          this.config.longPollTimeoutMs = Math.min(Math.max(result.longPollingTimeoutMs, 5_000), 120_000)
        }
        for (const message of result.msgs) {
          if (signal.aborted) break
          // Record the reply token and media references before dispatching: the agent turn may call
          // `im_read_image` or reply while this loop is still iterating, and both need the token/media present.
          if (typeof message.context_token === 'string' && message.context_token && message.from_user_id) {
            this.contextTokens.set(String(message.from_user_id), message.context_token)
            this.persistSoon()
          }
          // Typing is fire-and-forget: a slow ticket lookup must not delay message dispatch or the next poll.
          void this.startTyping(message)
          rememberMedia(this.mediaCache, message)
          const session = decodeMessage(this, message)
          if (!session) continue
          try {
            await this.receive(session)
          } catch (error) {
            this.ctx.logger.warn(`weixin[${this.selfId}]: inbound handling failed: ${String(error)}`)
          }
        }
        this.failures = 0
        if (this.status !== Status.ONLINE) this.online()
      } catch (error) {
        if (signal.aborted) break
        // An expired session is terminal for this connection: retrying cannot help, and a saved cursor from the dead
        // session would make the next login skip messages. Clear the state, report offline so the Bots page asks for
        // a re-scan, and end the loop instead of spinning.
        if (error instanceof WeixinApiError && error.sessionExpired) {
          await this.clearState()
          this.offline(error)
          this.ctx.logger.error(`weixin[${this.selfId}]: session expired; scan the QR code again`)
          return
        }
        // Exponential backoff capped at 2^5 (32x) times the base interval, then bounded by MAX_BACKOFF_MS. The first
        // two failures stay `online` on purpose: a single blip should not flash the bot offline in the UI.
        this.failures += 1
        const delay = Math.min(MAX_BACKOFF_MS, this.config.reconnect.retryIntervalMs * 2 ** Math.min(this.failures - 1, 5))
        this.ctx.logger.warn(`weixin[${this.selfId}]: poll failed (${String(error)}); retry in ${delay}ms`)
        if (this.failures >= 3) this.offline(error)
        await sleep(delay, signal)
      }
    }
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Typing indicator (best effort; the reference sends the same pair)

  /**
   * Show the typing indicator to the sender of one inbound message.
   * A missing typing ticket or a refused call is ignored: the indicator is cosmetic.
   * @param {any} message wire message.
   */
  async startTyping(message) {
    const userId = String(message?.from_user_id ?? '')
    const contextToken = typeof message?.context_token === 'string' ? message.context_token : undefined
    if (!userId) return
    try {
      let ticket = this.typingTickets.get(userId)
      if (!ticket) {
        const config = await this.api.getConfig({ ilinkUserId: userId, contextToken })
        ticket = typeof config?.typing_ticket === 'string' && config.typing_ticket ? config.typing_ticket : ''
        if (ticket) this.typingTickets.set(userId, ticket)
      }
      if (!ticket) return
      await this.api.sendTyping({ ilinkUserId: userId, typingTicket: ticket, status: 1 })
      this.typingSent.add(userId)
    } catch {
      // cosmetic only
    }
  }

  /**
   * Clear the typing indicator of one chat.
   * @param {string} userId recipient user id.
   */
  async stopTyping(userId) {
    if (!this.typingSent.delete(userId)) return
    try {
      const ticket = this.typingTickets.get(userId)
      if (!ticket) return
      await this.api.sendTyping({ ilinkUserId: userId, typingTicket: ticket, status: 2 })
    } catch {
      // cosmetic only
    }
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Inbound resources

  /**
   * Serve one `satori:weixin/<selfId>/media/<messageId>/<index>` URL.
   * @param {string} src internal URL from `decode.js`.
   * @param {AbortSignal} [signal] caller cancellation.
   * @returns {Promise<Response>} the decrypted bytes.
   */
  async getResource(src, signal) {
    const path = String(src).replace(/^satori:/, '')
    const parts = path.split('/')
    if (parts[0] !== 'weixin' || parts[1] !== this.selfId || parts[2] !== 'media') {
      return new Response('not found', { status: 404 })
    }
    // The URL shape is produced by `decode.contentOfMessage`: `satori:weixin/<selfId>/media/<messageId>/<index>`.
    // `messageId` is percent-encoded there because ids may contain characters that break path splitting. Lookup is
    // the bounded in-memory map filled when the message was decoded; a miss (evicted, or after a restart) is a 404
    // rather than an attempt to fetch from the CDN without the reference we no longer have.
    const messageId = decodeURIComponent(parts[3] ?? '')
    const index = Number.parseInt(parts[4] ?? '', 10)
    const items = this.mediaCache.get(messageId)
    const item = items?.[index]
    if (!item) return new Response('media unavailable', { status: 404 })
    try {
      const { bytes, mime } = await this.readItemBytes(item, signal)
      return new Response(bytes, {
        headers: {
          'content-type': mime ?? 'application/octet-stream',
          'content-length': String(bytes.length),
        },
      })
    } catch (error) {
      this.ctx.logger.warn(`weixin[${this.selfId}]: media read failed: ${String(error)}`)
      return new Response('media read failed', { status: 502 })
    }
  }

  /** Download and decrypt one inbound media item. */
  async readItemBytes(item, signal) {
    const image = item?.image_item
    const voice = item?.voice_item
    const file = item?.file_item
    const video = item?.video_item
    const media = image?.media ?? voice?.media ?? file?.media ?? video?.media
    if (!media) throw new Error('weixin: media item carries no CDN reference')
    // Inbound images put the key on `image_item.aeskey` as raw hex; voice/file/video carry `media.aes_key` as
    // base64. Passing the hex form explicitly lets `downloadMedia` normalize both through `parseAesKey`.
    const aesKeyHex = image?.aeskey
    return downloadMedia({
      cdnBaseUrl: this.config.cdnBaseUrl,
      media,
      ...(aesKeyHex ? { aesKeyHex } : {}),
      maxBytes: this.config.media.maxBytes,
      signal,
    })
  }

  // -----------------------------------------------------------------------------------------------------------------
  // Adapter hooks

  /**
   * Upload one outbound resource (picture, file, voice, video).
   * @param {import('@deepseek-ai/cordis-plugin-im-core').ResourceRef} ref resource placeholder.
   * @param {string} scope recipient user id (`resourceScope`).
   * @param {import('@deepseek-ai/cordis-plugin-im-core').PrepareContext} ctx fetch context.
   */
  async upload(ref, scope, ctx) {
    const fetched = await ctx.fetch(ref.src, ctx.signal)
    const uploaded = await uploadMedia({
      api: this.api,
      cdnBaseUrl: this.config.cdnBaseUrl,
      bytes: fetched.data,
      kind: ref.kind === 'audio' ? 'voice' : ref.kind,
      toUserId: scope,
      signal: ctx.signal,
    })
    return { key: uploaded.key, expiresAt: uploaded.expiresAt }
  }

  /**
   * Upload scope of a resource: the receiving chat, because a media key is issued per recipient.
   *
   * Returning the chat id (not the bot id or a global bucket) is what makes `getuploadurl`'s `to_user_id` and the
   * backend's quota check match the conversation the media will be sent to.
   */
  resourceScope(target) {
    return String(target.chat.id)
  }

  /**
   * Publish one serialized draft.
   * @param {{kind: 'text', text: string} | {kind: 'media', mediaKind: string, tag: string, key: string, label?: string}} payload
   * @param {import('@deepseek-ai/cordis-plugin-im-core').Target} target
   * @param {import('@deepseek-ai/cordis-plugin-im-core').SendContext} ctx
   * @returns {Promise<import('@deepseek-ai/cordis-plugin-im-core').SentPart>}
   */
  async sendPayload(payload, target, ctx) {
    const to = String(target.chat.id)
    const referrer = target.referrer
    const contextToken = referrer?.contextToken ?? this.contextTokens.get(to)
    const clientId = clientIdFor(ctx.options)
    let items
    if (payload.kind === 'text') {
      if (!payload.text.trim()) throw new PlatformError('invalid', 'weixin: empty text message')
      items = [{ type: ITEM_TYPE.TEXT, text_item: { text: payload.text } }]
    } else {
      items = [mediaItemOf(payload.mediaKind, payload.key, payload.label)]
    }
    let answer
    try {
      answer = await this.api.sendMessage({ to, items, contextToken, clientId, signal: ctx.options?.signal })
    } catch (error) {
      throw this.classify(error)
    } finally {
      // Clear the indicator whether the send succeeded or failed; a failed send leaves no reply coming, so a stuck
      // "typing…" would be misleading.
      void this.stopTyping(to)
    }
    // The token that was used for this successful reply stays the cache entry for the next one; persisting it after
    // the send (not before) means a failed send does not advance the stored reply context.
    if (contextToken) {
      this.contextTokens.set(to, contextToken)
      this.persistSoon()
    }
    return {
      id: answer.messageId ? String(answer.messageId) : clientId,
      kind: payload.kind === 'text' ? 'text' : payload.mediaKind,
      time: Date.now(),
      referrer: { contextToken, chatId: to },
    }
  }

  /**
   * Classify one platform failure into the IM core taxonomy.
   *
   * Why `sessionExpired -> 'permission'`: an expired bot session is not retryable and needs a human to re-scan the
   * QR code, which the IM core models as a non-retryable permission/incomplete issue rather than a transient failure
   * (a `retryable` kind would make the host retry the send forever). Aborts report `published: 'unknown'` because no
   * server answer was observed; other unknown throws report `'no'` only when they happened locally.
   *
   * @param {unknown} error thrown value.
   * @returns {PlatformError}
   */
  classify(error) {
    if (error instanceof PlatformError) return error
    if (error instanceof WeixinApiError) {
      const kind = error.sessionExpired
        ? 'permission'
        : error.kind === 'rate-limit' || error.kind === 'retryable' || error.kind === 'limit'
          || error.kind === 'permission' || error.kind === 'not-found' || error.kind === 'invalid'
          ? error.kind
          : 'fatal'
      return new PlatformError(kind, error.message, {
        ...(error.code === undefined ? {} : { code: error.code }),
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        published: error.published,
        cause: error,
      })
    }
    return new PlatformError('fatal', error instanceof Error ? error.message : String(error), {
      published: error?.name === 'AbortError' ? 'unknown' : 'no',
      cause: error,
    })
  }
}

export default WeixinBot
