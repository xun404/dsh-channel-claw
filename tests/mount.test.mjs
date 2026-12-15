/**
 * Mounts the adapter as a real Cordis plugin over the Satori service, which is what the IM connector does for one
 * enabled bot. This exercises configuration validation, class-plugin instantiation, bot registration and teardown —
 * the parts the unit tests above stub out.
 *
 * Test design: this is the one test that runs a real Cordis context and the real Satori service, because class-plugin
 * wiring, schema validation and fiber disposal cannot be proven against a fake context. Everything that could touch
 * the network points at the in-process fake iLink server, and the long-poll window is shortened so the test only waits
 * for one real poll before disposing the fiber. Teardown is asserted (zero bots) so a leak in `connect`/`disconnect`
 * fails here rather than surfacing as a dangling loop in a profile.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import Satori from '@deepseek-ai/cordis-plugin-im-core'
import { after, before, test } from 'node:test'

import { WeixinBot } from '../packages/im-adapter-weixin/src/index.js'
import { startFakeIlink } from './fake-ilink.mjs'

let server
before(async () => {
  server = await startFakeIlink()
})
after(async () => {
  await server.close()
})

test('mounts the bot through the IM core service and tears it down', async () => {
  const ctx = new Context()
  await ctx.plugin(Satori)
  assert.ok(ctx.get('satori'))
  assert.equal(ctx.bots.length, 0)

  const fiber = ctx.plugin(WeixinBot, {
    appId: 'BOT-MOUNT',
    token: 'tok-mount',
    baseUrl: server.state.baseUrl,
    cdnBaseUrl: server.state.cdnBaseUrl,
    longPollTimeoutMs: 200,
    reconnect: { retryIntervalMs: 10, maxBackoffMs: 50 },
  })
  await fiber
  assert.equal(ctx.bots.length, 1)
  const bot = ctx.bots[0]
  assert.equal(bot.id, 'weixin:BOT-MOUNT')
  assert.equal(bot.selfId, 'BOT-MOUNT')
  assert.equal(bot.platform, 'weixin')
  assert.equal(typeof bot.modes.text.assemble, 'function')

  // The long-poll loop is running: it asked the backend for updates. Polling the fake's request log avoids a fixed
  // sleep; the deadline is generous only to keep a slow CI runner from flaking on startup scheduling.
  const polls = () => server.state.requests.filter(request => request.path === '/ilink/bot/getupdates').length
  const started = Date.now()
  while (polls() === 0) {
    if (Date.now() - started > 3000) throw new Error('the bot never polled')
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  await fiber.dispose()
  assert.equal(ctx.bots.length, 0)
})
