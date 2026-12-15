/**
 * The `weixin` platform for the IM connector.
 *
 * Registering this platform is all it takes for the official Bots page to offer a Weixin bot: the page lists the
 * connector's registered platforms, renders `provision()` notices (the login QR code) while a bot is created, and
 * runs every enabled bot as one {@link WeixinBot} instance with the connector-provided configuration.
 *
 * Design notes:
 * - **`options` schema vs adapter config.** Only platform-level choices (API/CDN roots, bot type, route tag) live in
 *   the bot's stored options; adapter tunables (timeouts, reconnect, media policy) stay schema defaults inside the
 *   adapter so the Bots form does not expose twenty engineering knobs. Both `options` and `adapterConfig` pass the
 *   four platform fields through, and `resolveConfig` fills the rest.
 * - **`satoriId` is `weixin:<appId>`.** The adapter registers its Satori self id the same way, and every inbound
 *   `satori:` media URL embeds that id, so a profile with two Weixin bots addresses the right instance.
 * - **Provisioning starts unauthenticated.** A bot being created has no token yet, so `provision` builds an API
 *   client with `token: ''`; `getBotQrcode`/`getQrcodeStatus` are the two routes that do not need one. The polling
 *   callback adopts a redirect host through `api.setBaseUrl` and `captureBaseUrl` records the final root into the
 *   stored options, so the restarted adapter talks to the host the login actually chose.
 * - **`owner` is the scanning user's `ilink_user_id`.** Storing it as the bot owner is what lets the default
 *   "Only me" admission rule match the person who scanned the code, without asking the user to copy an id.
 * - **`check` is delegated** to `readiness.js` with an injectable `createApi`, so the test seam never has to touch
 *   the network and the platform object stays a thin declarative registration.
 *
 * @module @dsh-channel/im-connector-weixin/platform
 */

import z from '@deepseek-ai/schemastery'
import { WeixinBot, DEFAULT_BASE_URL, DEFAULT_BOT_TYPE, DEFAULT_CDN_BASE_URL, createWeixinApi } from '@dsh-channel/im-adapter-weixin'
import { WeixinProvisionError, waitForWeixinLogin } from './login-qr.js'
import { checkWeixinReadiness } from './readiness.js'

/** Platform id stored on every bot of this platform. */
export const WEIXIN_PLATFORM_ID = 'weixin'

/** Optional platform options of one bot; every one has a default so a bot created with no options still runs. */
export const WeixinOptions = z.object({
  /** API root; a QR login may hand out another one and the platform stores it back. */
  baseUrl: z.string().default(DEFAULT_BASE_URL).description('iLink API 根地址'),
  /** Media CDN root. */
  cdnBaseUrl: z.string().default(DEFAULT_CDN_BASE_URL).description('媒体 CDN 根地址'),
  /** `bot_type` of the QR login request. */
  botType: z.string().default(DEFAULT_BOT_TYPE).description('机器人类型'),
  /** Optional deployment route tag (`SKRouteTag`). */
  routeTag: z.string().description('路由标签（可选）'),
}).description('微信平台选项')

/**
 * Build the platform registration the connector runs.
 * @param {{createApi?: typeof createWeixinApi}} [deps] test seam for the protocol client.
 * @returns {import('@deepseek-ai/dsh-im-connector').ImConnectorPlatform<object>}
 */
export function weixinPlatform(deps = {}) {
  const createApi = deps.createApi ?? createWeixinApi
  return {
    id: WEIXIN_PLATFORM_ID,
    options: WeixinOptions,
    adapter: WeixinBot,
    satoriId(appId) {
      return `weixin:${appId}`
    },
    adapterConfig(bot, options, secret) {
      return {
        appId: bot.appId,
        token: secret,
        baseUrl: options.baseUrl,
        cdnBaseUrl: options.cdnBaseUrl,
        botType: options.botType,
        routeTag: options.routeTag,
      }
    },
    async provision(session) {
      // No bot token exists yet; only the QR routes run on this unauthenticated client.
      const api = createApi({
        baseUrl: session.options.baseUrl,
        token: '',
        routeTag: session.options.routeTag,
      })
      const login = await waitForWeixinLogin({
        api,
        botType: session.options.botType,
        captureBaseUrl: () => api.baseUrl,
        signal: session.signal,
        notify: notice => session.notify(notice),
        onHost: next => api.setBaseUrl(next),
      })
      // A confirmed login that lacks the credential pair cannot produce a working bot; report it as an expired
      // provision so the Bots page retries the QR flow instead of saving a bot without a secret.
      if (!login.botId || !login.botToken) throw new WeixinProvisionError('expired', '微信登录未返回机器人凭据')
      return {
        appId: login.botId,
        secret: login.botToken,
        ...(login.userId ? { owner: login.userId } : {}),
        options: {
          baseUrl: login.baseUrl || session.options.baseUrl,
          cdnBaseUrl: session.options.cdnBaseUrl,
          botType: session.options.botType,
          ...(session.options.routeTag ? { routeTag: session.options.routeTag } : {}),
        },
      }
    },
    async check(bot, options, secret, signal) {
      // Readiness goes through the same injected client factory so tests can answer with a canned `getconfig`.
      return checkWeixinReadiness({ bot, options, secret, signal, createApi })
    },
  }
}
