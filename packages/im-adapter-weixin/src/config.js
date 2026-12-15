/**
 * Adapter configuration schema.
 *
 * One instance runs per bot: the connector passes the stored platform options plus the secret (bot token) as
 * configuration, so `appId` and `token` are produced by the platform plugin and never typed by a user.
 *
 * Why both a Schemastery schema and `resolveConfig`:
 * - The schema is what the IM host validates a bot's stored configuration against and what the settings projection
 *   reads. `token` carries `role('secret')` so any settings/schema surface redacts it instead of echoing the bot
 *   credential; `appId` and `token` are required because a bot cannot poll without both.
 * - `resolveConfig` produces the plain runtime object the bot actually reads. It applies the same defaults without
 *   relying on the Cordis config pipeline, so tests and programmatic construction work with a partial object and
 *   nothing in the adapter has to think about `undefined` fields. Keep the two in sync: a new field belongs in both.
 *
 * @module @dsh-channel/im-adapter-weixin/config
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_BASE_URL, DEFAULT_BOT_TYPE, DEFAULT_CDN_BASE_URL } from './api.js'

/** Adapter configuration. */
export const Config = z.object({
  /** `ilink_bot_id` of the bot; the adapter registers `weixin:<appId>`. */
  appId: z.string().required().description('机器人应用 ID（ilink_bot_id）'),
  /** Bot token obtained by the QR login. */
  token: z.string().required().role('secret').description('机器人访问令牌'),
  /** API root; a QR login may hand out another one, adopted by the platform options. */
  baseUrl: z.string().default(DEFAULT_BASE_URL).description('iLink API 根地址'),
  /** Media CDN root. */
  cdnBaseUrl: z.string().default(DEFAULT_CDN_BASE_URL).description('媒体 CDN 根地址'),
  /** `bot_type` of the provisioning QR login. */
  botType: z.string().default(DEFAULT_BOT_TYPE).description('机器人类型'),
  /** Optional deployment route tag (`SKRouteTag`). */
  routeTag: z.string().description('路由标签（可选）'),
  /** Ordinary request timeout (ms). */
  requestTimeoutMs: z.natural().role('ms').default(30_000).description('普通请求超时'),
  /** Long-poll window of `getupdates` (ms). */
  longPollTimeoutMs: z.natural().role('ms').default(35_000).description('长轮询超时'),
  /** Reconnect policy of the long-poll loop. */
  reconnect: z.object({
    retryIntervalMs: z.natural().role('ms').default(2_000).description('首次重连间隔'),
    maxBackoffMs: z.natural().role('ms').default(60_000).description('最大退避间隔'),
  }).description('重连设置'),
  /** Inbound/outbound media policy. */
  media: z.object({
    downloadInbound: z.boolean().default(true).description('下载收到的图片/文件'),
    maxBytes: z.natural().default(10 * 1024 * 1024).description('单个媒体大小上限'),
  }).description('媒体设置'),
}).description('微信通道适配器配置')

/**
 * Resolve the effective configuration of one bot.
 * @param {Record<string, unknown>} config raw configuration.
 * @returns {object} resolved configuration.
 */
export function resolveConfig(config) {
  // The adapter receives either the schema-parsed object or a hand-built test object; optional nested groups default
  // to `{}` here so a caller can pass only what it cares about (for example `{ appId, token }`).
  const reconnect = config.reconnect ?? {}
  const media = config.media ?? {}
  return {
    appId: String(config.appId),
    token: String(config.token),
    baseUrl: config.baseUrl || DEFAULT_BASE_URL,
    cdnBaseUrl: config.cdnBaseUrl || DEFAULT_CDN_BASE_URL,
    botType: config.botType || DEFAULT_BOT_TYPE,
    routeTag: config.routeTag || undefined,
    requestTimeoutMs: config.requestTimeoutMs ?? 30_000,
    longPollTimeoutMs: config.longPollTimeoutMs ?? 35_000,
    reconnect: {
      retryIntervalMs: reconnect.retryIntervalMs ?? 2_000,
      maxBackoffMs: reconnect.maxBackoffMs ?? 60_000,
    },
    media: {
      downloadInbound: media.downloadInbound !== false,
      maxBytes: media.maxBytes ?? 10 * 1024 * 1024,
    },
  }
}
