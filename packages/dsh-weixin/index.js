/**
 * Host half of the Weixin bundle: registers the `weixin` platform with the official IM connector.
 *
 * The row this bundle's patch inserts names this package, so installing the bundle is enough — the Bots page then
 * offers Weixin as a platform and runs every enabled Weixin bot as one adapter instance.
 */

export { apply, inject, name } from '@dsh-channel/im-connector-weixin'
export { weixinPlatform, WEIXIN_PLATFORM_ID, WeixinOptions } from '@dsh-channel/im-connector-weixin'
export { WeixinProvisionError, waitForWeixinLogin } from '@dsh-channel/im-connector-weixin'
