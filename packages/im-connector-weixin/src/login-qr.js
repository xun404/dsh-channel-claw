/**
 * QR login of one Weixin bot.
 *
 * The backend hands out a login page URL; rendering that URL as a QR code is the whole user interaction. Polling
 * `get_qrcode_status` then reports scanning progress and finally the bot credentials. Every failure is a
 * {@link WeixinProvisionError} whose `code` reaches the Bots page as the provisioning failure reason.
 *
 * Design notes:
 * - **The Bots page owns the UI; this module only reports.** `notify` carries the QR URL and progress lines, and
 *   `WeixinProvisionError.code` is the stable reason the page maps to guidance. No HTML/text is stored here.
 * - **Only retryable transport failures loop.** A status poll that times out or hits a transient network error is
 *   retried after a one-second pause; a non-retryable API error, expiry, denial, or a phone verification challenge is
 *   terminal for this attempt so the user gets an immediate, accurate reason instead of a spinner.
 * - **The redirect host is adopted live.** While polling, the backend may answer `scaned_but_redirect` with a new
 *   host; `onHost` updates the API client immediately and `captureBaseUrl` hands the final root back to be stored in
 *   the bot's options, because the token is issued by that host.
 * - **`confirmed` is the only success.** It returns the credential triple and the effective base URL; every other
 *   shape falls through to another poll, so an unknown backend status cannot be mistaken for a login.
 *
 * @module @dsh-channel/im-connector-weixin/login-qr
 */

import { WeixinApiError } from '@dsh-channel/im-adapter-weixin'

/** Delay between two QR status polls when the backend answered immediately (ms). */
const POLL_INTERVAL_MS = 1_000

/** Provisioning failures the Bots page reports verbatim. */
export class WeixinProvisionError extends Error {
  /**
   * @param {'expired'|'denied'|'verify-code'|'network'|'cancelled'|'page'} code failure reason.
   * @param {string} message user-facing message.
   */
  constructor(code, message) {
    super(message)
    this.name = 'WeixinProvisionError'
    this.code = code
  }
}

/** Wait `ms`, rejecting when the run is cancelled. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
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
 * Run one QR login to completion.
 *
 * @param {object} params
 * @param {ReturnType<import('@dsh-channel/im-adapter-weixin').createWeixinApi>} params.api protocol client.
 * @param {string} [params.botType] `bot_type` of the QR request.
 * @param {AbortSignal} params.signal run cancellation.
 * @param {(notice: {message: string, url?: string, code?: string}) => void} params.notify surface notice.
 * @param {(host: string) => void} params.onHost adopt a redirect host handed out while polling.
 * @param {() => string} [params.captureBaseUrl] read the current API root for the stored options.
 * @returns {Promise<{botToken?: string, botId?: string, userId?: string, baseUrl?: string}>}
 * @throws {WeixinProvisionError} when the code expires, the phone asks for a PIN, or the run is cancelled.
 */
export async function waitForWeixinLogin({ api, botType, signal, notify, onHost, captureBaseUrl }) {
  let qrcode
  let qrcodeUrl
  try {
    const started = await api.getBotQrcode({ botType, signal })
    qrcode = started.qrcode
    qrcodeUrl = started.qrcodeUrl
  } catch (error) {
    if (error instanceof WeixinApiError) {
      throw new WeixinProvisionError('network', `无法获取微信登录二维码：${error.message}`)
    }
    throw error
  }
  if (!qrcodeUrl) {
    throw new WeixinProvisionError('network', '微信登录接口未返回二维码链接')
  }
  notify({
    message: '请使用微信扫描二维码，并在手机上确认登录机器人',
    url: qrcodeUrl,
  })

  let announcedScan = false
  for (;;) {
    if (signal?.aborted) throw new WeixinProvisionError('cancelled', '登录已取消')
    let status
    try {
      status = await api.getQrcodeStatus({ qrcode, signal })
    } catch (error) {
      if (signal?.aborted) throw new WeixinProvisionError('cancelled', '登录已取消')
      // Transient failures keep the QR alive; a definitive API answer (expired code, malformed request) is surfaced
      // immediately. `getQrcodeStatus` already resolves a client-side poll timeout as `wait`, so this branch is for
      // real transport errors.
      if (error instanceof WeixinApiError && error.kind !== 'retryable') {
        throw new WeixinProvisionError('network', `二维码状态查询失败：${error.message}`)
      }
      await sleep(POLL_INTERVAL_MS, signal)
      continue
    }
    switch (status.status) {
      case 'wait':
        break
      case 'scaned':
        // Announce the scan once; repeated polls in this state would spam the notice list.
        if (!announcedScan) {
          announcedScan = true
          notify({ message: '已扫码，请在手机上确认登录' })
        }
        break
      case 'scaned_but_redirect':
        // The account's bot lives on another API host; follow it before the user confirms so the token is issued by
        // the host we will actually talk to.
        if (status.redirectHost) onHost(`https://${status.redirectHost}`)
        break
      // The phone-verification variants are grouped as one terminal reason: the QR flow has no input field for a
      // PIN here, so the user completes verification in WeChat and scans a fresh code (Bots page shows the message).
      case 'need_verifycode':
      case 'confirmed_but_need_verifycode':
      case 'verify_code_blocked':
        throw new WeixinProvisionError('verify-code', '微信要求输入手机验证码；请在微信中完成验证后重新扫码')
      case 'binded_redirect':
        throw new WeixinProvisionError('denied', '该微信已绑定其他机器人，请先在微信中解绑')
      case 'expired':
        throw new WeixinProvisionError('expired', '二维码已过期，请重新获取')
      case 'confirmed':
        // Prefer the base URL the status answer names; fall back to the host we adopted while polling. The caller
        // stores this in the bot's options so a restart does not go back to the default root.
        return {
          ...(status.botToken ? { botToken: status.botToken } : {}),
          ...(status.botId ? { botId: status.botId } : {}),
          ...(status.userId ? { userId: status.userId } : {}),
          ...(status.baseUrl || captureBaseUrl?.() ? { baseUrl: status.baseUrl || captureBaseUrl?.() } : {}),
        }
      default:
        break
    }
    await sleep(POLL_INTERVAL_MS, signal)
  }
}
