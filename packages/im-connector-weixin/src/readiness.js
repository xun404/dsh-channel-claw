/**
 * Readiness of one Weixin bot: does the stored token still authenticate?
 *
 * The one thing that can be wrong is the credential. `getconfig` proves it because a rejected token answers
 * `errcode: -14` / `session timeout`; a business `ret` such as `-4 "GetTypingTicket rpc failed"` means the token was
 * accepted and only the typing-ticket RPC failed, which says nothing about the bot. The reference channel treats that
 * same field the same way: `getConfig` failures fall back to cached configuration instead of logging the account out.
 *
 * The probe never polls messages, so it cannot advance the server-side cursor the running adapter depends on. That
 * is why `getconfig` is used rather than a `getupdates` round: a check must be side-effect free with respect to the
 * running bot's recovery state.
 *
 * Design notes:
 * - **`errcode` and `ret` are not the same thing.** `errcode` is the credential/transport-level failure field (only
 *   `-14` marks an expired session here); `ret` is the endpoint's business result, and `-4 "GetTypingTicket rpc
 *   failed"` on `getconfig` means the token authenticated and only the typing-ticket sub-RPC failed. Treating that
 *   `ret` as an auth failure produced a false "re-login" state in the Bots page before this split; keep the split.
 * - **`owner` supplies `ilink_user_id`.** `getconfig` is scoped to a user; the stored owner (the person who scanned
 *   the QR) is the one user guaranteed to exist for a manually configured bot. A bot without an owner still gets an
 *   answer — `getconfig` with an empty user id is accepted and still proves the token.
 * - **`unknown` is not `incomplete`.** A network failure or cancellation says nothing about the credential, so the
 *   check reports `{ kind: 'unknown', error }` and the Bots page keeps the bot's status instead of demanding a
 *   re-login.
 *
 * @module @dsh-channel/im-connector-weixin/readiness
 */

import { SESSION_TIMEOUT_ERRCODE, WeixinApiError, createWeixinApi } from '@dsh-channel/im-adapter-weixin'

/** Auth issue shared by the failure paths. */
function authIssue(message) {
  return {
    kind: 'incomplete',
    issues: [{ code: 'auth', message }],
  }
}

/**
 * Inspect the token of one bot.
 *
 * @param {object} params
 * @param {{owner?: string}} params.bot stored bot (the owner supplies the user id `getconfig` names).
 * @param {{baseUrl: string, routeTag?: string}} params.options platform options.
 * @param {string} params.secret bot token.
 * @param {AbortSignal} params.signal inspection cancellation.
 * @param {typeof createWeixinApi} [params.createApi] test seam.
 * @returns {Promise<import('@deepseek-ai/dsh-im-connector').ImBotReadiness>}
 */
export async function checkWeixinReadiness({ bot, options, secret, signal, createApi = createWeixinApi }) {
  const api = createApi({ baseUrl: options.baseUrl, token: secret, routeTag: options.routeTag })
  try {
    const answer = await api.getConfig({ ilinkUserId: bot.owner ?? '', signal })
    const errcode = answer?.errcode
    if (errcode !== undefined && errcode !== 0) {
      // An `errcode` is the backend refusing the credential: -14 is an expired/rotated bot session.
      return authIssue(
        errcode === SESSION_TIMEOUT_ERRCODE
          ? '微信登录已过期，请重新扫码登录机器人（Replace secret）'
          : `微信拒绝了机器人令牌（errcode=${errcode}${answer?.errmsg ? `: ${answer.errmsg}` : ''}），请重新扫码登录（Replace secret）`,
      )
    }
    // A business `ret` (e.g. -4 "GetTypingTicket rpc failed") comes from the endpoint's own RPC, not from the
    // credential: the token was accepted, which is the only thing this check can prove. See the module header for
    // why this deliberately returns ready instead of inspecting `ret`.
    return { kind: 'ready' }
  } catch (error) {
    if (error instanceof WeixinApiError) {
      // HTTP 401/403 and a business errcode are the only "credential rejected" signals; anything else (timeout,
      // DNS, 5xx) is unknown rather than an auth verdict.
      if (error.auth || error.sessionExpired) {
        return authIssue('微信拒绝了机器人令牌，请重新扫码登录（Replace secret）')
      }
      return { kind: 'unknown', error: error.message }
    }
    if (signal?.aborted) return { kind: 'unknown', error: '检查已取消' }
    return { kind: 'unknown', error: error instanceof Error ? error.message : String(error) }
  }
}
