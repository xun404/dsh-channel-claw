/**
 * Context-window measurement shared by idle compaction and the `/context` command.
 *
 * DSH's token meter exposes two complementary views: `contextPressure()` reports the newest provider-reported prompt
 * size and routed context window, while `measure()` replays the current surface into route-priced per-node tokens and
 * `totalTokens`/`surfaceTokens`. The idle watcher needs the compactable span — the surface minus a leading system
 * prompt and the one retained last node, which is what manual `/compact` shadows (`selectCompactableRange(..., 0)`) —
 * and `/context` reports both the prompt/window usage and that compactable figure so an operator can see why idle
 * compaction will or will not trigger. All helpers are read-only and return undefined/estimates when the optional
 * token meter is unavailable.
 *
 * @module @dsh-channel/dsh-channel-claw/context
 */

/** Default idle window: 30 minutes without any message. */
export const DEFAULT_IDLE_MS = 30 * 60 * 1000

/** Default compactable-history floor below which an idle session is not compacted. */
export const DEFAULT_MIN_TOKENS = 8_000

/** Format an integer token count with thousands separators (stable across locales for tests and chat). */
function formatTokens(value) {
  return Math.round(value).toLocaleString('en-US')
}

/**
 * Sum the surface tokens a manual/idle `/compact` would shadow.
 *
 * The range starts at the first non-system surface node and ends at the second-to-last node (the last node is retained
 * verbatim by `selectCompactableRange(..., 0)`); tool-pairing adjustments in DSH can only shrink that span, so this is
 * an upper bound. Returns undefined when `measure` is unavailable and 0 when nothing is compactable (for example a
 * session whose surface is only its system prompt + one message/checkpoint).
 */
function compactableFromNodes(session, nodes) {
  if (!Array.isArray(nodes)) return undefined
  if (nodes.length === 0) return 0
  let first = 0
  try {
    if (session?.eventAt?.(nodes[0]?.seq)?.type === 'system/message') first = 1
  } catch {
    // Without event lookup, count from the first node; the estimate is still a useful upper bound.
  }
  let tokens = 0
  for (let index = first; index < nodes.length - 1; index += 1) tokens += Number(nodes[index]?.tokens) || 0
  return tokens
}

/** Compactable history tokens of one session, or undefined when the token meter cannot measure it. */
export function compactableHistoryTokens(session, tokenMeter) {
  if (!tokenMeter || typeof tokenMeter !== 'object' || typeof tokenMeter.measure !== 'function') return undefined
  try {
    const measurement = tokenMeter.measure(session)
    return compactableFromNodes(session, measurement?.nodes)
  } catch {
    return undefined
  }
}

/**
 * Read the context-window snapshot used by `/context`.
 *
 * `currentTokens` prefers `measure().totalTokens` (current request pressure after replays and compaction); when only
 * provider-reported pressure is available it falls back to that. `estimated` is true when the measurement is not
 * anchored on provider usage (for example a session with no completed request yet).
 */
export function contextMeasurement(session, tokenMeter) {
  const result = {
    currentTokens: undefined,
    contextWindow: undefined,
    estimated: true,
    pressureTokens: undefined,
    surfaceTokens: undefined,
    messageCount: undefined,
    compactableTokens: undefined,
  }
  if (!tokenMeter || typeof tokenMeter !== 'object') return result
  try {
    if (typeof tokenMeter.contextPressure === 'function') {
      const pressure = tokenMeter.contextPressure(session) ?? {}
      if (Number.isFinite(pressure.pressureTokens) && pressure.pressureTokens >= 0) result.pressureTokens = pressure.pressureTokens
      if (Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0) result.contextWindow = pressure.contextWindow
    }
  } catch {
    // A broken pressure projection only drops the window/reported size; the surface measurement may still work.
  }
  try {
    if (typeof tokenMeter.measure === 'function') {
      const measurement = tokenMeter.measure(session)
      if (measurement && typeof measurement === 'object') {
        // An empty, unanchored surface (`baseline.kind === 'none'`) has no usage to report yet; let the pressure
        // fallback or the "no usage recorded" reply handle it instead of showing a misleading 0% estimate.
        if (Number.isFinite(measurement.totalTokens) && measurement.totalTokens >= 0
          && (measurement.baseline?.kind !== 'none' || measurement.totalTokens > 0)) {
          result.currentTokens = measurement.totalTokens
          result.estimated = measurement.baseline?.kind !== 'usage'
        }
        if (Number.isFinite(measurement.surfaceTokens) && measurement.surfaceTokens >= 0) {
          result.surfaceTokens = measurement.surfaceTokens
        }
        const nodes = Array.isArray(measurement.nodes) ? measurement.nodes : []
        result.messageCount = nodes.length
        result.compactableTokens = compactableFromNodes(session, nodes)
      }
    }
  } catch {
    // Fall back to provider pressure only.
  }
  if (result.currentTokens === undefined && result.pressureTokens !== undefined) {
    result.currentTokens = result.pressureTokens
    result.estimated = false
  }
  return result
}

/**
 * Build the plain-text `/context` reply.
 *
 * `roleLabel` / `preset` are supplied for IM dispatcher sessions and omitted for generic agent sessions; `idleMs` /
 * `minTokens` add the idle-compaction line only where that watcher applies.
 */
export function formatContextReport({ session, tokenMeter, model, roleLabel, preset, idleMs, minTokens }) {
  const lines = []
  const sessionId = session?.id ?? session?.header?.id ?? '未知'
  lines.push(`会话：${sessionId}`)
  if (roleLabel !== undefined) lines.push(`角色：${roleLabel}${preset === undefined ? '' : ` · 预设 ${preset}`}`)
  lines.push(`模型：${model ?? '未知'}`)
  if (!tokenMeter) {
    lines.push('上下文：当前部署未提供 token meter，无法读取上下文用量。')
    return lines.join('\n')
  }
  const metrics = contextMeasurement(session, tokenMeter)
  if (metrics.currentTokens === undefined) {
    lines.push(metrics.contextWindow === undefined
      ? '上下文：暂无用量记录（尚无模型请求）'
      : `上下文：暂无用量记录（上下文窗口 ${formatTokens(metrics.contextWindow)} tokens）`)
  } else {
    let line = `上下文：${formatTokens(metrics.currentTokens)}`
    if (metrics.contextWindow === undefined) {
      line += ' tokens（上下文窗口未知）'
    } else {
      const percent = (metrics.currentTokens / metrics.contextWindow) * 100
      const remaining = Math.max(0, metrics.contextWindow - metrics.currentTokens)
      line += ` / ${formatTokens(metrics.contextWindow)} tokens（${percent.toFixed(1)}%，剩余 ${formatTokens(remaining)}）`
    }
    if (metrics.estimated) line += '（估算）'
    lines.push(line)
  }
  if (metrics.surfaceTokens !== undefined && metrics.messageCount !== undefined) {
    lines.push(`消息节点：${metrics.messageCount} 条 · ${formatTokens(metrics.surfaceTokens)} tokens`)
  }
  if (idleMs !== undefined || minTokens !== undefined) {
    const parts = []
    if (metrics.compactableTokens !== undefined) parts.push(`可压缩 ${formatTokens(metrics.compactableTokens)} tokens`)
    if (Number.isFinite(minTokens)) parts.push(`阈值 ${formatTokens(Math.max(0, minTokens))} tokens`)
    if (Number.isFinite(idleMs)) parts.push(`静默 ${Math.max(1, Math.round(idleMs / 60000))} 分钟后触发`)
    const below = Number.isFinite(minTokens) && minTokens > 0 && metrics.compactableTokens !== undefined && metrics.compactableTokens < minTokens
    const empty = metrics.compactableTokens === 0
    lines.push(`空闲压缩：${parts.join('，')}${below || empty ? '（暂不触发）' : ''}`)
  }
  return lines.join('\n')
}
