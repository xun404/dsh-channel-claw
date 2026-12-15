/**
 * Host half of the Weixin bundle: registers the `weixin` platform with the official IM connector.
 *
 * The row this bundle's patch inserts names this package, so installing the bundle is enough — the Bots page then
 * offers Weixin as a platform and runs every enabled Weixin bot as one adapter instance.
 *
 * Why this file is only re-exports: the actual connector implementation lives in
 * `@dsh-channel/im-connector-weixin` so it can be unit-tested and reasoned about without the installable bundle
 * wrapper, while the bundle row names this package. Keeping the same exports here means programmatic consumers can
 * import either package interchangeably. The Weixin bundle deliberately exports nothing from Claw tools: the two
 * bundles are independent and install separately.
 */

export { apply, inject, name } from '@dsh-channel/im-connector-weixin'
export { weixinPlatform, WEIXIN_PLATFORM_ID, WeixinOptions } from '@dsh-channel/im-connector-weixin'
export { WeixinProvisionError, waitForWeixinLogin } from '@dsh-channel/im-connector-weixin'
