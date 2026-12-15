/**
 * Durable adapter state: the `get_updates_buf` cursor and the per-conversation `context_token` cache.
 *
 * Both are recovery facts, not credentials: the cursor decides which messages the next process still receives, and a
 * context token is the reply context of the last inbound message. The reference channel persists both per account
 * (its `sync-buf` and `context-tokens` files), because a restart that starts from an empty cursor either replays or
 * misses messages depending on the server. This module stores them through `ctx.storageDomain`, so they live beside
 * the IM host's own domains and never in the source tree.
 *
 * Storage is optional: a composition without `storageDomain` keeps the state in memory, exactly as before. That is a
 * deliberate degradation, not a failure: a headless test or a minimal composition still polls, it just restarts from
 * an empty cursor after a process exit (acceptable there, costly in production, which is why the web profile — which
 * provides `storageDomain` — persists).
 *
 * Why `version: 1` on the domain: the storage layer migrates a record by domain version; bumping it is the hook for
 * changing the record shape later without guessing the old one. `accounts` is keyed by `appId` (one bot per row) so
 * a second bot of the same profile does not overwrite the first one's cursor. `updatedAt` is diagnostic only (it makes
 * a stale row visible in the storage file and has no behaviour attached).
 *
 * @module @dsh-channel/im-adapter-weixin/state
 */

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

/** One account's recovery state. */
const accountRecord = z.object({
  /** Server cursor from the last successful `getupdates`. */
  syncBuf: z.string(),
  /** `context_token` of the last inbound message of one conversation, keyed by chat id. */
  contextTokens: z.record(z.string(), z.string()),
  updatedAt: z.number(),
})

/** The adapter's durable domain. */
export const weixinStateDomain = defineDomain({
  name: 'weixin_channel',
  version: 1,
  tables: { accounts: domainTable(accountRecord) },
})

/**
 * Open the state domain when the composition provides one.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 * @returns {Promise<{table: any, close: () => Promise<void>} | undefined>} the domain handle, or undefined when the
 *   profile has no storage form.
 */
export async function openWeixinState(ctx) {
  const storage = ctx.get('storageDomain')
  if (!storage) return undefined
  try {
    const domain = await storage.open(weixinStateDomain)
    return {
      table: () => domain.table('accounts'),
      close: () => domain.close(),
    }
  } catch (error) {
    try {
      ctx.logger?.warn(`weixin: durable state unavailable: ${String(error)}`)
    } catch {}
    return undefined
  }
}
