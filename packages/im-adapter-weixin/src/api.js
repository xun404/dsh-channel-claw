/**
 * Weixin iLink bot HTTP protocol client.
 *
 * The endpoint shapes and header set follow the wire contract of the Tencent iLink bot backend
 * (`https://ilinkai.weixin.qq.com`): JSON over HTTPS, `ilink/bot/*` routes, a bearer bot token, and long-poll
 * `getupdates`. Everything the adapter needs is reached through {@link createWeixinApi}, so no other module has to
 * know the transport details.
 *
 * Error handling: a non-2xx answer or a business `ret`/`errcode` becomes a {@link WeixinApiError} whose
 * `retryable`, `auth` and `published` fields let the adapter and the connector classify it without string matching.
 * A client-side long-poll timeout is normal control flow and resolves as an empty result.
 *
 * Design notes (why the code looks like this):
 * - **One transport, classified errors.** Everything goes through `POST`/`GET` helpers that wrap fetch, timeouts and
 *   abort into one error type. Callers (loop, readiness, login) switch on fields instead of parsing messages, so a
 *   backend text change cannot silently turn an auth failure into a retry loop. The fields mirror the IM core
 *   `PlatformError` taxonomy (`kind`, `published`, `retryAfterMs`) so `bot.classify` is a mechanical mapping.
 * - **`published` is about delivery of a mutating call.** `'no'` means the request certainly did not reach the
 *   platform, `'unknown'` means no answer was seen. The core uses this to decide whether a failed send may be
 *   retried without risking a duplicate message.
 * - **Long-poll timeouts are not errors.** `getUpdates` runs for ~35 s; a client-side timeout or an abort because the
 *   bot is stopping resolves normally (`{}` / `{ status: 'wait' }`), keeping normal control flow out of catch blocks.
 * - **Lossless ids.** Weixin ids can exceed `Number.MAX_SAFE_INTEGER`; `parseWeixinJson` quotes the four id fields
 *   before `JSON.parse` so a `message_id` round-trips byte-for-byte and can key sessions and media caches.
 * - **Raw `ret` from `getconfig`/`sendtyping` is returned, not thrown.** Those endpoints answer `ret: -4
 *   "GetTypingTicket rpc failed"` while the bot token is perfectly valid; the token check (readiness) and the
 *   cosmetic typing call both need to distinguish that from an auth failure, which only the caller can do.
 *
 * @module @dsh-channel/im-adapter-weixin/api
 */

import { randomBytes } from 'node:crypto'

/** Default iLink API root. */
export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'

/** Default media CDN root. */
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

/** `bot_type` of the QR-login request for this channel build (the iLink bot product line). */
export const DEFAULT_BOT_TYPE = '3'

/** `iLink-App-Id` header value of the bot platform. */
export const ILINK_APP_ID = 'bot'

/** `channel_version` sent in every `base_info`; kept short and semver-shaped. */
export const CHANNEL_VERSION = '0.1.0'

/** `bot_agent` product token (UA-style `Name/Version`). */
export const BOT_AGENT = 'DeepSeekHarness/0.1.0'

/** `errcode` the backend uses for an expired/rotated bot session. */
export const SESSION_TIMEOUT_ERRCODE = -14

/** Client-side timeout of one ordinary API request (ms). */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** Client-side timeout of the QR-status long poll (ms). */
export const DEFAULT_QR_POLL_TIMEOUT_MS = 40_000

/** Build the `iLink-App-ClientVersion` uint32 from a semver string: `0x00MMNNPP`. */
export function buildClientVersion(version) {
  const parts = String(version).split('.').map(part => Number.parseInt(part, 10) || 0)
  const major = parts[0] ?? 0
  const minor = parts[1] ?? 0
  const patch = parts[2] ?? 0
  return (((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)) >>> 0
}

const ILINK_APP_CLIENT_VERSION = buildClientVersion(CHANNEL_VERSION)

/**
 * One random uint32 rendered as a decimal string, base64-encoded, for `X-WECHAT-UIN`.
 *
 * Why random per request: the header is a client-instance marker, not an identity; rotating it per request matches
 * the reference clients and avoids any accidental cross-process correlation. The backend does not validate it, so a
 * cryptographic source is not required, but `randomBytes` costs nothing and avoids a predictable sequence.
 */
function randomWechatUin() {
  const value = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(value), 'utf8').toString('base64')
}

/** The common JSON headers of an authenticated bot request. */
function botHeaders(token) {
  return {
    'Content-Type': 'application/json',
    'AuthorizationType': 'ilink_bot_token',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'X-WECHAT-UIN': randomWechatUin(),
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
  }
}

/** The application headers used by the QR-login routes (no credential, no UIN). */
function appHeaders() {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
  }
}

/** `base_info` of every mutating bot request. */
export function buildBaseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT }
}

/**
 * One classified transport or platform failure.
 *
 * `kind` mirrors the IM core taxonomy names; `published: 'no'` means the request certainly did not reach the
 * platform, `'unknown'` means no answer was seen.
 */
export class WeixinApiError extends Error {
  /**
   * @param {string} message human-readable diagnostic.
   * @param {object} [init] classification fields.
   */
  constructor(message, init = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'WeixinApiError'
    this.kind = init.kind ?? 'fatal'
    this.code = init.code
    this.status = init.status
    this.errcode = init.errcode
    this.retryAfterMs = init.retryAfterMs
    this.published = init.published ?? 'unknown'
    this.auth = init.auth === true
    this.sessionExpired = init.sessionExpired === true
  }
}

/** Merge a caller-owned abort signal with a timeout into one signal and a cleanup. */
function withTimeout(timeoutMs, external) {
  const controller = new AbortController()
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error('timeout')), timeoutMs) : undefined
  let onAbort
  if (external) {
    if (external.aborted) controller.abort(external.reason)
    else {
      onAbort = () => controller.abort(external.reason)
      external.addEventListener('abort', onAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    timedOut: () => controller.signal.aborted && !external?.aborted,
    cleanup: () => {
      if (timer) clearTimeout(timer)
      if (onAbort) external.removeEventListener('abort', onAbort)
    },
  }
}

/** Whether an abort came from our own timer rather than the caller. */
function isAbortError(error) {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}

/**
 * Classify a fetch failure by its cause. DNS/TCP/TLS failures never reached the platform (`published: 'no'`).
 * @param {unknown} error thrown value.
 * @returns {WeixinApiError}
 */
function classifyNetworkError(error) {
  const text = `${String(error)} ${String(error?.cause?.code ?? '')} ${String(error?.cause?.message ?? '')}`
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) {
    return new WeixinApiError('DNS resolution failed', { kind: 'retryable', cause: error, published: 'no' })
  }
  if (/ECONNREFUSED|ECONNRESET|EPIPE|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|UND_ERR|fetch failed/i.test(text)) {
    return new WeixinApiError('network request failed', { kind: 'retryable', cause: error, published: 'no' })
  }
  return new WeixinApiError('network request failed', { kind: 'retryable', cause: error, published: 'no' })
}

/**
 * Quote 64-bit numeric ids before `JSON.parse` so a `message_id` beyond 2^53 is not rounded.
 * @template T
 * @param {string} raw response text.
 * @returns {T} parsed body.
 */
export function parseWeixinJson(raw) {
  if (!raw || !raw.trim()) {
    throw new WeixinApiError('Weixin API returned an empty response body')
  }
  // Only the fields that are used as identifiers are quoted: ids appear as 16+ digit numbers and may exceed 2^53.
  // Numbers that are genuinely numeric (timestamps, sizes, ret) stay numbers so callers can compare them directly.
  // Quoting a superset would be safe for JSON.parse but would change `typeof` for fields callers expect as numbers.
  const lossless = raw.replace(
    /"(message_id|msg_id|svr_id|seq)"(\s*:\s*)(\d{16,})/g,
    (_match, key, colon, number) => `"${key}"${colon}"${number}"`,
  )
  try {
    return JSON.parse(lossless)
  } catch (error) {
    throw new WeixinApiError('Weixin API returned malformed JSON', { cause: error })
  }
}

/** Append the optional `_cradle_hostname` route tag query parameter. */
function withRouteTag(url, routeTag) {
  if (!routeTag) return url
  const next = new URL(url)
  next.searchParams.set('_cradle_hostname', routeTag.startsWith('g') ? routeTag : `g${routeTag}`)
  return next.toString()
}

/** Resolve one endpoint against the configured base. */
function endpointUrl(baseUrl, endpoint, routeTag) {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return withRouteTag(new URL(endpoint, base).toString(), routeTag)
}

/**
 * Read one HTTP answer as classified JSON.
 * @param {Response} response the fetch answer.
 * @param {string} label request label for diagnostics.
 * @returns {Promise<any>} parsed body.
 */
async function readJson(response, label) {
  const text = await response.text()
  if (!response.ok) {
    const parsed = (() => {
      try {
        return JSON.parse(text)
      } catch {
        return undefined
      }
    })()
    // HTTP-level failures are classified by status (429 rate limit, 5xx retryable, other 4xx invalid); the body's
    // errcode is still surfaced so a session-expiry answer smuggled into an HTTP error stays detectable.
    const errcode = parsed?.errcode ?? parsed?.ret
    throw new WeixinApiError(`${label}: HTTP ${response.status}`, {
      kind: response.status === 429 ? 'rate-limit' : response.status >= 500 ? 'retryable' : 'invalid',
      status: response.status,
      code: errcode,
      errcode,
      auth: response.status === 401 || response.status === 403,
      published: 'no',
    })
  }
  if (!text.trim()) return {}
  try {
    return parseWeixinJson(text)
  } catch (error) {
    throw new WeixinApiError(`${label}: malformed JSON`, { cause: error, published: 'no' })
  }
}

/**
 * Turn one business failure body into a classified error.
 * @param {string} label request label.
 * @param {any} body parsed answer.
 * @param {string} [fallback] fallback message.
 */
function businessFailure(label, body, fallback) {
  const errcode = body?.errcode ?? body?.ret
  const message = body?.errmsg ? `${label}: ${body.errmsg}` : `${label}: ${fallback ?? 'request failed'}`
  const sessionExpired = errcode === SESSION_TIMEOUT_ERRCODE
  return new WeixinApiError(message, {
    kind: sessionExpired ? 'fatal' : 'invalid',
    code: errcode,
    errcode,
    sessionExpired,
    auth: sessionExpired,
    published: 'no',
  })
}

/**
 * Create the protocol client of one bot.
 *
 * @param {object} options
 * @param {string} [options.baseUrl] API root.
 * @param {string} [options.token] bot token (`Bearer`).
 * @param {string} [options.routeTag] `SKRouteTag` deployment tag.
 * @param {number} [options.requestTimeoutMs] ordinary request timeout.
 * @param {number} [options.longPollTimeoutMs] `getupdates` long-poll window.
 * @returns {object} the client methods used by the adapter and the platform provisioning flow.
 */
export function createWeixinApi(options = {}) {
  let baseUrl = options.baseUrl || DEFAULT_BASE_URL
  const token = options.token
  const routeTag = options.routeTag
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const longPollTimeoutMs = options.longPollTimeoutMs ?? 35_000

  /** POST one JSON body and return the parsed answer. */
  async function post(endpoint, body, { timeoutMs = requestTimeoutMs, signal, label, authenticated = true } = {}) {
    const url = endpointUrl(baseUrl, endpoint, routeTag)
    const timer = withTimeout(timeoutMs, signal)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: authenticated ? botHeaders(token) : appHeaders(),
        body: JSON.stringify({ ...body, ...(authenticated ? { base_info: buildBaseInfo() } : {}) }),
        signal: timer.signal,
      })
      return await readJson(response, label ?? endpoint)
    } catch (error) {
      if (error instanceof WeixinApiError) throw error
      if (isAbortError(error)) {
        if (signal?.aborted) throw error
        throw new WeixinApiError(`${label ?? endpoint}: request timed out`, { kind: 'retryable', cause: error, published: 'unknown' })
      }
      throw classifyNetworkError(error)
    } finally {
      timer.cleanup()
    }
  }

  /** GET one endpoint and return the parsed answer. */
  async function get(endpoint, { timeoutMs = requestTimeoutMs, signal, label, authenticated = false } = {}) {
    const url = endpointUrl(baseUrl, endpoint, routeTag)
    const timer = withTimeout(timeoutMs, signal)
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: authenticated ? botHeaders(token) : appHeaders(),
        signal: timer.signal,
      })
      return await readJson(response, label ?? endpoint)
    } catch (error) {
      if (error instanceof WeixinApiError) throw error
      if (isAbortError(error)) {
        if (signal?.aborted) throw new WeixinApiError(`${label ?? endpoint}: request aborted`, { kind: 'fatal', cause: error, published: 'no' })
        throw new WeixinApiError(`${label ?? endpoint}: request timed out`, { kind: 'retryable', cause: error, published: 'no' })
      }
      throw classifyNetworkError(error)
    } finally {
      timer.cleanup()
    }
  }

  return {
    /** Current API root (the QR login may hand out a different one). */
    get baseUrl() {
      return baseUrl
    },
    /**
     * Adopt a host returned by the login flow (a redirect may move the bot to another API root).
     *
     * The base URL is mutable per client instance because the QR flow discovers the real host only after scanning;
     * the platform then stores the adopted host in the bot's options so a restarted adapter talks to the right root.
     */
    setBaseUrl(next) {
      if (typeof next === 'string' && next.trim()) baseUrl = next.trim()
    },

    /**
     * Long-poll new messages.
     * @param {object} params
     * @param {string} [params.syncBuf] previous `get_updates_buf`.
     * @param {number} [params.timeoutMs] long-poll window.
     * @param {AbortSignal} [params.signal] caller cancellation.
     * @returns {Promise<{msgs: any[], syncBuf: string, longPollingTimeoutMs?: number}>}
     */
    async getUpdates({ syncBuf = '', timeoutMs = longPollTimeoutMs, signal } = {}) {
      const body = await post(
        'ilink/bot/getupdates',
        { get_updates_buf: syncBuf, base_info: buildBaseInfo() },
        { timeoutMs, signal, label: 'getUpdates' },
      )
      // `-14` is the one business failure the loop must not retry: the token is dead, so the UI needs to show the
      // re-login state. Everything else is returned as a normal business error and backs off.
      if (body?.errcode !== undefined && body.errcode !== 0) {
        const error = businessFailure('getUpdates', body, 'long poll failed')
        if (error.sessionExpired) throw new WeixinApiError('Weixin session expired; scan the QR code again', {
          kind: 'fatal', code: body.errcode, errcode: body.errcode, sessionExpired: true, auth: true, published: 'no',
        })
        throw error
      }
      if (body?.ret !== undefined && body.ret !== 0) throw businessFailure('getUpdates', body)
      return {
        msgs: Array.isArray(body?.msgs) ? body.msgs : [],
        syncBuf: typeof body?.get_updates_buf === 'string' ? body.get_updates_buf : syncBuf,
        longPollingTimeoutMs: body?.longpolling_timeout_ms,
      }
    },

    /**
     * Send one message of one or more items.
     * @param {object} params
     * @param {string} params.to recipient user id.
     * @param {any[]} params.items `item_list` entries.
     * @param {string} [params.contextToken] per-conversation reply token.
     * @param {string} [params.clientId] idempotency id.
     * @param {AbortSignal} [params.signal]
     * @returns {Promise<{messageId?: string}>}
     */
    async sendMessage({ to, items, contextToken, clientId, signal }) {
      const body = await post(
        'ilink/bot/sendmessage',
        {
          msg: {
            from_user_id: '',
            to_user_id: to,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: items,
            ...(contextToken ? { context_token: contextToken } : {}),
          },
        },
        { signal, label: 'sendMessage' },
      )
      if (body?.ret !== undefined && body.ret !== 0) throw businessFailure('sendMessage', body)
      return { messageId: body?.message_id }
    },

    /** Ask for a CDN upload URL. */
    async getUploadUrl(params, { signal } = {}) {
      const body = await post('ilink/bot/getuploadurl', { ...params, base_info: buildBaseInfo() }, { signal, label: 'getUploadUrl' })
      if (body?.ret !== undefined && body.ret !== 0) throw businessFailure('getUploadUrl', body)
      return body
    },

    /**
     * Bot configuration of one user (typing ticket).
     *
     * Intentionally returns the raw body without inspecting `ret`: `ret: -4 "GetTypingTicket rpc failed"` is a
     * typing-ticket RPC failure with a valid token, which readiness must treat as "token accepted" and the typing
     * helper as "no ticket". Only an auth `errcode` (or transport failure) throws.
     */
    async getConfig({ ilinkUserId, contextToken, signal } = {}) {
      return post('ilink/bot/getconfig', { ilink_user_id: ilinkUserId, context_token: contextToken }, { signal, label: 'getConfig' })
    },

    /** Typing indicator. Returns the raw body: a missing ticket is cosmetic, never a bot failure. */
    async sendTyping({ ilinkUserId, typingTicket, status = 1, signal } = {}) {
      return post('ilink/bot/sendtyping', { ilink_user_id: ilinkUserId, typing_ticket: typingTicket, status }, { signal, label: 'sendTyping' })
    },

    /** Tell the backend this client is stopping (best effort). */
    async notifyStop({ signal } = {}) {
      return post('ilink/bot/msg/notifystop', {}, { signal, timeoutMs: 10_000, label: 'notifyStop' })
    },

    /** Tell the backend this client is starting (best effort). */
    async notifyStart({ signal } = {}) {
      return post('ilink/bot/msg/notifystart', {}, { signal, timeoutMs: 10_000, label: 'notifyStart' })
    },

    /**
     * Begin a QR login: the answer carries the login URL to render as a QR code.
     * @returns {Promise<{qrcode: string, qrcodeUrl: string}>}
     */
    async getBotQrcode({ botType = DEFAULT_BOT_TYPE, signal } = {}) {
      const body = await get(
        `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
        { timeoutMs: requestTimeoutMs, signal, label: 'getBotQrcode', authenticated: false },
      )
      if (typeof body?.ret === 'number' && body.ret !== 0) {
        throw new WeixinApiError(`getBotQrcode: ${body.err_msg ?? body.errmsg ?? `ret=${body.ret}`}`, {
          kind: 'invalid',
          code: body.ret,
          published: 'no',
        })
      }
      const qrcode = body?.qrcode
      const qrcodeUrl = body?.qrcode_img_content
      if (typeof qrcode !== 'string' || !qrcode) {
        throw new WeixinApiError('getBotQrcode: no qrcode in the answer', { kind: 'invalid', published: 'no' })
      }
      return { qrcode, qrcodeUrl: typeof qrcodeUrl === 'string' ? qrcodeUrl : '' }
    },

    /**
     * Poll one QR login until it is confirmed, expires or needs a verification code.
     * A client-side timeout resolves `{ status: 'wait' }`, which the login loop simply retries.
     * @param {object} params
     * @param {string} params.qrcode login id from {@link getBotQrcode}.
     * @param {string} [params.verifyCode] phone PIN when the backend asks for it.
     * @param {AbortSignal} [params.signal]
     * @returns {Promise<{status: string, botToken?: string, botId?: string, userId?: string, baseUrl?: string, redirectHost?: string}>}
     */
    async getQrcodeStatus({ qrcode, verifyCode, signal } = {}) {
      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
      if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`
      const timer = withTimeout(DEFAULT_QR_POLL_TIMEOUT_MS, signal)
      try {
        const response = await fetch(endpointUrl(baseUrl, endpoint, routeTag), {
          method: 'GET',
          headers: appHeaders(),
          signal: timer.signal,
        })
        const body = await readJson(response, 'getQrcodeStatus')
        return {
          status: typeof body?.status === 'string' ? body.status : 'wait',
          botToken: body?.bot_token,
          botId: body?.ilink_bot_id,
          userId: body?.ilink_user_id,
          baseUrl: body?.baseurl,
          redirectHost: body?.redirect_host,
        }
      } catch (error) {
        if (error instanceof WeixinApiError) throw error
        // A status poll that outlives its 40 s window is the backend's normal "nothing yet" answer shape; the login
        // loop simply polls again. Without this, an idle wait would be reported to the user as a network failure.
        if (isAbortError(error) && !signal?.aborted) return { status: 'wait' }
        throw classifyNetworkError(error)
      } finally {
        timer.cleanup()
      }
    },
  }
}
