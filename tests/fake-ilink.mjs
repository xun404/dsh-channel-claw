/**
 * Minimal fake of the Weixin iLink backend: the routes the adapter and the platform touch, plus an in-memory CDN.
 * Used by the offline test suite; it is not shipped with the bundle.
 *
 * Test design: the fake speaks the real wire shapes (JSON bodies, `ret`/`errcode`, encrypted CDN blobs) on an
 * ephemeral localhost port instead of mocking `fetch`, so the adapter's HTTP encoding, header set, AES round-trip and
 * error classification are exercised end-to-end. State is a plain object exposed as `server.state` so tests can queue
 * inbound messages or inspect request paths without reaching into closures. Routes intentionally answer only what
 * the adapter calls; an unexpected path fails loudly rather than returning an empty 200 that could mask a regression.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

/** Read a request body as raw bytes. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** Start the fake backend on a random loopback port. */
export async function startFakeIlink() {
  const state = {
    baseUrl: '',
    cdnBaseUrl: '',
    blobs: new Map(),
    sent: [],
    typing: [],
    requests: [],
    updates: [],
    messageId: 2000,
    qrPolls: 0,
    qrMode: 'confirm-after-2',
    configMode: 'ok',
    getupdatesDelayMs: 30,
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, state.baseUrl)
    const raw = await readBody(req)
    const text = raw.toString('utf8')
    state.requests.push({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, text })
    const json = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }

    // --- QR login ---------------------------------------------------------------------------------------------
    if (url.pathname === '/ilink/bot/get_bot_qrcode') {
      return json({ qrcode: 'QR-1', qrcode_img_content: 'https://login.example.com/qr/QR-1' })
    }
    if (url.pathname === '/ilink/bot/get_qrcode_status') {
      state.qrPolls += 1
      if (state.qrMode === 'expired') return json({ status: 'expired' })
      if (state.qrMode === 'verify') return json({ status: 'need_verifycode' })
      if (state.qrPolls < 2) return json({ status: 'scaned' })
      return json({
        status: 'confirmed',
        bot_token: 'tok-confirmed',
        ilink_bot_id: 'BOT-CONFIRMED',
        ilink_user_id: 'OWNER-1',
        baseurl: state.baseUrl,
      })
    }

    // --- bot API ----------------------------------------------------------------------------------------------
    if (url.pathname === '/ilink/bot/getupdates') {
      const updates = state.updates
      state.updates = []
      if (updates.length === 0) await new Promise(resolve => setTimeout(resolve, state.getupdatesDelayMs))
      return json({ ret: 0, errcode: 0, msgs: updates, get_updates_buf: 'BUF-1', longpolling_timeout_ms: 1000 })
    }
    if (url.pathname === '/ilink/bot/sendmessage') {
      state.sent.push(JSON.parse(text || '{}'))
      state.messageId += 1
      return json({ ret: 0, message_id: String(state.messageId) })
    }
    if (url.pathname === '/ilink/bot/getconfig') {
      if (state.configMode === 'expired') return json({ errcode: -14, errmsg: 'session timeout' })
      if (state.configMode === 'typing-rpc') return json({ ret: -4, errmsg: 'GetTypingTicket rpc failed' })
      return json({ ret: 0, typing_ticket: 'TICKET-1' })
    }
    if (url.pathname === '/ilink/bot/sendtyping') {
      state.typing.push(JSON.parse(text || '{}'))
      return json({ ret: 0 })
    }
    if (url.pathname === '/ilink/bot/msg/notifystart' || url.pathname === '/ilink/bot/msg/notifystop') {
      return json({ ret: 0 })
    }
    if (url.pathname === '/ilink/bot/getuploadurl') {
      const payload = JSON.parse(text || '{}')
      state.uploadAesKey = Buffer.from(payload.aeskey ?? '', 'hex')
      return json({
        upload_full_url: `${state.cdnBaseUrl}/upload?param=UP-1&filekey=${payload.filekey}`,
        upload_param: 'UP-1',
      })
    }

    // --- CDN --------------------------------------------------------------------------------------------------
    if (url.pathname === '/cdn/upload') {
      const downloadParam = `DP-${state.blobs.size + 1}`
      state.blobs.set(downloadParam, raw)
      res.writeHead(200, { 'x-encrypted-param': downloadParam, 'content-type': 'text/plain' })
      return res.end('ok')
    }
    if (url.pathname === '/cdn/download') {
      const blob = state.blobs.get(url.searchParams.get('encrypted_query_param'))
      if (!blob) {
        res.writeHead(404)
        return res.end('not found')
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(blob.length) })
      return res.end(blob)
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ret: 404 }))
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  state.baseUrl = `http://127.0.0.1:${server.address().port}`
  state.cdnBaseUrl = `${state.baseUrl}/cdn`
  return {
    state,
    /** Push one inbound wire message for the next `getupdates` answer. */
    pushMessage(message) {
      state.updates.push(message)
    },
    /** Encrypt bytes the way the CDN stores them, under a fresh download parameter. */
    storeCdnBlob(plaintext, key) {
      const cipher = createCipheriv('aes-128-ecb', key, null)
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const downloadParam = `DP-${state.blobs.size + 1}`
      state.blobs.set(downloadParam, ciphertext)
      return { downloadParam, aesKeyBase64: key.toString('base64') }
    },
    /** Decrypt one stored blob (test assertion helper). */
    decryptBlob(downloadParam, key) {
      const blob = state.blobs.get(downloadParam)
      const decipher = createDecipheriv('aes-128-ecb', key, null)
      return Buffer.concat([decipher.update(blob), decipher.final()])
    },
    randomKey: () => randomBytes(16),
    async close() {
      await new Promise(resolve => server.close(resolve))
    },
  }
}
