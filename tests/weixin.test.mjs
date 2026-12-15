/**
 * Offline suite of the Weixin channel packages: protocol client, CDN transfer, inbound decoding, the text mode,
 * QR provisioning, readiness and the adapter's polling/send/resource paths against a fake iLink backend.
 *
 * Test design: each behaviour is driven through the real code with only the network replaced by the fake iLink
 * server, so the protocol shapes, AES key encodings and error classification are tested as shipped. Timing-sensitive
 * paths (long poll, persistence debounce) use shortened windows and wait on observable state (request counts, stored
 * rows) rather than fixed sleeps where possible; stored tokens are obviously fake and sized below the secret-scan
 * patterns so the repository gate stays green.
 *
 * Run with `node --test tests/`.
 */

import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'

import {
  WeixinApiError, createWeixinApi, contentOfMessage, decodeMessage, textMode,
} from '../packages/im-adapter-weixin/src/index.js'
import { WeixinBot } from '../packages/im-adapter-weixin/src/bot.js'
import { uploadMedia, downloadMedia } from '../packages/im-adapter-weixin/src/cdn.js'
import { weixinPlatform } from '../packages/im-connector-weixin/src/index.js'
import { startFakeIlink } from './fake-ilink.mjs'

/** Wait until `predicate` holds. */
async function until(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** Minimal Cordis-like context the plain `Bot` base needs. */
function fakeContext(services = {}) {
  return {
    satori: { _loginSeq: 0, _sessionSeq: 0 },
    bots: [],
    on() {},
    get(name) {
      return services[name]
    },
    logger: { info() {}, warn() {}, error() {} },
    parallel: async () => [],
    emit() {},
    effect: () => () => {},
    fiber: {},
    reflect: { provide() {} },
    root: {},
  }
}

/** In-memory `storageDomain` service over one Map. */
function fakeStorageDomain(store) {
  return {
    async open() {
      return {
        table: () => ({
          get: key => store.get(key),
          put: async (key, value) => { store.set(key, value) },
          delete: async key => { store.delete(key) },
        }),
        close: async () => {},
      }
    },
  }
}

/** One direct inbound message of the wire protocol. */
function wireMessage(overrides = {}) {
  return {
    message_id: 'M1',
    from_user_id: 'USER1',
    to_user_id: '',
    message_type: 1,
    create_time_ms: Date.now(),
    context_token: 'CTX-1',
    item_list: [{ type: 1, text_item: { text: '你好，机器人' } }],
    ...overrides,
  }
}

let server
before(async () => {
  server = await startFakeIlink()
})
after(async () => {
  await server.close()
})

describe('protocol client', () => {
  test('getupdates sends the bot credential and reads messages losslessly', async () => {
    server.pushMessage(wireMessage({ message_id: '9007199254740993' }))
    const api = createWeixinApi({ baseUrl: server.state.baseUrl, token: 'tok-1', routeTag: 'tag-1' })
    const answer = await api.getUpdates({ syncBuf: '', timeoutMs: 2000 })
    assert.equal(answer.msgs.length, 1)
    // A 64-bit id must survive as the exact decimal string, not a rounded number.
    assert.equal(answer.msgs[0].message_id, '9007199254740993')
    assert.equal(answer.syncBuf, 'BUF-1')
    const poll = server.state.requests.find(request => request.path === '/ilink/bot/getupdates')
    assert.equal(poll.headers.authorization, 'Bearer tok-1')
    assert.equal(poll.headers['ilink-app-id'], 'bot')
    assert.ok(poll.headers['x-wechat-uin'])
    assert.equal(poll.query.get('_cradle_hostname'), 'gtag-1')
  })

  test('sendMessage posts the text item and reply context', async () => {
    server.state.sent.length = 0
    const api = createWeixinApi({ baseUrl: server.state.baseUrl, token: 'tok-1' })
    const answer = await api.sendMessage({
      to: 'USER1',
      items: [{ type: 1, text_item: { text: '收到' } }],
      contextToken: 'CTX-9',
      clientId: 'client-1',
    })
    assert.ok(answer.messageId)
    const sent = server.state.sent.at(-1)
    assert.equal(sent.msg.to_user_id, 'USER1')
    assert.equal(sent.msg.context_token, 'CTX-9')
    assert.equal(sent.msg.client_id, 'client-1')
    assert.equal(sent.msg.item_list[0].text_item.text, '收到')
    assert.equal(sent.base_info.bot_agent, 'DeepSeekHarness/0.1.0')
  })
})

describe('CDN transfer', () => {
  test('uploads encrypted bytes and downloads them back decrypted', async () => {
    const api = createWeixinApi({ baseUrl: server.state.baseUrl, token: 'tok-1' })
    const plaintext = Buffer.from('weixin media payload', 'utf8')
    const uploaded = await uploadMedia({
      api,
      cdnBaseUrl: server.state.cdnBaseUrl,
      bytes: plaintext,
      kind: 'image',
      toUserId: 'USER1',
    })
    const key = JSON.parse(uploaded.key)
    assert.equal(key.plainSize, plaintext.length)
    assert.notEqual(server.state.blobs.size, 0)
    // The CDN received AES-128-ECB ciphertext, not the plaintext.
    assert.notDeepEqual(server.state.blobs.get(key.downloadParam), plaintext)

    const downloaded = await downloadMedia({
      cdnBaseUrl: server.state.cdnBaseUrl,
      media: { encrypt_query_param: key.downloadParam, aes_key: Buffer.from(key.aeskeyHex, 'hex').toString('base64') },
    })
    assert.deepEqual(downloaded.bytes, plaintext)
  })
})

describe('inbound decoding', () => {
  test('keeps a structured element tree and the per-message context token', () => {
    const bot = { getInternalUrl: path => `satori:weixin/BOT1${path}`, ctx: { satori: { _sessionSeq: 0 } } }
    const message = wireMessage({
      item_list: [
        { type: 1, text_item: { text: '看图' } },
        {
          type: 2,
          image_item: {
            media: { encrypt_query_param: 'DP-X', aes_key: 'AAAAAAAAAAAAAAAAAAAAAA==' },
            aeskey: '00112233445566778899aabbccddeeff',
          },
        },
      ],
    })
    const session = decodeMessage(bot, message)
    assert.ok(session)
    assert.equal(session.type, 'message')
    assert.equal(session.event.id, 'M1')
    const inbound = session.message
    assert.equal(inbound.chat.type, 'direct')
    assert.equal(inbound.chat.id, 'USER1')
    assert.equal(inbound.mentions.self, true)
    assert.equal(inbound.referrer.contextToken, 'CTX-1')
    assert.equal(inbound.content.type, 'message')
    assert.equal(inbound.content.children[0].type, 'text')
    assert.equal(inbound.content.children[0].attrs.content, '看图')
    assert.equal(inbound.content.children[1].type, 'img')
    assert.match(inbound.content.children[1].attrs.src, /satori:weixin\/BOT1\/media\/M1\/1/)
  })

  test('ignores a message the bot itself wrote', () => {
    const bot = { getInternalUrl: path => path, ctx: { satori: { _sessionSeq: 0 } } }
    assert.equal(decodeMessage(bot, wireMessage({ message_type: 2 })), undefined)
  })

  test('contentOfMessage never produces empty content', () => {
    const bot = { getInternalUrl: path => path, ctx: { satori: { _sessionSeq: 0 } } }
    const content = contentOfMessage(bot, wireMessage({ item_list: [] }))
    assert.equal(content.type, 'message')
    assert.ok(content.children.length >= 1)
  })
})

describe('text mode', () => {
  test('assembles text and media into platform messages', () => {
    const ref = { kind: 'image', src: 'https://example.com/a.png', meta: {} }
    const nodes = ['第一行', { kind: 'block' }, '第二行', { kind: 'media', tag: 'img', mediaKind: 'image', ref, label: '[图片]', path: 'p' }]
    const ctx = {
      render: () => [],
      resource: () => ref,
      stableId: () => 'p',
      limit: () => undefined,
      text: () => '',
      transform: () => [],
      report: { degraded: [], moved: [], split: 0, folded: 0, dropped: [], fallbacks: [] },
      ancestors: [],
      stream: undefined,
    }
    const drafts = textMode.assemble(nodes, {}, ctx)
    assert.equal(drafts.length, 2)
    assert.equal(drafts[0].kind, 'text')
    assert.equal(drafts[0].text, '第一行\n第二行')
    assert.equal(drafts[1].kind, 'media')
    assert.equal(drafts[1].mediaKind, 'image')

    const textPayload = textMode.serialize({ draft: drafts[0], resolved: new Map() }, {})
    assert.deepEqual(textPayload, { kind: 'text', text: '第一行\n第二行' })
    const mediaPayload = textMode.serialize(
      { draft: drafts[1], resolved: new Map([[ref, { key: '{"downloadParam":"DP-1"}' }]]) },
      {},
    )
    assert.equal(mediaPayload.kind, 'media')
    assert.equal(mediaPayload.key, '{"downloadParam":"DP-1"}')
  })
})

describe('platform provisioning and readiness', () => {
  test('provision renders the QR page and returns the bot credentials', async () => {
    server.state.qrPolls = 0
    const platform = weixinPlatform()
    const notices = []
    const provisioned = await platform.provision({
      options: { baseUrl: server.state.baseUrl, cdnBaseUrl: server.state.cdnBaseUrl, botType: 'bot' },
      label: '测试微信机器人',
      signal: new AbortController().signal,
      notify: notice => notices.push(notice),
      prompt: async () => '',
    })
    assert.equal(platform.id, 'weixin')
    assert.equal(platform.satoriId(provisioned.appId), `weixin:${provisioned.appId}`)
    assert.equal(provisioned.appId, 'BOT-CONFIRMED')
    assert.equal(provisioned.secret, 'tok-confirmed')
    assert.equal(provisioned.owner, 'OWNER-1')
    assert.equal(provisioned.options.baseUrl, server.state.baseUrl)
    assert.ok(notices[0].url.startsWith('https://login.example.com/qr/'))
  })

  test('provision reports an expired QR code', async () => {
    server.state.qrMode = 'expired'
    const platform = weixinPlatform()
    await assert.rejects(
      platform.provision({
        options: { baseUrl: server.state.baseUrl, cdnBaseUrl: server.state.cdnBaseUrl, botType: 'bot' },
        label: '测试',
        signal: new AbortController().signal,
        notify: () => {},
        prompt: async () => '',
      }),
      error => error.code === 'expired',
    )
    server.state.qrMode = 'confirm-after-2'
  })

  test('check reports ready and detects an expired token', async () => {
    const platform = weixinPlatform()
    const options = { baseUrl: server.state.baseUrl, cdnBaseUrl: server.state.cdnBaseUrl, botType: 'bot' }
    const ready = await platform.check({ owner: 'OWNER-1' }, options, 'tok-1', new AbortController().signal)
    assert.deepEqual(ready, { kind: 'ready' })

    server.state.configMode = 'expired'
    const expired = await platform.check({ owner: 'OWNER-1' }, options, 'tok-1', new AbortController().signal)
    assert.equal(expired.kind, 'incomplete')
    assert.equal(expired.issues[0].code, 'auth')

    // A business `ret` from the typing-ticket RPC means the token was accepted, so the bot is ready.
    server.state.configMode = 'typing-rpc'
    const typingRpc = await platform.check({ owner: 'OWNER-1' }, options, 'tok-1', new AbortController().signal)
    assert.deepEqual(typingRpc, { kind: 'ready' })
    server.state.configMode = 'ok'
  })
})

describe('adapter bot', () => {
  test('polls inbound messages, answers and reads inbound media', async () => {
    const ctx = fakeContext()
    const config = {
      appId: 'BOT1',
      token: 'tok-1',
      baseUrl: server.state.baseUrl,
      cdnBaseUrl: server.state.cdnBaseUrl,
      longPollTimeoutMs: 200,
      reconnect: { retryIntervalMs: 10, maxBackoffMs: 50 },
    }
    const bot = new WeixinBot(ctx, config)
    assert.equal(bot.id, 'weixin:BOT1')
    assert.equal(bot.selfId, 'BOT1')
    assert.equal(bot.modeOrder[0], 'text')
    assert.equal(typeof bot.modes.text.assemble, 'function')

    const captured = []
    bot.receive = async session => {
      captured.push(session)
    }
    server.pushMessage(wireMessage())
    await bot.connect()
    try {
      await until(() => captured.length > 0)
      assert.equal(captured[0].message.content.children[0].attrs.content, '你好，机器人')
    } finally {
      await bot.disconnect()
    }

    // Outbound text carries the reply context taken from the trigger's referrer.
    server.state.sent.length = 0
    const part = await bot.sendPayload(
      { kind: 'text', text: '收到，马上处理' },
      { chat: { id: 'USER1', type: 'direct' }, referrer: { contextToken: 'CTX-1' } },
      { options: {} },
    )
    assert.ok(part.id)
    assert.equal(server.state.sent.at(-1).msg.context_token, 'CTX-1')
    assert.equal(server.state.sent.at(-1).msg.item_list[0].text_item.text, '收到，马上处理')

    // A typing indicator pair surrounds the exchange (best effort; the reference does the same).
    await until(() => server.state.typing.some(entry => entry.status === 2))
    assert.ok(server.state.typing.some(entry => entry.status === 1))

    // An inbound picture is served through the satori: resource URL, decrypted on demand.
    const plaintext = Buffer.from('image-bytes', 'utf8')
    const key = server.randomKey()
    const stored = server.storeCdnBlob(plaintext, key)
    bot.mediaCache.set('M-IMG', [
      {
        type: 2,
        image_item: { media: { encrypt_query_param: stored.downloadParam, aes_key: stored.aesKeyBase64 }, aeskey: key.toString('hex') },
      },
    ])
    const response = await bot.getResource('satori:weixin/BOT1/media/M-IMG/0')
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), plaintext)

    // Classified failures reach the core taxonomy.
    const classified = bot.classify(new WeixinApiError('rate limited', { kind: 'rate-limit', published: 'no' }))
    assert.equal(classified.kind, 'rate-limit')
    assert.equal(classified.published, 'no')
  })

  test('restores the saved cursor and context tokens and persists new ones', async () => {
    const store = new Map([
      ['BOT-STATE', { syncBuf: 'SAVED-BUF', contextTokens: { USER1: 'CTX-SAVED' }, updatedAt: 1 }],
    ])
    const ctx = fakeContext({ storageDomain: fakeStorageDomain(store) })
    const bot = new WeixinBot(ctx, {
      appId: 'BOT-STATE',
      token: 'tok-1',
      baseUrl: server.state.baseUrl,
      cdnBaseUrl: server.state.cdnBaseUrl,
      longPollTimeoutMs: 200,
      reconnect: { retryIntervalMs: 10, maxBackoffMs: 50 },
    })
    const captured = []
    bot.receive = async session => { captured.push(session) }
    server.state.requests.length = 0
    server.pushMessage(wireMessage())
    await bot.connect()
    try {
      await until(() => captured.length > 0)
      // The first poll of this process resumed from the saved cursor, not from an empty one.
      const polls = server.state.requests.filter(request => request.path === '/ilink/bot/getupdates')
      const first = JSON.parse(polls[0].text)
      assert.equal(first.get_updates_buf, 'SAVED-BUF')
      // The inbound message's fresh context token is written back durably.
      await until(() => store.get('BOT-STATE')?.contextTokens?.USER1 === 'CTX-1')
      assert.equal(store.get('BOT-STATE').syncBuf, 'BUF-1')
    } finally {
      await bot.disconnect()
    }
  })
})
