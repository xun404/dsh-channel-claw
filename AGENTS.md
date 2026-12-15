# AGENTS.md

Guidance for agents (and humans) working in this repository.

## What this repository is

Two **independent** DeepSeek Harness (DSH) bundles built on the official IM subsystem:

- **`@dsh-channel/dsh-weixin`** (`packages/dsh-weixin` + adapter/connector packages): the `weixin` platform of the
  official Bots page. It owns only the Weixin channel.
- **`@dsh-channel/dsh-channel-claw`** (`packages/dsh-channel-claw`): **Claw tools**, a toolkit that works alongside
  bots — role-based Agent presets (admin / normal user), readable sidebar session titles, idle context compaction,
  per-bot model reasoning effort, extended chat commands with configurable permissions, and one-click session
  clearing. It is independent of any channel and works for every connector platform (Feishu, Weixin, …).

Do not couple the two bundles. Claw tools may use the IM host, live agents and command runtime, but Weixin must not
depend on Claw tools and Claw tools must not import Weixin code. Reference plugins from OpenClaw
(`ref-openclaw-lark`, `ref-openclaw-weixin`) are protocol study only, ignored by git and never shipped; delivered code
must not import or depend on OpenClaw (`scripts/audit-no-openclaw.mjs`).

## Layout

```
packages/im-adapter-weixin/     iLink protocol adapter (long poll, send, CDN, decode, text mode, state)
packages/im-connector-weixin/   weixin platform: provision/readiness/answer renderer + platform registration
packages/dsh-weixin/            installable bundle (row im-connector-weixin, locale/icon, docs/DETAIL.md)
packages/dsh-channel-claw/      installable bundle: Host plugin (index.js), role router (roles.js), identity
                                (identity.js), titles (titles.js), context measurement / `/context` (context.js),
                                commands, sessions, config page (client.js), patch (rows + two presets), locale/icon,
                                docs/DETAIL.md
tests/                          offline suite (fake iLink, real Cordis mount, renderer, claw host/router/titles)
docs/WEIXIN.md                  Weixin channel guide (setup, behaviour, limits)
scripts/                        check-secrets, audit-no-openclaw, sync-dsh-skills, install-hooks
.dsh/skills/                    vendored official DSH skills (dsh-doc, dsh-upgrade-plugin)
.githooks/pre-commit            secret scan before every commit
.github/workflows/ci.yml        secret scan + OpenClaw audit + tests
```

`packages/*/docs/DETAIL.md` is the user-facing Plugins detail page declared by `locale/*.json`'s `meta.detail`; keep
it operator-facing and concise.

## Commands

```sh
pnpm install
pnpm test                          # offline test suite (node --test)
pnpm check                         # secret scan + OpenClaw audit + tests
pnpm hooks:install                 # enable .githooks/pre-commit in this clone
pnpm sync:dsh-skills --from "$DSH_INSTALL_DIR"   # refresh vendored official DSH skills
```

The workspace is plain ESM JavaScript with **no build step**. Tests run offline against the fake iLink server and must
not touch a live profile, credentials or the network.

## Working on the code

- **Comment the reasoning, not just the effect.** Every module starts with a header saying what it does, why it exists
  and which tradeoff it encodes. Non-obvious lines carry a "why" comment: the invariant, the protocol quirk, the
  failure mode avoided. If behaviour changes, update the comment that explained the old behaviour. Do not paste code
  back as comments.
- Prefer the narrowest change; add a test for every behaviour change (a failing test first when practical).
- No new runtime dependency without a reason recorded in the commit message; bundles declare dependencies explicitly
  (`link:` for workspace packages).
- Keep the reference boundary: protocol facts may be noted in comments, OpenClaw imports/dependencies fail CI.

## DSH-specific conventions

- **Bundles**: packages with `dsh.bundle.patch` + `cordis.patch.yml` that insert rows by `id` and package name. Rows
  are disabled/removed in the profile, not in the bundle. Local installs are linked directories.
- **Local reload**: after editing Host plugin code and recomposing the row (`set_plugin` / Plugins toggle), a nested
  module may still be cached by ESM; restart the DSH web service when a live check matters. Never restart it from a
  turn without detached scheduling — a restart kills the running turn.
- **Claw configuration**: volatile Schemastery fields (`z.natural()...volatile()`, `z.dict(...).volatile()`); the
  plugin reads them via `ref.get()` and listens to `loader/volatile-update` to re-arm timers and re-apply efforts, so
  saving on the config page applies live without remounting. The page registers under `plugins.row.config` with key
  `@dsh-channel/dsh-channel-claw#dsh-channel-claw`, renders from the Host-provided `form` prop (`state` + `mutate`)
  rather than importing client UI primitives (cross-plugin value imports are forbidden), and sets
  `settings.configure({auto:false})`. Values persist through the profile's `cordis.patch.yml`; the row patch declares
  no `config` so only real overrides are serialized. The page uses the full Plugins detail column (max 960px), an ARIA
  tablist (Agent presets / Reasoning effort / Bot sessions / Commands & permissions / Idle compaction), one card per
  panel, a component-owned `<style>` with `.claw-*` classes + Theme CSS variables (no CSS pipeline), and responsive
  rows under 760px. Stable `data-claw-tab`, `data-claw-panel`, `data-claw-bot`, `data-claw-session`,
  `data-claw-clear`, `data-claw-preset-role` and `data-claw-preset-bot` attributes exist for UI checks.
- **Agent presets & role routing** (`roles.js`, `identity.js`): the bundle patch declares ordinary
  `@deepseek-ai/dsh-agent-preset` rows `claw-admin` (mirrors `standard` minus Web-profile management tools) and
  `claw-user` (mirrors `chat`). Role = `createClawIdentity`'s `isAdmin` (bot owner + `commandAdmins`), shared with the
  command layer — the admin list is also the `claw-admin` tool list. `botAdminPreset` / `botUserPreset`: absent → role
  default, `''` → follow the bot's native Bots-page preset, else that preset. Missing/broken configured preset falls
  back to the role default (warning); if that is unusable too, an admin may fall back to native while a normal user
  fails closed and must never enter a possibly admin-capable native preset. A delivery failure after a delivery was
  attempted must not fall back to native (duplicate risk); only an admin pre-delivery failure may. Routed messages go
  to `im:dispatcher:<source>:admin|user` hosts owned by `claw-role` with the bot's provider/model/cwd/restrict plus the
  role preset; follow-native passes with `next()`. The command listener must be registered *after* the role listener
  so it runs first (Cordis unshifts prepends); native `im-session-commands` also prepends and rows mount
  concurrently, so `index.js` watches `internal/status` and re-prepends both Claw listeners whenever a
  `session-commands` fiber becomes active — keep that hook. The role router claims every addressed message the command
  layer declined, including unknown slash commands (never leak them into the native preset). For role-routed senders
  `/new`, `/clear`, `/status`, `/context`, passthrough commands and `/compact` require the role session's home chat; `/stop` works
  from any bound chat; a native-following sender on a bot with role records is scoped to the native session key and
  mirrors the native `allow`/`admins` gate. Role command outcomes use a bounded in-process receipt map (redelivery
  replay; `/new`/`/clear` also carry the durable native reset operation id). Output selection: explicit non-`none`
  dispatch output → native record output as-is (including `none` and `weixin-answer`) → Claw fallback
  `claw-role-answer` only when no native record exists. Role sessions get Claw's own `systemPrompt` section (order 82;
  native is 81). `botEffort` maps role keys back to the source id via `roleSessionInfo`; idle compaction covers every
  hosted session. Switching a role back from follow-native after native activity resets the old role session once via
  the in-process `claw-roles:resume` marker. Keep presets, defaults and docs in sync.
- **Session titles** (`titles.js`): DSH auto-titles only `source.kind === 'user'` messages; IM relay deliveries use
  `{kind:'im', form:'relay'}`, so dispatcher sessions stay `未命名`. Claw appends `session/title` events as `user`
  titles with empty `messageSeqs` (DSH's persisted format requires `fallback`/`provider` titles to cite human user
  messages, which IM sessions lack; a `fallback` title with empty seqs corrupts the log on reload). It recognises its
  own generated title shape (same bot/role, platform-shaped uid token) to refresh the latest sender uid, while manual
  `user` titles, automatic `provider` titles and older-format titles are never overwritten. Format: native `<bot> · <uid>`; role
  sessions `管理员 · <uid> · <bot>` / `普通用户 · <uid> · <bot>` (role+uid lead to survive the ~190px sidebar
  truncation; hover shows the full title; `<platform> · ` is prefixed to the bot base only when the label does not name
  its platform; 80-byte budget truncates the bot base first, never role/uid; no uid yet → `管理员 · <bot>`). Sender uid
  comes from live `im/message` (`sender.id`, recorded per chat by `observeMessage` wrapped around the frontmost command
  listener; `observeSessionMessage` on `session/event` user/message refreshes the title, so a shared role session shows
  its latest speaker); cold/orphan logs fall back to the first/last `<im-message from>` when it looks like a uid
  (CJK/display-name values are ignored). Live agents are titled on `agent/created` and at mount; cold sessions through
  the optional `sessionController` — `list` tells which already have a title, only untitled ones are resolved for the
  title append (no turn/model request). Backfill also titles orphaned untitled non-blank `im-*` logs whose
  `im_sessions` record was reset: read the first `<im-chat source>`, map it to a current bot, and title as that bot's
  native conversation; skip blank logs, logs without an envelope and deleted bots. Failures are logged and never fail
  agent creation/routing; without `sessionTitle`/`sessionController` a cold session is titled when next opened.
- **Context command & measurement** (`context.js`): pure helpers shared by the idle watcher and `/context`,
  independent of the IM host and role router. `compactableHistoryTokens` sums `tokenMeter.measure(session).nodes`
  excluding a leading `system/message` and the last retained node; `contextMeasurement` prefers `measure().totalTokens`, falls back to
  `contextPressure().pressureTokens`, and reports window/surface/node metrics with explicit `estimated`/unknown states.
  IM `/context` is a read-only Claw command in `commands.js` (role-aware target, `/status`-equivalent home scoping,
  never wakes a cold agent; reads the optional sessions store instead) and is listed in `/help` and
  `READ_ONLY_COMMANDS`; index.js also registers a global agent command named `context` for Web/Desktop sessions
  (no IM-only idle line). Keep both outputs on `formatContextReport`, and keep `context.js` free of `im`/`roles`
  coupling so tests can exercise it directly.
- **Idle compaction**: preset compositions isolate `compaction` in the agent context; invoke the preset's `/compact`
  command through `ctx.commands.execute(agent, '/compact', [], signal)` (verified live) — keep that path for other idle
  maintenance. Only real activity re-arms the timer (`user/message` with a source other than `compact-checkpoint` /
  `runtime-context`, plus `turn/start` / `turn/end`); a synthesized checkpoint must never re-arm it, otherwise each
  idle compaction schedules another one 30 minutes later with no new messages and re-summarises only its previous
  checkpoint (`summary is not smaller than the shadowed content`). `minTokens` gates **compactable history** from
  `tokenMeter.measure(session).nodes` (exclude a leading `system/message` and the last retained node; fall back to
  `contextPressure` only when `measure` is unavailable), never raw prompt pressure, which includes fixed system/tools
  overhead and can stay above the floor after compaction. Skip zero compactable history; busy attempts retry after
  another window; other failures are logged and wait for the next real activity or manual `/compact`. DSH `/compact`
  reports every summary-stage failure as the generic "could not produce a useful summary"; the real cause is in
  `compaction/end.error` (summary not smaller, provider stream timeout, …).
- **Answer fallback** (`answer.js`): renderer + `im/message` waterfall listener; the listener takes a Weixin
  dispatcher turn, the renderer only fires when no self-sent message was produced (tracked via `im/stored` and a grace
  timer). Keep both sides consistent. Claw's command listener is prepended, so commands are answered before the
  answer router and never reach the dispatcher as model input.
- **Chat commands & permissions** (`commands.js`): registers a **prepended** `im/message` listener after the native
  one so it runs first; answers `/whoami`, `/context`, `/effort [level|default]` and extended `/help`; gates privileged commands
  (`/stop`, `/clear`, `/new`, configured passthrough names read read-only from the native row, `/effort <level>`) via
  volatile `commandAccess`/`commandAdmins`/`commandRules`; forwards allowed native commands with `next()` so native
  execution and durable receipts stay. Read-only commands (`/help`, `/status`, `/whoami`, `/context`, bare `/effort`) are always
  allowed; the bot's recorded owner counts as an admin. `commands.js` never handles unknown commands — pass them to
  `next()`, after which the role router routes them to the sender's role session (or native path for native-following
  senders). `/effort <level>` validates with `ctx.llm.resolveModelInfo` and persists `botEffort` through
  `ctx.configEditor.edit` on this row's loader entry (same profile patch the page writes).
- **Bot session clearing** (`sessions.js`): authenticated same-origin `ctx.connection.fetch` route
  `GET/POST /api/claw-tools/sessions` (list GET, clear POST; never a GET side effect). Each bot's `sessions` covers the
  native key plus `:admin`/`:user`; POST `{}` clears all, `{sourceId}` one bot, `{sourceId, role}` one session. Empty
  or whitespace `sourceId`/`role` is 400 (never clear-all); only an absent `sourceId` means every bot. Only dispatcher
  sessions of current `ctx.imConnector.list()` bots are reachable; unknown sources 404; connector-absent fallback
  only when the connector service is unavailable (a mounted connector with zero bots lists nothing). Clear uses the
  native `ctx.im.sessions.reset(key, 'claw-tools:clear-sessions', {expectedGeneration})`; old logs and bot records stay.
- **Bot reasoning effort**: native Bots/IM never set an effort, so Claw hooks `agent/created` (serial, before the first
  request), the plugin mount and `loader/volatile-update`; reads the dispatcher record via `ctx.im.sessions.of`, maps
  role keys back via `roleSessionInfo`, validates with `ctx.llm.resolveModelInfo`, and appends
  `agent.model.select({provider, model, reasoningEffort})`. Never clear a selection Claw did not record itself, never
  override a manually switched route, and catch/log every failure (this runs during native agent creation).

## Security rules (non-negotiable)

- The repository is **public**. Never commit tokens, app secrets, API keys, cookies, session logs, `$DSH_HOME`
  contents, credentials files, storages or `.env` files. Real values belong only in the DSH credential store/profile.
- `.gitignore` blocks those paths; `scripts/check-secrets.mjs` (pre-commit + CI) blocks by path and high-signal content
  patterns. If a finding is a false positive, tighten the pattern with an explanation — never delete the rule or
  bypass the hook.
- Tests and docs use obviously fake tokens/uids (`tok-1`, `TICKET-1`, `o9cq_fake_user@im.wechat`); never add
  realistic-looking secrets or real sender ids.
- If a credential was ever committed, treat it as leaked: rotate it first, then rewrite history; a revert is not
  enough.
- Do not run destructive git operations (`push --force`, history rewrite) on `main` without explicit user approval.

## Vendored official DSH skills

`.dsh/skills/dsh-doc/` and `.dsh/skills/dsh-upgrade-plugin/` are verbatim copies of the official skills from
`@deepseek-ai/dsh-agent-preset/skills` so a fresh clone has the DSH plugin/bundle reference without the running
profile. Do not edit them by hand; refresh with `pnpm sync:dsh-skills --from "$DSH_INSTALL_DIR"` after upgrading DSH;
`SOURCE.md` records the source version. Use `dsh-doc` before changing bundle manifests, client modules, slots, config
forms or icons; use `dsh-upgrade-plugin` when DSH changes break loading.

## Commit and push rhythm

- Commit small, focused, self-contained changes; push to `main` frequently (after `pnpm check` passes and the
  pre-commit secret scan is green). Do not batch unrelated work into one commit.
- Commit messages: imperative summary line, then *why* and what was verified. Mention the tests/gates run.
- `main` is the only branch; do not force-push it.
