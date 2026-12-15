/**
 * Shared sender/bot identity and admin matching for Claw tools.
 *
 * The command-permission layer (`commands.js`) and the role-preset router (`roles.js`) must agree on exactly who is
 * an "admin": otherwise a sender could be allowed to set an admin preset through one path while being denied
 * privileged commands through the other. Keeping the matching in one module gives both layers one rule:
 *
 * - the sender matches an entry in `commandAdmins` as a bare platform user id (`ou_xxx`, Weixin `o9…@im.wechat`),
 *   as `platform:userId` (`weixin:o9…`), or as `botId|userId` with either the Satori bot id (`weixin:f92f…|o9…`,
 *   the native convention) or the connector record id (`bot-9fdf…|o9…`); or
 * - the sender is the bot's recorded owner (`imConnector` bot record, the person who scanned the QR code), which is
 *   always an admin so switching a bot to admin-only (or to the admin preset) never locks its owner out.
 *
 * `botInfo` also resolves the connector record and its native dispatcher config; the role layer uses the resolved
 * source config from the event first and falls back to this record, while `/effort` reads provider/model from it.
 *
 * @module @dsh-channel/dsh-channel-claw/identity
 */

/** Read one volatile config reference or a plain value (tests pass plain values). */
export function readValue(field, fallback) {
  const value = field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field
  return value === undefined ? fallback : value
}

/** Read a string config field with a fallback. */
export function readString(field, fallback) {
  const value = readValue(field, fallback)
  return typeof value === 'string' ? value : fallback
}

/** Read a finite numeric config field with a fallback (volatile reference or plain value). */
export function readNumber(field, fallback) {
  const value = readValue(field, fallback)
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Read a trimmed, non-empty string list. */
export function readStringArray(field) {
  const value = readValue(field, [])
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string').map(entry => entry.trim()).filter(Boolean) : []
}

/**
 * Read a plain string map (trimmed values, non-string entries dropped).
 *
 * An explicitly stored empty string is kept: for the role-preset maps it means "follow the bot's native Bots-page
 * preset", which is different from the key being absent (use the built-in Claw preset default).
 */
export function readStringMap(field) {
  const value = readValue(field, {})
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const result = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry.trim()
  }
  return result
}

/** Error text of an unknown thrown value. */
export function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the bot/sender identity helpers of one Claw tools instance.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context; `imConnector` is looked up optionally.
 * @param {{commandAdmins?: unknown}} [config] row configuration (volatile references or plain values).
 * @returns {{botInfo: (event: any) => any, isAdmin: (event: any, bot?: any) => boolean}}
 */
export function createClawIdentity(ctx, config = {}) {
  /** Configured admin sender entries. */
  const adminEntries = () => readStringArray(config.commandAdmins)

  /**
   * Identify the bot and platform behind a message.
   *
   * `event.source.id` is the admission-rule id (`im-connector:bot-<hex>` for connector bots) and also the suffix of
   * the native dispatcher session key; `event.source.bot`/`event.bot` carry the Satori id (`weixin:<appId>`). The
   * optional connector lookup supplies the recorded label, owner and dispatch when the connector service is mounted.
   */
  const botInfo = (event) => {
    const source = event?.source ?? {}
    const sourceId = typeof source.id === 'string' ? source.id : ''
    const botId = sourceId.startsWith('im-connector:') ? sourceId.slice('im-connector:'.length) : undefined
    let record
    try {
      const connector = ctx.get('imConnector')
      if (botId !== undefined && connector && typeof connector.get === 'function') record = connector.get(botId)
    } catch {
      record = undefined
    }
    const platform = typeof event?.bot?.platform === 'string'
      ? event.bot.platform
      : typeof source.bot === 'string' ? source.bot.split(':')[0] : ''
    return {
      sourceId,
      botId,
      platform,
      label: typeof record?.label === 'string' ? record.label : undefined,
      owner: typeof record?.owner === 'string' ? record.owner : undefined,
      dispatch: record?.access?.dispatch,
    }
  }

  /**
   * Whether the message sender counts as an admin: matches `commandAdmins`, or is the bot's recorded owner.
   *
   * Matching forms are documented in the module header. The owner check is what makes admin-only behaviour safe for
   * the person who created the bot; a manually entered bot without a recorded owner still needs an entry.
   */
  const isAdmin = (event, bot = botInfo(event)) => {
    const sender = event?.message?.sender?.id
    if (typeof sender !== 'string' || sender === '') return false
    const platform = bot.platform
    const chatBot = event?.message?.chat?.bot
    const ids = new Set([sender])
    if (platform) ids.add(`${platform}:${sender}`)
    if (typeof chatBot === 'string' && chatBot) ids.add(`${chatBot}|${sender}`)
    if (bot.botId) ids.add(`${bot.botId}|${sender}`)
    if (adminEntries().some(entry => ids.has(entry))) return true
    if (bot.owner !== undefined && (bot.owner === sender || (platform && bot.owner === `${platform}:${sender}`))) return true
    return false
  }

  return { botInfo, isAdmin }
}
