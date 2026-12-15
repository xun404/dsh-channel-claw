/**
 * `@dsh-channel/im-connector-weixin` entry: register the `weixin` platform with the IM connector.
 *
 * Mounting this plugin is the only requirement. It injects `imConnector`, so it stays inactive in profiles without
 * the official IM bundle and starts no work of its own — every bot runs only while the user created one on the Bots
 * page.
 *
 * Why the answer renderer lives here and not in the adapter: it is a host-side policy that needs the IM host
 * (`ctx.im`) and the connector's source record, while the adapter is a per-bot transport object mounted by the
 * connector and never sees the dispatcher. Keeping both registrations in one apply also means unloading the Weixin
 * bundle removes the platform and the renderer together, so the session `output` it records never points at a
 * missing renderer. The two bundles stay independent: Claw tools registers nothing here and the Weixin bundle does
 * not depend on Claw tools.
 *
 * @module @dsh-channel/im-connector-weixin
 */

import { registerWeixinAnswer } from './answer.js'
import { weixinPlatform } from './platform.js'

/** Plugin name. */
export const name = 'im-connector-weixin'

/** The connector registry this row registers into, and the IM host whose turns it answers. */
export const inject = ['imConnector', 'im']

/** The plugin has no configuration; a bot's options live on its connector record. */
export function apply(ctx) {
  // Both registrations are effects: disposing the row unregisters the platform and the renderer in reverse order.
  // Platform first so the Bots page can create/find bots, then the answer routing that takes over their messages.
  ctx.effect(() => ctx.imConnector.registerPlatform(weixinPlatform()), 'imConnector.registerPlatform(weixin)')
  // Claim Weixin messages with a dispatcher session that publishes the final answer, so a model that forgets the
  // explicit `im_reply` call still answers the chat (the behavior the reference channel has).
  ctx.effect(() => registerWeixinAnswer(ctx), 'weixin: answer renderer')
}

export { weixinPlatform, WEIXIN_PLATFORM_ID, WeixinOptions } from './platform.js'
export { WeixinProvisionError, waitForWeixinLogin } from './login-qr.js'
export { checkWeixinReadiness } from './readiness.js'
export { registerWeixinAnswer, WEIXIN_ANSWER_OUTPUT } from './answer.js'
