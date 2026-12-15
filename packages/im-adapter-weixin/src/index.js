/**
 * Weixin adapter entry: the class the IM connector mounts, one instance per bot.
 *
 * @module @dsh-channel/im-adapter-weixin
 */

export { WeixinBot, WeixinBot as default } from './bot.js'
export { Config, resolveConfig } from './config.js'
export {
  createWeixinApi, WeixinApiError, DEFAULT_BASE_URL, DEFAULT_CDN_BASE_URL, DEFAULT_BOT_TYPE,
  SESSION_TIMEOUT_ERRCODE,
} from './api.js'
export { textMode } from './modes/text.js'
export { weixinStateDomain, openWeixinState } from './state.js'
export { contentOfMessage, decodeMessage, textOfItems, ITEM_TYPE } from './decode.js'
