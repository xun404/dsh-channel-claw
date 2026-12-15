/**
 * Weixin CDN media transfer: AES-128-ECB at rest, `getuploadurl` for uploads, `download?encrypted_query_param`
 * for reads.
 *
 * The key reaches JSON in two encodings that both appear in the wild: `base64(raw 16 bytes)` for images and
 * `base64(hex string)` for files, voice and video; {@link parseAesKey} accepts both.
 *
 * @module @dsh-channel/im-adapter-weixin/cdn
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { DEFAULT_CDN_BASE_URL } from './api.js'

/** Encrypt with AES-128-ECB + PKCS#7. */
export function encryptAesEcb(plaintext, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

/** Decrypt AES-128-ECB + PKCS#7. */
export function decryptAesEcb(ciphertext, key) {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** Ciphertext size of a plaintext under PKCS#7 padding. */
export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16
}

/** Build the CDN download URL of an `encrypted_query_param`. */
export function buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl = DEFAULT_CDN_BASE_URL) {
  return `${cdnBaseUrl.replace(/\/$/, '')}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`
}

/** Build the CDN upload URL of an `upload_param`. */
export function buildCdnUploadUrl({ cdnBaseUrl = DEFAULT_CDN_BASE_URL, uploadParam, filekey }) {
  return `${cdnBaseUrl.replace(/\/$/, '')}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
}

/**
 * Parse a `CDNMedia.aes_key` into the raw 16-byte key.
 * @param {string} aesKeyBase64 the JSON field.
 * @returns {Buffer} the AES key.
 */
export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(String(aesKeyBase64), 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new Error(`weixin: unsupported aes_key encoding (${decoded.length} bytes after base64)`)
}

/** Media type ids of the upload endpoint. */
export const UPLOAD_MEDIA_TYPE = {
  image: 1,
  video: 2,
  file: 3,
  voice: 4,
}

/** How long an uploaded key is reused before a new upload (ms). */
const UPLOAD_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Upload bytes to the CDN and return the values `item_list` needs.
 *
 * @param {object} params
 * @param {ReturnType<import('./api.js').createWeixinApi>} params.api protocol client.
 * @param {string} params.cdnBaseUrl CDN root.
 * @param {Uint8Array} params.bytes plaintext bytes.
 * @param {'image'|'video'|'file'|'voice'} params.kind media kind.
 * @param {string} params.toUserId recipient, used by the backend's quota check.
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{key: string, filekey: string, downloadParam: string, aeskeyHex: string, plainSize: number, cipherSize: number, expiresAt: number}>}
 */
export async function uploadMedia({ api, cdnBaseUrl = DEFAULT_CDN_BASE_URL, bytes, kind, toUserId, signal }) {
  signal?.throwIfAborted()
  const plaintext = Buffer.from(bytes)
  const rawsize = plaintext.length
  const rawfilemd5 = createHash('md5').update(plaintext).digest('hex')
  const filesize = aesEcbPaddedSize(rawsize)
  const filekey = randomBytes(16).toString('hex')
  const aeskey = randomBytes(16)
  const upload = await api.getUploadUrl(
    {
      filekey,
      media_type: UPLOAD_MEDIA_TYPE[kind] ?? UPLOAD_MEDIA_TYPE.file,
      to_user_id: toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskey.toString('hex'),
    },
    { signal },
  )
  const fullUrl = typeof upload?.upload_full_url === 'string' ? upload.upload_full_url.trim() : ''
  const uploadParam = upload?.upload_param
  if (!fullUrl && !uploadParam) throw new Error('weixin: getuploadurl returned no upload URL')
  const url = fullUrl || buildCdnUploadUrl({ cdnBaseUrl, uploadParam, filekey })
  const ciphertext = encryptAesEcb(plaintext, aeskey)

  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    signal?.throwIfAborted()
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(ciphertext),
        signal,
      })
      if (response.status >= 400 && response.status < 500) {
        const detail = response.headers.get('x-error-message') ?? (await response.text())
        throw new Error(`weixin: CDN upload rejected (${response.status}): ${detail}`)
      }
      if (response.status !== 200) {
        throw new Error(`weixin: CDN upload failed (${response.status})`)
      }
      const downloadParam = response.headers.get('x-encrypted-param')
      if (!downloadParam) throw new Error('weixin: CDN upload answer has no x-encrypted-param header')
      return {
        key: JSON.stringify({ filekey, downloadParam, aeskeyHex: aeskey.toString('hex'), plainSize: rawsize, cipherSize: filesize }),
        filekey,
        downloadParam,
        aeskeyHex: aeskey.toString('hex'),
        plainSize: rawsize,
        cipherSize: filesize,
        expiresAt: Date.now() + UPLOAD_KEY_TTL_MS,
      }
    } catch (error) {
      lastError = error
      if (String(error).includes('rejected')) throw error
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 250))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('weixin: CDN upload failed')
}

/**
 * Download one CDN media reference and decrypt it when it carries a key.
 *
 * @param {object} params
 * @param {string} [params.cdnBaseUrl] CDN root.
 * @param {{encrypt_query_param?: string, aes_key?: string, full_url?: string}} params.media CDN reference.
 * @param {string} [params.aesKeyHex] raw key as hex (the inbound `image_item.aeskey` field).
 * @param {number} [params.maxBytes] byte bound.
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{bytes: Buffer, mime?: string}>}
 */
export async function downloadMedia({ cdnBaseUrl = DEFAULT_CDN_BASE_URL, media, aesKeyHex, maxBytes = 10 * 1024 * 1024, signal }) {
  const url = media?.full_url?.trim() || (media?.encrypt_query_param ? buildCdnDownloadUrl(media.encrypt_query_param, cdnBaseUrl) : '')
  if (!url) throw new Error('weixin: media reference has no download URL')
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error(`weixin: CDN download failed (${response.status})`)
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`weixin: media exceeds ${maxBytes} bytes`)
  const encrypted = Buffer.from(await response.arrayBuffer())
  if (encrypted.length > maxBytes + 64) throw new Error(`weixin: media exceeds ${maxBytes} bytes`)
  const mime = response.headers.get('content-type') ?? undefined
  const keySource = aesKeyHex ? Buffer.from(aesKeyHex, 'hex').toString('base64') : media?.aes_key
  if (!keySource) return { bytes: encrypted, mime }
  return { bytes: decryptAesEcb(encrypted, parseAesKey(keySource)), mime }
}

/** Placeholder used by `serialize` for a resolved media key. */
export function parseUploadKey(key) {
  try {
    return JSON.parse(key)
  } catch {
    return undefined
  }
}
