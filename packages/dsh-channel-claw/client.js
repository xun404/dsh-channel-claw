/**
 * Client half of dsh-channel-claw: the row's own configuration page on the Plugins page.
 *
 * ## Why this file exists, and why it looks like this
 *
 * Claw tools ships its own configuration page instead of relying on the Settings-generated form. The Plugins page
 * owns the row's page chrome (title, icon, breadcrumb), the accepted configuration values and the ordered write call,
 * and hands them to a `plugins.row.config` entry as the `form` prop:
 *
 *     form.state  — { status, value, base, user, revision, writable }: the Host's accepted values, the user override
 *                   layer (presence marks an override), and the revision that fences the next write.
 *     form.mutate — atomically apply path ops against that revision and resolve `true` only when the Host accepted.
 *
 * That contract is deliberate: the page never imports `@deepseek-ai/dsh-client-ui-settings` (cross-plugin value
 * imports are forbidden and would couple the bundle to one UI build), never talks to the settings RPC itself, and
 * therefore keeps working when the Host's form moves to another client package. It also means the page cannot drift
 * from the form validation the Host performs on write.
 *
 * ## Why both settings are edited live
 *
 * The Host plugin declares `idleMs` and `minTokens` as volatile. A volatile write commits the new values into the
 * running plugin and emits `loader/volatile-update`; the plugin re-arms its timers, so saving here takes effect on the
 * next idle window without remounting the plugin and without dropping the timers of other sessions. The copy under the
 * Save button says so; keep that promise true if the Host fields ever stop being volatile.
 *
 * ## Units and drafts
 *
 * The Host stores `idleMs` in milliseconds while a person thinks in minutes. The page converts at the boundary
 * (minutes × 60000 on save, ms / 60000 on load) and validates the integer range itself so a bad value is caught before
 * a round trip. Inputs hold strings because React's controlled number inputs otherwise swallow partial input
 * ("1" → backspace → ""). The draft resets whenever the accepted revision changes, including after a save, reset or
 * an external write: the form always shows what the Host actually accepted, never a stale edit.
 *
 * ## Styling and localisation
 *
 * Styles use the documented Theme CSS variables (`--dsw-alias-*`) so light/dark themes apply without a stylesheet
 * import; values are inline style objects because the module loader gives this bundle no CSS pipeline. Both
 * dictionaries are registered under the `channelClaw` locale namespace; `props.t` comes from the slot's `locale`
 * option and falls back to the built-in Chinese dictionary if a deployment runs without a locale service.
 */
window.__ModuleLoader__.load({
  id: '@dsh-channel/dsh-channel-claw',
  factory(require) {
    // Only `react` is imported: the client module loader resolves it from the page's shared module table, which is
    // also why `require` is used here instead of ESM imports.
    const React = require('react')
    const h = React.createElement

    /** Slot locale namespace; must match the `locale: NS` registration option. */
    const NS = 'channelClaw'
    /** Defaults mirror the Host plugin's Config defaults so the page renders sensibly before the form arrives. */
    const DEFAULT_IDLE_MS = 30 * 60 * 1000
    const DEFAULT_MIN_TOKENS = 8000
    /** Matches the Host schema's 7-day sanity bound; minutes rather than ms because the field is minutes. */
    const MAX_MINUTES = 7 * 24 * 60

    // Flat dictionaries with `{name}` placeholders: the locale service interpolates values, and the `format` fallback
    // below uses the same syntax so both paths behave identically.
    const zh = {
      summary: '静默 {minutes} 分钟后压缩 · 低于 {tokens} tokens 不压缩',
      summaryDefault: '静默 30 分钟后压缩 · 低于 8000 tokens 不压缩',
      intro: '当 IM 机器人会话在一段时间内没有新消息时，自动在会话内执行 /compact 压缩历史，让下一次消息从更短、可缓存的上下文开始。只作用于 IM 托管会话（飞书 / 微信等机器人），不触碰普通 Web 会话。',
      section: '压缩策略',
      idleLabel: '静默窗口（分钟）',
      idleHint: '一条消息之后，多久没有任何新活动触发压缩。正在运行的对话不会被中断，会顺延一个窗口。',
      tokensLabel: '最小上下文压力（tokens）',
      tokensHint: '上下文小于该值时不做压缩，避免为很短的对话白做摘要。',
      overridden: '已覆盖',
      save: '保存',
      reset: '恢复默认',
      saving: '正在保存…',
      saved: '已保存，立即生效（无需重启）',
      refused: '保存被拒绝，已恢复为 Host 上的当前值',
      failed: '保存失败：{message}',
      invalidMinutes: '请输入 1–{max} 之间的整数分钟',
      invalidTokens: '请输入不小于 0 的整数',
      loading: '正在读取配置…',
      unavailable: '当前 Host 未提供该插件的配置表单。',
      readonly: '当前配置为只读，无法从页面修改。',
      noForm: '该配置页缺少 Host 表单数据。',
      restartHint: '不会重启插件',
    }
    const en = {
      summary: 'Compacts after {minutes} min idle · skips below {tokens} tokens',
      summaryDefault: 'Compacts after 30 min idle · skips below 8000 tokens',
      intro: 'When an IM bot conversation sees no new message for a while, /compact runs inside the session so the next message starts from a shorter, cacheable context. Only hosted IM sessions (Feishu / Weixin bots) are touched; ordinary Web sessions are never compacted.',
      section: 'Compaction policy',
      idleLabel: 'Idle window (minutes)',
      idleHint: 'How long a conversation waits without any new activity before compaction. A running turn is never interrupted; the attempt is deferred by one window.',
      tokensLabel: 'Minimum context pressure (tokens)',
      tokensHint: 'Sessions below this pressure are left alone: summarising a tiny history costs more than it saves.',
      overridden: 'Overridden',
      save: 'Save',
      reset: 'Reset to default',
      saving: 'Saving…',
      saved: 'Saved; takes effect immediately without a restart',
      refused: 'Save was refused; restored the value currently on the Host',
      failed: 'Save failed: {message}',
      invalidMinutes: 'Enter a whole number of minutes between 1 and {max}',
      invalidTokens: 'Enter a whole number of tokens at least 0',
      loading: 'Reading configuration…',
      unavailable: 'This Host does not serve a configuration form for the plugin.',
      readonly: 'Configuration is read-only on this Host.',
      noForm: 'This configuration page received no Host form.',
      restartHint: 'no plugin restart',
    }

    /** Interpolate one dictionary entry; unknown keys stay visible so a missing translation is noticeable in review. */
    function format(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) => (key in values ? String(values[key]) : match))
    }

    /**
     * Map the accepted Host section into the two string drafts the inputs hold.
     *
     * Absent or non-numeric values fall back to the plugin defaults rather than "0": the Host may be mid-load or a
     * deployment may compose a schema without defaults, and an empty form is worse than the documented default.
     */
    function syncFrom(state) {
      const value = state && state.value && typeof state.value === 'object' ? state.value : {}
      const idleMs = Number.isFinite(value.idleMs) ? value.idleMs : DEFAULT_IDLE_MS
      const minTokens = Number.isFinite(value.minTokens) ? value.minTokens : DEFAULT_MIN_TOKENS
      return {
        minutes: String(Math.max(1, Math.round(idleMs / 60000))),
        minTokens: String(Math.max(0, Math.round(minTokens))),
      }
    }

    /**
     * Whether the user layer overrides `field`.
     *
     * Presence, not value equality: an override that equals the default is still an override, and the Host's
     * `form.state.user` is the only layer that can tell the difference (the effective `value` cannot).
     */
    function overridden(state, field) {
      const user = state && state.user && typeof state.user === 'object' ? state.user : {}
      return Object.prototype.hasOwnProperty.call(user, field)
    }

    // Theme tokens keep this readable in light and dark mode without importing the primitives package. `primary` and
    // `secondary` are functions because a button's style depends on whether it is disabled.
    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '640px', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: 1.6 },
      intro: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
      section: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '16px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '10px', background: 'var(--dsw-alias-bg-layer-1)' },
      heading: { margin: 0, fontSize: '13px', fontWeight: 600 },
      field: { display: 'flex', flexDirection: 'column', gap: '6px' },
      labelRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      label: { fontWeight: 500 },
      badge: { fontSize: '11px', padding: '1px 6px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)' },
      input: { height: '32px', width: '180px', boxSizing: 'border-box', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', outline: 'none' },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
      error: { margin: 0, color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px' },
      actions: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      primary: (disabled) => ({ height: '32px', padding: '0 14px', borderRadius: '8px', border: '1px solid transparent', background: disabled ? 'var(--dsw-alias-state-idle-primary)' : 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-base)', fontSize: '13px', fontWeight: 500, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.7 : 1 }),
      secondary: (disabled) => ({ height: '32px', padding: '0 14px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: '13px', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.6 : 1 }),
      ok: { color: 'var(--dsw-alias-state-success-primary)', fontSize: '12px' },
      note: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
    }

    /**
     * The configuration page component, rendered for both `view: 'page'` and `view: 'summary'`.
     *
     * Hooks are called before any early return so the hook order stays stable across status transitions; the summary
     * branch is an ordinary `if` after the hooks for that reason.
     */
    function ConfigPage(props) {
      const form = props.form
      const state = form && form.state
      // Prefer the slot-provided translator; fall back to the built-in Chinese dictionary when a deployment runs the
      // page without a locale service. `t` must always return a string for `format` to interpolate safely.
      const t = (key, values) => {
        const raw = props.t ? props.t(key, values) : format(zh[key] ?? key, values ?? {})
        return typeof raw === 'string' ? raw : format(zh[key] ?? key, values ?? {})
      }
      const revision = state ? state.revision : undefined
      const [draft, setDraft] = React.useState(() => syncFrom(state))
      const [status, setStatus] = React.useState('idle')
      const [message, setMessage] = React.useState('')

      // Re-sync the drafts whenever the Host accepts a new revision: under the page's serial write queue every
      // accepted write (this page's save/reset or another surface's edit) bumps the revision, so this is the single
      // source of truth. Depending on `revision` rather than the whole `state` object avoids clobbering typing on
      // unrelated snapshot updates.
      React.useEffect(() => {
        setDraft(syncFrom(state))
        setStatus('idle')
        setMessage('')
      }, [revision])

      // The row's one-liner in list views: derive it from the accepted values, not the draft, so a summary never
      // shows unsaved edits. A summary rendered while the form is still loading uses the documented defaults.
      if (props.view === 'summary') {
        if (!state || state.status !== 'ready') return t('summaryDefault')
        const value = state.value && typeof state.value === 'object' ? state.value : {}
        return t('summary', {
          minutes: Math.max(1, Math.round((Number.isFinite(value.idleMs) ? value.idleMs : DEFAULT_IDLE_MS) / 60000)),
          tokens: Number.isFinite(value.minTokens) ? value.minTokens : DEFAULT_MIN_TOKENS,
        })
      }
      // Degrade honestly: no Host form, still loading, or the Host does not serve this namespace. Each message says
      // which condition holds instead of rendering empty fields that would save defaults while looking editable.
      if (!state) {
        return h('p', { style: styles.intro }, t('noForm'))
      }
      if (state.status === 'loading') {
        return h('p', { style: styles.intro }, t('loading'))
      }
      if (state.status === 'unavailable') {
        return h('p', { style: styles.intro }, t('unavailable'))
      }

      // Client-side validation mirrors the Host schema's bounds. It exists for immediate feedback; the Host still
      // validates the write, and a refusal surfaces through the same `status` message path.
      const minutes = Number(draft.minutes)
      const tokens = Number(draft.minTokens)
      const minutesValid = Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES
      const tokensValid = Number.isInteger(tokens) && tokens >= 0
      const valid = minutesValid && tokensValid
      const writable = state.writable !== false
      const busy = status === 'saving'
      const disabled = !writable || busy
      const hasOverride = overridden(state, 'idleMs') || overridden(state, 'minTokens')

      // Save sends both fields in one mutation fused to the revision the page rendered. Both ops share a revision
      // fence, so a concurrent external write refuses the whole pair instead of half-applying it; `ok === false`
      // means the Host refused (usually a stale revision) and the snapshot now reflects the Host's truth.
      const save = async () => {
        if (!valid || disabled) return
        setStatus('saving')
        setMessage('')
        try {
          const ok = await form.mutate([
            { op: 'set', path: ['idleMs'], value: Math.round(minutes * 60000) },
            { op: 'set', path: ['minTokens'], value: Math.round(tokens) },
          ], state.revision)
          setStatus(ok ? 'saved' : 'refused')
          if (!ok) setMessage(t('refused'))
        } catch (error) {
          setStatus('failed')
          setMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      // Reset clears both user-layer overrides so the values fall back to the Host's `base` layer (the bundle
      // defaults or a profile-level declaration). Unsetting an absent field is harmless and keeps the operation
      // idempotent.
      const reset = async () => {
        if (disabled) return
        setStatus('saving')
        setMessage('')
        try {
          const ok = await form.mutate([
            { op: 'unset', path: ['idleMs'] },
            { op: 'unset', path: ['minTokens'] },
          ], state.revision)
          setStatus(ok ? 'saved' : 'refused')
          if (!ok) setMessage(t('refused'))
        } catch (error) {
          setStatus('failed')
          setMessage(t('failed', { message: error && error.message ? error.message : String(error) }))
        }
      }

      /**
       * Render one labelled numeric field.
       *
       * `fieldName` is the Host field (`idleMs` / `minTokens`) because that is what `state.user` and the mutation
       * paths use; `draftKey` is the local draft key (`minutes` / `minTokens`). Keeping the two apart is what lets
       * the input show minutes while the Host field is `idleMs`.
       */
      const renderField = ({ fieldName, draftKey, label, hint, min, max, invalid, invalidText }) => {
        const over = overridden(state, fieldName)
        return h('div', { style: styles.field, key: fieldName },
          h('div', { style: styles.labelRow },
            h('label', { style: styles.label, htmlFor: `cc-${fieldName}` }, label),
            over ? h('span', { style: styles.badge }, t('overridden')) : null,
          ),
          h('input', {
            id: `cc-${fieldName}`,
            style: styles.input,
            type: 'number',
            inputMode: 'numeric',
            min,
            max,
            step: 1,
            value: draft[draftKey],
            disabled,
            'aria-invalid': invalid ? 'true' : undefined,
            onChange: (event) => {
              const next = event.target.value
              setDraft((current) => ({ ...current, [draftKey]: next }))
              // Typing after a result clears the result line; otherwise a stale "Saved" would sit beside new edits.
              if (status === 'saved' || status === 'refused' || status === 'failed') { setStatus('idle'); setMessage('') }
            },
          }),
          invalid ? h('p', { style: styles.error }, invalidText) : null,
          h('p', { style: styles.hint }, hint),
        )
      }

      return h('div', { style: styles.root },
        h('p', { style: styles.intro }, t('intro')),
        h('section', { style: styles.section, 'aria-label': t('section') },
          h('h3', { style: styles.heading }, t('section')),
          renderField({
            fieldName: 'idleMs', draftKey: 'minutes', label: t('idleLabel'), hint: t('idleHint'),
            min: 1, max: MAX_MINUTES, invalid: !minutesValid, invalidText: t('invalidMinutes', { max: MAX_MINUTES }),
          }),
          renderField({
            fieldName: 'minTokens', draftKey: 'minTokens', label: t('tokensLabel'), hint: t('tokensHint'),
            min: 0, invalid: !tokensValid, invalidText: t('invalidTokens'),
          }),
          h('div', { style: styles.actions },
            h('button', { type: 'button', style: styles.primary(disabled || !valid), disabled: disabled || !valid, onClick: save }, busy ? t('saving') : t('save')),
            h('button', { type: 'button', style: styles.secondary(disabled || !hasOverride), disabled: disabled || !hasOverride, onClick: reset }, t('reset')),
            status === 'saved' ? h('span', { style: styles.ok, role: 'status' }, t('saved')) : null,
            status === 'failed' || status === 'refused' ? h('span', { style: styles.error, role: 'alert' }, message) : null,
          ),
        ),
        !writable ? h('p', { style: styles.note }, t('readonly')) : null,
        h('p', { style: styles.note }, t('restartHint')),
      )
    }

    return {
      // `slots` renders the page; `locale` serves the `channelClaw` namespace through `props.t`. The Host form comes
      // from the slot props, so the settings service is not a dependency of the page.
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }))
        ctx.effect(() => ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: '@dsh-channel/dsh-channel-claw#dsh-channel-claw',
          locale: NS,
        }, ConfigPage)))
      },
    }
  },
})
