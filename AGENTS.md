# AGENTS.md

Guidance for agents (and humans) working in this repository.

## What this repository is

Two **independent** DeepSeek Harness (DSH) bundles built on the official IM subsystem:

- **`@dsh-channel/dsh-weixin`** (`packages/dsh-weixin` + adapter/connector packages): the `weixin` platform of the
  official Bots page. It owns only the Weixin channel.
- **`@dsh-channel/dsh-channel-claw`** (`packages/dsh-channel-claw`): **Claw tools**, a toolkit that works alongside
  bots. Today it contains role-based Agent presets (independent admin and normal-user sessions), readable sidebar
  titles for IM dispatcher conversations, idle context compaction of hosted IM sessions, per-bot model reasoning
  effort, extended chat commands with configurable permissions, and one-click clearing of bot dispatcher sessions; future bot tooling and settings belong here as
  additional sections/rows. It is independent of any channel and works for every connector platform (Feishu,
  Weixin, …).

Do not couple the two bundles. Claw tools may use the IM host, live agents and command runtime, but Weixin must not
depend on Claw tools and Claw tools must not import Weixin code.

Reference plugins from OpenClaw (`ref-openclaw-lark`, `ref-openclaw-weixin`) are **protocol study only**, ignored by
git and never shipped; the delivered code must not import or depend on OpenClaw (`scripts/audit-no-openclaw.mjs`).

## Layout

```
packages/im-adapter-weixin/     iLink protocol adapter (long poll, send, CDN, decode, text mode, state)
packages/im-connector-weixin/   weixin platform: provision/readiness/answer renderer + platform registration
packages/dsh-weixin/            installable bundle (row im-connector-weixin, locale/icon/detail)
packages/dsh-channel-claw/      installable bundle: Host plugin (index.js), role router (roles.js), identity (identity.js),
                                session titles (titles.js), commands, sessions, config page (client.js), patch
                                (rows + two presets), docs
tests/                          offline test suite (fake iLink, real Cordis mount, renderer, claw watcher)
docs/                           PLAN.md, WEIXIN.md
.dsh/skills/                    vendored official DSH skills (dsh-doc, dsh-upgrade-plugin); see below
scripts/                        check-secrets, audit-no-openclaw, sync-dsh-skills, install-hooks
.githooks/pre-commit            secret scan before every commit
.github/workflows/ci.yml        secret scan + OpenClaw audit + tests
```

## Commands

```sh
pnpm install
pnpm test                          # offline test suite (node --test)
pnpm check                         # secret scan + OpenClaw audit + tests
pnpm hooks:install                 # enable .githooks/pre-commit in this clone
pnpm sync:dsh-skills --from "$DSH_INSTALL_DIR"   # refresh vendored official DSH skills
```

The workspace is plain ESM JavaScript with **no build step**. Tests must run offline against the fake iLink server
and must not touch a live profile, credentials or the network.

## Working on the bugs and the code

- **Comment the reasoning, not just the effect.** Every module starts with a header that says what it does, why it
  exists and which tradeoff it encodes. Non-obvious lines carry a "why" comment: the invariant, the protocol quirk,
  the failure mode avoided. If you change behaviour, update the comment that explains the old behaviour; a stale
  rationale is worse than none. Do not paste the code back as comments.
- **Keep the reference boundary.** Protocol facts may be noted in comments; OpenClaw imports/dependencies fail CI.
- Prefer the narrowest change; add tests for every behaviour change (a failing test first when practical).
- No new runtime dependency without a reason recorded in the commit message; bundles declare dependencies explicitly
  (`link:` for workspace packages).

## DSH-specific conventions used here

- **Bundles** are packages with `dsh.bundle.patch` + `cordis.patch.yml` that insert rows by `id` and package name.
  Rows are disabled/removed in the profile, not in the bundle. Local installs are linked directories.
- **Local reload**: after editing Host plugin code and recomposing the row (`set_plugin` / Plugins toggle), a nested
  module may still be cached by ESM; restart the DSH web service when a live check matters. Never restart it from a
  turn without detached scheduling — a restart kills the running turn.
- **Claw tools configuration** uses volatile Schemastery fields (`z.natural()...volatile()`, and `z.dict(...).volatile()`
  for `botEffort`): the plugin reads them through `ref.get()` and listens to `loader/volatile-update` to re-arm timers
  and re-apply efforts, so saving on the config page applies live without remounting. The page is registered under
  `plugins.row.config` with key `@dsh-channel/dsh-channel-claw#dsh-channel-claw`; it renders from the Host-provided
  `form` prop (`state` + `mutate`) rather than importing client UI primitives (cross-plugin value imports are
  forbidden). `settings.configure({auto:false})` disables the generated settings page. Values persist through the
  profile's `cordis.patch.yml`. The row patch declares no `config` of its own so an override written by the settings
  engine contains only fields with real overrides. The page uses the full Plugins detail column (max 960px) with an
  ARIA tablist (Agent presets / Reasoning effort / Bot sessions / Commands & permissions / Idle compaction): only the
  active panel renders, drafts live in the component so tab switches keep edits, and each panel is one card with
  left-aligned identity/description, a right-aligned control and a save/reset footer. The Agent presets tab lists two
  selects per bot (admin/user) from the optional `remote.agentPresets` roster with "Follow Bots page" (`''`) as the
  first option and preset-id text inputs only when the roster is unavailable (loading renders a loading row, never
  fallback inputs; an all-broken/empty roster counts as unavailable); default-valued entries are omitted on save so
  an all-default configuration leaves no override. A bot without a dispatcher shows a hint with disabled controls;
  partial session-clear failures (`changed`/`error`) are reported as failures, not counted as cleared. Styling is one
  component-owned `<style>` element with `.claw-*`
  classes plus Theme CSS variables (the bundle loader has no CSS pipeline); keep selectors namespaced and the layout
  responsive (rows collapse and tabs wrap under 760px). Stable `data-claw-tab`, `data-claw-panel`, `data-claw-bot`,
  `data-claw-session`, `data-claw-clear`, `data-claw-preset-role` and `data-claw-preset-bot` attributes exist so UI
  checks target an exact tab/bot/control/session/action instead of matching text.
- **Agent presets & role routing** (`dsh-channel-claw/roles.js`, `identity.js`): the bundle patch declares two ordinary
  `@deepseek-ai/dsh-agent-preset` rows (`preset-claw-admin` / `preset-claw-user`, ids `claw-admin` / `claw-user`).
  `claw-admin` mirrors the built-in `standard` capability set minus the Web-profile management tools (plugin
  manager/market, cordis call, present, document tool); `claw-user` mirrors `chat` (safe chat/web/compaction). Role =
  `createClawIdentity`'s `isAdmin` (bot owner + `commandAdmins`), shared with the command layer — remember the admin
  list is also the `claw-admin` (shell/files/subagents) list. `botAdminPreset` / `botUserPreset` are volatile maps
  keyed by source id: absent → the built-in default (NOT native), `''` → follow the bot's native Bots-page preset,
  other value → that preset. A configured preset that is missing/broken falls back to the role's built-in preset
  (warning); if the built-in is unusable too, an admin falls back to native while a normal user fails closed with an
  explanatory reply and must never be routed to a possibly admin-capable native preset. A delivery failure after a
  delivery was attempted must not fall back to native either (duplicate risk); only an admin pre-delivery failure may.
  Messages are routed by the prepended role listener into `im:dispatcher:<source>:admin|user` hosts owned by
  `claw-role` (not the native resettable `dispatcher` owner), with composition = bot dispatch
  provider/model/cwd/restrict + the role preset. When the role follows native (explicit `''` or desired equals native
  preset), pass with `next()`. The command listener must be registered *after* the role listener so it runs first
  (Cordis unshifts prepends); the native `im-session-commands` plugin also prepends and loader entries mount
  concurrently, so `index.js` watches `internal/status` and re-prepends both Claw listeners whenever a
  `session-commands` fiber becomes active — keep that hook, otherwise a native remount puts native commands ahead of
  the Claw permission gate and role scoping. The role router claims every addressed message the command layer
  declined, including unknown slash commands (delivered to the role session as model input); skipping
  `message.command` would leak them into the native dispatcher/native preset. For role-routed senders `/new`,
  `/clear`, `/status` and passthrough commands require the session's home chat, `/stop` works from any bound chat;
  a native-following sender on a bot with role sessions in the chat is scoped to the native session key (native
  `/stop` targets every chat-bound record and native home lookup could pick a role record), mirroring the native
  row's `allow`/`admins` gate. Role command outcomes are remembered in a bounded in-process receipt map (redelivery
  replay; `/new`/`/clear` also use a durable native reset operation id). Output selection: explicit non-`none` dispatch
  output → native record output as-is (including `none`, preserving e.g. Lark; keeps Weixin `weixin-answer`) → Claw
  fallback renderer `claw-role-answer` only when no native record exists (fresh Weixin bot). Role sessions get
  dispatcher guidance from Claw's own `systemPrompt` section (order 82; native `im:dispatcher` is 81). `botEffort`
  maps role keys back to the source id via `roleSessionInfo`, so effort applies to both role agents; idle compaction
  covers every hosted session. Switching a role back from follow-native after native activity resets the old role
  session once with `claw-roles:resume` (in-process marker only). Keep preset declarations, role defaults and docs in
  sync; never let a user-role routing failure escalate to the native preset.
- **Session titles** (`dsh-channel-claw/titles.js`): DSH auto-titles only `user/message` events with
  `source.kind === 'user'`; IM relay deliveries use `{kind:'im', form:'relay'}` and would stay `未命名`. Claw tools
  writes connector dispatcher titles as `fallback`-sourced `session/title` events via `session.append` (not the user
  rename path), so it can refresh the latest sender uid while a manual `user` rename or automatic `provider` title is
  never overwritten. Format: native `<bot> · <uid>`; role sessions `管理员 · <uid> · <bot>` / `普通用户 · <uid> · <bot>`
  (role+uid lead so they survive the ~190px sidebar truncation; hover shows the full title; `<platform> · ` is
  prefixed to the bot base only when the label does not name its platform; 80-byte budget truncates the bot base
  first, never role/uid; no uid yet → `管理员 · <bot>`). Sender uid comes from the live `im/message` event
  (`sender.id`, recorded per chat by `observeMessage` wrapped around the frontmost command listener; `observeSessionMessage`
  on `session/event` `user/message` refreshes the title, so a shared role session shows its latest speaker) and from
  the first/last `<im-message from="…">` envelope as fallback for cold/orphan logs (`from` is used only when it looks
  like a uid; CJK/display-name values are ignored). Live agents are titled on `agent/created` and at mount; cold
  sessions through the optional `sessionController` — `list` tells which already have a title so titled conversations
  are not reopened, and only untitled ones are resolved for the title append (no turn/model request). Backfill also
  titles orphaned untitled non-blank `im-*` session logs whose `im_sessions` record was reset: read the first
  `<im-chat key="…" source="…">` envelope, map `source` to the current connector bot, title as that bot's native
  conversation (role info only lived in the current record); skip blank logs, logs without an envelope and deleted
  bots. Failures are logged and never fail agent creation/routing; backfill only runs once `sessionTitle` +
  `sessionController` are available (lazy on next open otherwise).
- **Agent-scoped services / idle compaction**: preset compositions isolate `compaction` inside the agent context. A
  Host plugin cannot reach it; invoke the preset's `/compact` command through
  `ctx.commands.execute(agent, '/compact', [], signal)` (verified on a real hosted session). Keep this path if you add
  other idle maintenance. The idle watcher only arms on real conversation activity (`user/message` with a source
  other than `compact-checkpoint`/`runtime-context`, plus `turn/start`/`turn/end`); a compaction checkpoint is
  synthesized as a `user/message` and must never re-arm the timer, otherwise each idle compaction schedules another
  one 30 minutes later with no new messages and re-summarises only its previous checkpoint (`summary is not smaller
  than the shadowed content`). `minTokens` gates the **compactable history** from `tokenMeter.measure(session).nodes`
  (exclude a leading `system/message` head and the last retained surface node; fall back to `contextPressure` only
  when `measure` is unavailable), never raw prompt pressure, which includes the fixed system/tools overhead and can
  stay above the floor after compaction. Skip zero compactable history; busy attempts retry after another window,
  other failures are logged and wait for the next real activity or a manual `/compact`. DSH `/compact` reports every
  summary-stage failure as the generic "could not produce a useful summary"; inspect `compaction/end.error` for the
  real cause (summary not smaller, provider stream timeout, ...).
- **Answer fallback** (`answer.js`) is a renderer + `im/message` waterfall listener: the listener takes a Weixin
  dispatcher turn, the renderer only fires when the turn produced no self-sent message (tracked via `im/stored` and
  a grace timer). Keep both sides consistent. Claw tools' command listener is prepended, so commands are answered
  before the answer router and never reach the dispatcher as model input.
- **Chat commands & permissions** (`dsh-channel-claw/commands.js`): the official `im-session-commands` plugin owns
  `/stop`, `/clear`, `/new`, `/status`, `/help` and passthrough commands. Claw tools registers a **prepended**
  `im/message` listener *after* the native one so it runs before it: it answers `/whoami`, `/effort [level|default]`
  and an extended `/help`, gates privileged commands (`/stop`, `/clear`, `/new`, configured passthrough names read
  read-only from the native row, and `/effort <level>`) using volatile `commandAccess`/`commandAdmins`/`commandRules`,
  and forwards allowed native commands with `next()` so the native plugin keeps execution and durable receipts.
  Read-only commands (`/help`, `/status`, `/whoami`, bare `/effort`) are always allowed; the bot's recorded owner
  counts as an admin. `/effort <level>` validates against `ctx.llm.resolveModelInfo` and persists the `botEffort` map
  through `ctx.configEditor.edit` on this plugin's loader entry (the same profile patch the page writes; it does not
  nest inside an HMR transaction from a real request context). `commands.js` never handles unknown commands — it
  passes them to `next()`, after which the role router routes them to the sender's role session (native-following
  senders keep the native path) so unknown slash commands cannot bypass a restricted preset.
- **Bot session clearing** (`dsh-channel-claw/sessions.js`): the page lists/clears sessions through an authenticated
  same-origin `ctx.connection.fetch` route (`GET/POST /api/claw-tools/sessions`), not a generated Remote. Each bot's
  `sessions` array covers the native key plus `:admin`/`:user` role records; POST `{}` clears all, `{ sourceId }`
  clears every session of one bot and `{ sourceId, role }` (`native`/`admin`/`user`) clears one. An explicitly empty or
  whitespace `sourceId`/`role` is 400 (`invalid-source`/`invalid-role`), never clear-all; only a body without
  `sourceId` means every bot. Clear calls the native `ctx.im.sessions.reset(key, 'claw-tools:clear-sessions',
  { expectedGeneration })` — the `/new` path — only for dispatcher sessions of current `ctx.imConnector.list()` bots;
  unknown sources are 404 and arbitrary hosted sessions are out of reach. The record-derived source fallback runs
  only when the connector service is absent/unreadable; a mounted connector returning zero bots lists nothing (stale
  deleted-bot records must stay unreachable). The old session log stays in the session store; bot records,
  credentials and bindings are untouched. Keep the route inside the connection auth fence and never add a GET side
  effect: list is GET, clear is POST.
- **Bot reasoning effort** (`dsh-channel-claw`): the native Bots page and IM host never set an effort, so Claw tools
  hooks `agent/created` (serial, before the first request), the plugin mount, and `loader/volatile-update`; it reads
  the bot's dispatcher record from `ctx.im.sessions.of(sessionId)` (key `im:dispatcher:<source id>`), validates the
  level with `ctx.llm.resolveModelInfo(provider, model)` (callers own capability validation), and appends
  `agent.model.select({ provider, model, reasoningEffort })`. `botEffort` is a volatile dict keyed by source id and
  applies to native and `:admin`/`:user` role dispatcher sessions (`roleSessionInfo` maps the key back to the source);
  the client page lists bots through the optional `remote.imConnector` watch stream and levels through
  `remote.models` catalog. Never clear a selection the plugin did not record itself, never override a manually switched route, and
  keep every failure caught/logged: this hook runs during agent creation owned by the native host.

## Security rules (non-negotiable)

- The repository is **public**. Never commit tokens, app secrets, API keys, cookies, session logs, `$DSH_HOME`
  contents, credentials files, storages or `.env` files. Real values belong only in the DSH credential store/profile.
- `.gitignore` blocks those paths; `scripts/check-secrets.mjs` (pre-commit + CI) blocks by path and by high-signal
  content patterns. If a finding is a false positive, tighten the pattern with an explanation — never delete the
  rule or bypass the hook for convenience.
- Tests and docs use obviously fake tokens (`tok-1`, `TICKET-1`, `cli_fake…` patterns that stay below match lengths);
  never add realistic-looking sample secrets.
- If a credential was ever committed, treat it as leaked: rotate it first, then rewrite history; a revert is not
  enough.
- Do not run destructive git operations (`push --force`, history rewrite) on `main` without explicit user approval.

## Vendored official DSH skills

`.dsh/skills/dsh-doc/` and `.dsh/skills/dsh-upgrade-plugin/` are verbatim copies of the official skills from
`@deepseek-ai/dsh-agent-preset/skills` so a fresh clone has the DSH plugin/bundle development reference without the
running profile. Do not edit them by hand; refresh with `pnpm sync:dsh-skills --from "$DSH_INSTALL_DIR"` after
upgrading DSH. `SOURCE.md` records the source version. Use `dsh-doc` (and its `references/`) before changing bundle
manifests, client modules, slots, config forms or icons; use `dsh-upgrade-plugin` when DSH changes break loading.

## Commit and push rhythm

- Commit small, focused, self-contained changes; push to `main` frequently (after `pnpm check` passes and the
  pre-commit secret scan is green). Do not batch unrelated work into one commit.
- Commit messages: imperative summary line, then *why* and what was verified. Mention the tests/gates run.
- `main` is the only branch; do not force-push it.
