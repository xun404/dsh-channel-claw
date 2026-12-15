# Claw tools

Tools that work alongside bots in DeepSeek Harness. The plugin is independent of any single channel: it composes beside
the IM host and serves every connector platform (Feishu, Weixin, …) at once. Future bot-facing tools and settings join
the same package, row and configuration page.

## What it does today

### 1. Idle compaction

A bot conversation that goes quiet leaves a long history behind, and the provider's prompt cache expires during the
idle window; the next message would re-send the whole conversation at full price. Claw tools watches each **hosted IM
session** (the dispatcher session of every bot) and, once the idle window passes with no new activity, runs `/compact`
inside that agent's scope — the same idle-maintenance command the interactive `/compact` uses. The next turn starts
from the compacted history, which is short enough to be cached again after its first request.

- Only hosted IM sessions are touched; ordinary Web sessions are never compacted.
- Real conversation activity restarts the idle window: an IM/user `user/message`, `turn/start` or `turn/end`. The
  replacement `user/message` events `/compact` synthesizes (`source.kind: 'compact-checkpoint'`) and per-turn
  `runtime-context` snapshots are **not** activity — otherwise a successful idle compaction would schedule itself
  again 30 minutes later with no new conversation and re-summarise only its own checkpoint, which fails whenever the
  new summary is not smaller than the shadowed checkpoint (`summary is not smaller than the shadowed content`).
- A running agent is never interrupted: a busy attempt is deferred by another window. Other failures (a summary that
  cannot shrink, a provider stream timeout) are logged and wait for the next real activity or manual `/compact`.
- Compaction runs only when the **compactable history** reaches `minTokens` (default 8000): the current surface minus
  a leading system prompt and the one retained tail node — the range DSH manual/idle compaction actually shadows
  (`selectCompactableRange(..., 0)`). Raw prompt pressure (`contextPressure`) includes the large fixed system/tool
  overhead and can stay high after compaction, so it would trigger repeated re-summaries of a tiny checkpoint; the
  token meter's `measure()` surface nodes give the real compactable size (with `contextPressure` as fallback when
  `measure` is unavailable). A session with zero compactable history is skipped even below the threshold.
- Both settings are live: saving the configuration page re-arms every timer immediately, without restarting the plugin.

### 2. Bot model reasoning effort

The native Bots page lets a bot choose its answering agent's preset, provider, model and working directory, but not a
reasoning effort. Claw tools adds **per-bot thinking effort** without modifying the official IM/Bots plugins:

- The configuration page lists the bots from the Bots page (`imConnector` Remote) and, for each bot with a dispatcher,
  offers the effort levels its `provider/model` advertises in the Host model catalog (for example Low / High / Max).
  `Model default` (empty) means the native behaviour.
- Selected levels are stored in this row's volatile `botEffort` map keyed by the bot's IM source id
  (`im-connector:bot-<hex>`), so they survive native Bots-page edits and apply per bot.
- When a bot's dispatcher agent is created or resumed, the Host hook reads the dispatcher composition
  (`provider`, `model`) from the session record, validates the configured level against `ctx.llm.resolveModelInfo`,
  and appends a durable model selection (`agent.model.select({ provider, model, reasoningEffort })`). The next turn
  uses that effort; no native plugin code is touched.
- A configuration save applies to **already-open** dispatcher agents immediately (volatile update). Clearing an
  override reverts a level only when this plugin applied it in the current process; a manually chosen model route or
  effort is left alone. An unsupported level is skipped with a warning; the bot keeps working.

### 3. Chat commands and permissions

The native `im-session-commands` plugin already answers `/stop`, `/clear`, `/new`, `/status`, `/help` and passthrough
commands such as `/compact`, but its configuration (`allow`/`admins`) is operator-level in the profile patch and has
no per-command granularity. Claw tools adds an additive prepended `im/message` listener that runs before the native
one (and never replaces it):

| Command | Behaviour | Access |
|---|---|---|
| `/help` | Complete command list with permission marks (Claw tools re-renders it so `/whoami`/`/effort` appear) | everyone |
| `/whoami` | Shows sender id, chat key/type, bot identity, **role (admin/normal user), effective Agent preset and any pending switch/fallback/unavailable state**, and whether you count as an admin — the values needed to configure permissions and presets | everyone |
| `/effort` | Shows the bot dispatcher model, configured thinking level and the levels the model advertises | everyone |
| `/effort <level>` | Validates the level, sets this bot's thinking strength and persists it through the profile config editor; the live agent switches on the next step (both role agents included) | privileged |
| `/effort default` | Clears this bot's thinking-strength override (follows the model default) | privileged |
| `/stop`, `/new`, `/clear`, `/compact` (and any passthrough name configured on the native row) | Role-routed senders get role-scoped execution (home-chat rules and native-following scoping are described under Agent presets below); a native-following sender on a bot with no role sessions is forwarded unchanged to the native plugin | privileged |

Privileged commands follow three live settings on the configuration page:

- **Privileged command access**: `Everyone` (native default, nothing changes until configured) or `Admins and the bot
  owner only`.
- **Admin sender IDs**: one per line — bare platform user id (`ou_xxx`, Weixin `o9cq…@im.wechat`), `platform:userId`
  (`weixin:o9cq…`), or `botId|userId`. `/whoami` in chat shows the sender id. The bot's recorded owner (the person who
  scanned the QR code on the Bots page) always counts as an admin, so switching to admin-only never locks the owner
  out of `/stop`/`/new`. **The admin list is also the role-preset admin list**: anyone listed here gets the
  `claw-admin` preset (shell, filesystem, subagents, …) and shares the admin role session, so only add people who
  should have operator-level tool access.
- **Per-command overrides** (optional): each of `/stop`, `/new`, `/clear`, `/compact`, `/effort <level>` can follow the
  global mode, be open to everyone, or require admins. For example: global admins + `/compact` open to everyone.

Read-only commands (`/help`, `/status`, `/whoami`, bare `/effort`) are always allowed, matching the native plugin's
rule for `/status` and `/help`. In role-routed chats `/status` is rendered by Claw tools for the sender's own role
session (session id, current preset, model, state, queue, last activity); when the role has no session in this chat
the reply says so without touching another role's session. Unaddressed commands in groups are ignored. A `/name` that
neither Claw nor the native plugin handles (an unknown command or an unconfigured passthrough) falls through the
command layer and is treated as ordinary model input: for a role-routed sender the role router delivers it to the
sender's role session, while a native-following sender keeps the native dispatcher path. When Claw tools is absent or
disabled, the native commands behave exactly as before.

### 4. Bot sessions: one-click clear

The configuration page lists every current connector bot with its dispatcher sessions — the native one
(`im:dispatcher:<source id>`) and, when role presets have routed messages, the independent admin/user sessions
(`:admin` / `:user`) — and offers **Clear session** per session, **Clear all sessions of this bot**, and **Clear all
bot sessions** in one click. Clearing calls the native `ctx.im.sessions.reset` — exactly what `/new` does in chat: it
cancels a running turn, disposes the live agent and advances the session generation, so the next message starts a
fresh context. The previous session log stays in the session store; bot configuration, credentials, access rules and
chat bindings are untouched, and the bot stays online.

- The page talks to the Host through an authenticated same-origin route registered by the plugin
  (`GET/POST /api/claw-tools/sessions`, `ctx.connection.fetch`): GET lists bots with `sessions: [{ role, key,
  sessionId, generation, … }]`; POST `{}` clears every listed session, POST `{ sourceId }` clears every session of one
  bot, POST `{ sourceId, role }` (`native` / `admin` / `user`) clears one dispatcher session. An explicitly empty or
  whitespace `sourceId`/`role` is rejected (400), never treated as clear-all; only a body without `sourceId` means
  every bot. The page reports partial resets (`changed`/`error`) instead of counting them as cleared.
- Only dispatcher sessions of **current connector bots** are listable/clearable; an unknown `sourceId` is refused (404)
  and arbitrary hosted sessions (tasks, one-shots, other plugins) are out of reach. The record-derived source fallback
  runs only when the connector service is absent or unreadable; a mounted connector returning zero bots lists nothing,
  so a deleted last bot's stale records are not reachable. Each reset passes `expectedGeneration`, so a concurrent
  reset is reported as `changed` rather than clobbering a newer generation; one bot's failure does not abort a global
  clear.
- The route sits inside the web connection's trust/authentication fence (owner peer only); without the `connection`
  service (non-web composition) the section reports that it cannot load the list.

### 5. Agent presets: admin and normal-user role sessions

DSH Agent presets are ordinary `@deepseek-ai/dsh-agent-preset` declarations: the capability set (persona, tools,
skills, compaction, delegation) an Agent is composed from. The preset of a Session is fixed: `agentPresets.select()`
locks once the Session starts its first turn, and the native IM dispatcher keeps **one** hosted session per bot
(`im:dispatcher:<source id>`) whose composition stores the preset. A single session therefore cannot give an admin a
powerful preset and an ordinary user a restricted one without resetting the session and losing context.

Claw tools ships two presets and routes each addressed message the command layer declined into an independent role
session:

| Preset | Capabilities | Who uses it |
|---|---|---|
| `claw-admin` (Claw 管理员) | Full operator capability set, mirroring the built-in `standard` preset: persona, AGENTS instructions, time context, bash/pwsh, filesystem read/write/edit/search, jobs, schedule, skills, goal, plan mode, compaction + tool-result pruner, subagents/workflow, ask-user, todo, web — minus the Web-profile management tools (plugin manager/market, cordis call, deliverables/document tool). | Bot owner + `commandAdmins` (the same admin identity as the command layer) |
| `claw-user` (Claw 普通用户) | Safe conversational capability set, mirroring the built-in `chat` preset: persona, latest reminder, web fetch/search, compaction + `/compact`. No shell, filesystem writes, skills or subagents. | Every other sender |

- **Preset declarations** live in this bundle's `cordis.patch.yml` as two ordinary `@deepseek-ai/dsh-agent-preset`
  rows (`preset-claw-admin`, `preset-claw-user`), so they appear in the preset roster and can be inspected or edited
  from the Web preset editor like any other preset. IM tools (`im_reply`, `im_send`, …) are contributed by the IM
  host to every hosted session, not by these presets.
- **Independent sessions.** The admin session is `im:dispatcher:<source>:admin` and the normal-user session is
  `im:dispatcher:<source>:user`; each has its own preset, context, generation and chat bindings, and both are owned
  by `claw-role` (not the native resettable owner `dispatcher`). Admin and normal users in the same chat therefore
  never share context, and a normal user's `/new` cannot reset the admin session. Each role session copies the bot
  dispatcher's `provider`, `model`, `cwd` and optional `restrict`; presets only change the capability composition,
  so model route and `/effort` still follow the bot's settings. The native session (`im:dispatcher:<source>`) stays
  in storage and remains the path for a role that follows the Bots-page preset.
- **Per-bot selection.** `botAdminPreset` / `botUserPreset` are volatile maps keyed by IM source id. An absent entry
  means the built-in preset (`claw-admin` / `claw-user`) — **not** the native path; an explicit empty string means
  **follow the bot's native Bots-page preset** for that role; any other value selects a roster preset. A role whose
  effective preset equals the bot's native preset passes its messages to the native dispatcher/answer route
  unchanged. If a configured non-empty preset is missing or broken from the live `agentPresets` registry, Claw logs a
  warning and tries the built-in preset for that role (`claw-admin` / `claw-user`) instead of falling back to the
  native preset. If the built-in preset is unavailable too, an admin falls back to the native dispatcher, while a
  normal user fails closed: the message is refused with an explanatory reply and is never routed to the native
  (possibly admin-capable) preset. A failure after role delivery was attempted never falls back to native either,
  so the same message is not processed twice; only an admin's pre-delivery failure falls back.
- **Routing order.** Both Claw listeners are prepended; the command listener is registered second so it runs first,
  then the role router, then the native command plugin/answer listeners/dispatcher. Commands (`/help`, `/whoami`,
  `/effort`, `/status`, `/new`, `/clear`, `/stop`, passthrough names) are answered or gated before role routing; the
  role router claims every addressed message the command layer declined, including unknown slash commands, so a
  slash-prefixed message cannot bypass a restricted role preset into the native dispatcher. Delivery is idempotent
  per message key through `im.sessions.deliveredTo`, `ensure`/`reset` writes are serialized per key, and a composition
  change resets that role's session with the native `dispatcher:composition` reason. The native `im-session-commands`
  plugin also prepends its listener; because loader entries mount concurrently and a native row reload prepends it
  again, Claw watches `internal/status` and re-prepends its two listeners whenever a `session-commands` fiber becomes
  active, so the Claw command gate and role router stay in front without depending on load timing.
- **Role-scoped commands.** For a role-routed sender, `/new` and `/clear` reset only the sender's role session in its
  home chat (a non-home chat gets an explanatory refusal rather than wiping the shared context); `/stop` cancels only
  the sender's role agent and works from any chat bound to that role session; `/status` reports the role session from
  its home chat and shows the session's *current* preset plus any pending switch; passthrough commands such as
  `/compact` run against the sender's role agent from the home chat through `ctx.commands.execute` (and note the
  current preset when it still differs from the newly configured one). A missing command in the active preset or a
  missing/bound-elsewhere session is explained in the reply. `/whoami` shows role, effective preset, fallback state
  and active-session mismatch; `/help` notes the role-session scope. For a native-following sender on a bot that has
  role sessions in the chat, `/status` and privileged commands (and the native row's own `allow`/`admins` gate) are
  applied to the **native** session key only, so native `/stop` cannot cancel the other role's agent and native home
  lookup cannot pick a role record; a native-following sender on a bot with no role sessions keeps the native plugin
  path. Role command outcomes are remembered in a bounded in-process receipt map keyed by message key, so a
  redelivery replays the reply without re-running `/stop` or passthrough side effects; `/new`/`/clear` additionally
  carry a durable operation id in the native reset receipt.
- **Output renderer.** A session's `output` chooses the renderer for a turn's final text. Role sessions prefer, in
  order: the bot dispatch `output` when it is not `none`; the native dispatcher record's `output` as-is (so an
  existing Weixin bot keeps `weixin-answer` and its automatic answer fallback, while an existing Lark bot's `none`
  preserves its no-auto-answer behaviour); otherwise Claw's own `claw-role-answer` renderer for a bot with no native
  record yet (notably a fresh Weixin bot, whose first message routes straight to a role session). That renderer uses
  the same conservative rules as the Weixin fallback: publish only a completed turn with assistant text, and skip
  when the turn published anything itself (`im/stored` self message since just before the turn started, or the chat
  history's latest message). A fresh bot on a platform whose native implementation would have used `output: 'none'`
  (for example a brand-new Lark bot with no native session) therefore still gets Claw's fallback; once a native
  record exists, its `none` is preserved.
- **Prompt guidance.** The native `im:dispatcher` prompt section (order 81) only knows native dispatchers. Claw tools
  registers a second section (`im:dispatcher:claw-roles`, order 82) that returns the bot's dispatch prompt for role
  sessions and an empty string for every other agent, so the model still knows it is an IM bot and how to reply.
- **Other integrations.** `botEffort` maps both role session keys back to the bot's source id, so one per-bot effort
  applies to the admin and user agents too. Idle compaction covers every hosted session, role sessions included. The
  session-clear page lists/clears native/admin/user sessions. Changing a role preset or the preset map makes the next
  message reset that role's session on the new composition. If a sender followed the native path and the native
  session saw activity, switching that role back to a routed preset resets the old role session once (reason
  `claw-roles:resume`) so the pre-switch conversation is not silently mixed with the native one; this marker is kept
  in process memory, so after a restart the old role context can still be resumed — send `/new` (or clear the session
  on the page) to start fresh.
- **Group chats.** Role routing follows the sender's identity in any chat: admins enter the admin session and normal
  users the user session even when both address the bot in the same group. Because the sessions are independent,
  alternating senders never resets context and never leaks one role's conversation into the other. The two role
  sessions are per bot (not per user or per chat): all normal users of a bot share the user session, and all admins
  share the admin session, just as the native dispatcher has one session per bot. The first chat that creates a role
  session is its home binding; `/new`, `/clear`, `/status` and passthrough commands must be sent from that chat,
  while `/stop` works from any chat bound to the session.

### 6. Session titles for IM conversations

DSH's sidebar shows each Session's title projection, and the session-title service auto-titles only `user/message`
events whose source is `{ kind: 'user' }` (Web/Desktop prompts). IM host deliveries are recorded with
`{ kind: 'im', form: 'relay' }`, so Feishu/Weixin dispatcher sessions — and Claw role sessions — have `title: null`
and render as **未命名** in the sidebar. Claw tools fills those titles (`./titles.js`) from the bot record, the role
encoded in the session key and the latest sender uid:

| Session | Title |
|---|---|
| Native dispatcher of `羊副市长-feishu` (lark), sender `ou_fake_user` | `羊副市长-feishu · ou_fake_user` |
| Native dispatcher of `羊副市长-Wechat` (weixin), sender `o9cq_fake_user@im.wechat` | `羊副市长-Wechat · o9cq_fake_user@im.wechat` |
| Admin role session of `羊副市长-Wechat` | `管理员 · o9cq_fake_user@im.wechat · 羊副市长-Wechat` |
| Normal-user role session of `羊副市长-Wechat` | `普通用户 · o9cq_fake_user@im.wechat · 羊副市长-Wechat` |
| Bot label without platform, e.g. `客服机器人` (weixin), admin | `管理员 · o9cq_fake_user@im.wechat · 微信 · 客服机器人` |

- **Layout chosen for the narrow sidebar.** Role sessions lead with the role and uid (`管理员 · <uid> · <bot>`) and
  native sessions with the bot and uid (`<bot> · <uid>`). The sidebar row truncates at ~190px, so putting the uid last
  after a long bot+role prefix hides it entirely; leading with role/uid keeps the uid visible in the list. The full
  title — including the bot label at the end for role sessions — is shown in the row's hover card. Titles fit DSH's
  default 80-byte title budget by truncating the bot-label part first; the role and uid are never cut by Claw
  (a pathologically long uid is fitted and the bot label dropped). Without a known uid, role sessions read
  `管理员 · <bot>` / `普通用户 · <bot>`.
- **Ownership: fallback source, manual titles protected.** Claw appends a log-only `session/title` event with
  `source: { kind: 'fallback' }` through `session.append` (never the user-rename path), so it can refresh the title
  when the sender uid changes in a shared admin/user session. A `user` title (manual rename through DSH) or a
  `provider` title (automatic title provider) is never overwritten. When a session has no title, the first write
  happens on `agent/created`/mount/backfill; later writes only replace Claw's own fallback title and only when a uid
  is known, so a uid is never stripped. Operators can rename manually at any time; that title then stays fixed.
- **Latest sender uid.** The frontmost Claw `im/message` listener records `sender.id` per chat (`observeMessage`) before
  any routing; `session/event` `user/message` watches then call `observeSessionMessage`, which parses the `<im-chat>`
  key and refreshes the fallback title with the live sender uid. A shared role session therefore shows the uid of its
  latest speaker. On `agent/created` and mount the uid is resolved from the captured sender map (keyed by the envelope
  chat key) or the log's `<im-message from="…">` attribute; cold sessions and orphaned logs read the first/last 64
  events for their envelope. `from` is treated as a uid only when it looks like one (no whitespace, identifier
  alphabet, length >= 5); CJK/display-name values are ignored rather than mistaken for a uid. A live sender id always
  wins over the log attribute.
- **Live agents and older logs.** Live dispatcher agents are titled on `agent/created` (native or role) and at mount.
  At mount, once `sessionTitle` and `sessionController` are available, a background backfill titles live agents, then
  reads the session list to find untitled dispatcher sessions; only those are resolved through
  `sessionController.resolveAgent` (no turn, no model request) to append the title, so already-titled conversations
  are never reopened. Untitled non-blank `im-*` logs that no longer map to current `im_sessions` records (older
  conversations whose record was reset or superseded) are also inspected: the first `<im-chat … source="im-connector:<botId>">`
  envelope identifies the bot, the latest `<im-message from>` supplies the uid, and the log is titled as that bot's
  native conversation. Blank logs, logs without an IM envelope and logs for deleted bots are left alone. Without
  `sessionController`/`sessionTitle` (non-web compositions) a cold session receives its title on its next open.
- **Limits.** Titles are derived when first written and refreshed only for the uid: renaming a bot on the Bots page or
  changing a role's preset does not rewrite an existing title (rename it manually if needed). Orphaned IM logs always
  map to the native conversation (role information lived only in the current `im_sessions` record; a role session
  that lost its record was already titled while live). Backfill opens only untitled non-blank `im-*` sessions; a large
  backlog of old IM logs can therefore resume those agents once (no model requests) on the first mount. Titles are
  capped at 80 bytes (DSH's default budget); a bot label is truncated first. Title updates on real sessions do not
  send messages, clear context or alter chat bindings; a title without a uid stays without one until a live sender or
  a uid-bearing envelope is available.

## Page layout

The page fills the Plugins detail column (up to 960px) and is a real ARIA tablist with five tabs: **Agent presets**
(the default tab), **Reasoning effort**, **Bot sessions**, **Commands & permissions**, **Idle compaction**. Only the
selected panel renders; every draft, status line and in-flight request lives in the page component, so switching tabs
never loses unsaved edits. The Agent presets tab shows two dropdowns per bot (admin preset, normal-user preset) fed by
the optional `remote.agentPresets` roster — the same roster the Bots page uses — with **Follow Bots page** (`''`) as
the first option and preset-id text inputs only when the roster is unavailable (loading shows a loading row, never the
fallback inputs). Selecting the built-in default omits the map entry on save, so an all-default configuration leaves
no override in the profile patch; a bot without a Bots-page dispatcher gets an explanatory hint and disabled controls.
The Bot sessions tab groups each bot and shows one line per native/admin/user session with its own clear action, plus
per-bot and global clear actions; a partial reset (`changed`/`error`) is reported as a failure line instead of being
counted as cleared. Each
panel is one card with a description header, rows that align the bot/label/description on the left and the control on
the right, and a footer with the Save/Reset actions and the result line. Below 760px rows collapse to one column and
the tab bar wraps. Tabs support Left/Right/Home/End and expose stable `data-claw-tab`/`data-claw-panel` attributes;
row and action attributes (`data-claw-bot`, `data-claw-session`, `data-claw-clear`, `data-claw-preset-role`,
`data-claw-preset-bot`) make UI checks target an exact bot, role/control, session or clear action. Repeated per-bot
controls include the bot label in their accessible name, and only the active tab exposes `aria-controls` (only the
active panel is rendered, so inactive IDREFs would be dangling); the sessions tab count is included in its accessible
label. Styling is one
component-owned `<style>` element with `.claw-*` classes and Theme CSS variables
(light/dark themes), because the bundle loader has no CSS pipeline; no stylesheet or UI-primitive import is needed.

## Configuration

Open **Plugins → Claw tools → dsh-channel-claw → configure**, then use the tabs:

**Agent presets**

| Control | Default | Meaning |
|---|---|---|
| Admin preset (per bot) | `claw-admin` | Agent preset for the bot owner and `commandAdmins`; absent means the built-in `claw-admin`, choose **Follow Bots page** (`''`) to keep the native preset for admins. |
| Normal user preset (per bot) | `claw-user` | Agent preset for every other sender; absent means the built-in `claw-user`, choose **Follow Bots page** (`''`) to keep the native preset for normal users. |
| Follow Bots page (`''`) | — | Uses the bot's current Bots-page preset for that role and leaves that role on the native dispatcher/answer route. |
| Missing/broken preset | — | Falls back to the role's built-in preset; if that is unavailable too, an admin falls back to native while a normal user is refused (never routed to a possibly admin-capable native preset). |

**Compaction policy**

| Field | Default | Meaning |
|---|---|---|
| Idle window (minutes) | 30 | Quiet time with no new activity before compaction runs. |
| Minimum compactable history (tokens) | 8000 | Sessions whose compactable history (surface minus system prompt and retained last node) is below this value are skipped. |

**Bot model (reasoning effort)**

| Control | Default | Meaning |
|---|---|---|
| Per-bot effort | Model default | Thinking level for that bot's answering agent; levels come from the model catalog. |

**Chat commands & permissions**

| Control | Default | Meaning |
|---|---|---|
| Privileged command access | Everyone (native default) | Who may run privileged commands: everyone, or admins and the bot owner. |
| Admin sender IDs | empty | One sender id per line (bare id, `platform:id` or `botId|id`). The bot owner is always an admin. **Also selects who gets the `claw-admin` preset** (shell/files/subagents), so only add trusted operators. |
| Per-command overrides | empty | Optional `Follow global` / `Everyone` / `Admins only` per privileged command. |

**Bot sessions**

| Control | Meaning |
|---|---|
| Refresh sessions | Re-read the bot/session list from the Host route. |
| Clear session (per session line) | Reset that dispatcher session — native, admin or normal user — equivalent to `/new`. |
| Clear all sessions of this bot | Reset every existing session of one bot (native + admin + user). |
| Clear all bot sessions | Reset every existing session of every listed bot in one click. |
| Result line | Reports partial failures (`changed`/`error`, with the first error) separately from nothing-to-clear. |

Saving writes a profile override (`cordis.patch.yml`); the row itself declares no config, so only fields with real
overrides are serialized. Resetting clears the override and restores the defaults above.

## Limits

- Compaction needs the session's agent to be live and idle. A session whose agent was disposed is compacted on its next
  idle window after a message reopens it, not while cold.
- A session whose preset composes no `/compact` command is skipped and logged.
- A failed idle compaction is not retried immediately: DSH `/compact` maps every summary-stage failure to the generic
  "could not produce a useful summary" result, while the real cause is recorded in `compaction/end.error` (for
  example a summary that is not smaller than the shadowed span, or a provider stream timeout such as
  `pi-ai stream idle timeout after 300000ms`). Claw logs the result and waits for the next real message, which re-arms
  the idle timer; a manual `/compact` is the operator's retry. The idle watcher also re-arms live sessions when the
  plugin mounts or its timer settings change, but the compactable-history floor still prevents re-summarising a
  session whose only content is its previous checkpoint.
- Effort applies to a bot's **dispatcher** session (`im:dispatcher:<source id>`); task or one-shot hosted sessions are
  not touched.
- The effort must be advertised by the model; the Host validates against the live model catalog and skips unsupported
  levels. The configuration page falls back to a free-text effort field when the catalog cannot be read.
- A level recorded in a session log stays with that session after a restart until the model is changed or the session
  is reset; clearing the configuration reverts live agents and only selections this plugin recorded in the running
  process.
- The plugin needs the official IM bundle (`@deepseek-ai/dsh-im-bundle`) composed for the host, agent, connector and
  command services; it starts no bot and reads no credential. The effort section additionally needs the Bots page
  client (`remote.imConnector`) and model catalog (`remote.models`); without them the page explains why it cannot list
  bots and still allows clearing overrides.
- Command replies from Claw tools are Chinese text (matching the native plugin's default locale). For native-following
  senders the native row's own `allow`/`admins` config is mirrored before a command is redirected to the native session
  (and still applies when Claw forwards with `next()`); role-routed senders are governed by the Claw permission layer.
  `/effort <level>` needs the profile configuration editor (`ctx.configEditor`) to persist; a deployment without it is
  told to use the Plugins page. Native passthrough names are read from the native row when readable; otherwise only
  `/compact` is gated.
- Clearing a session resets the selected **dispatcher** session only (native, admin or normal user); the old session
  log file is kept in the session store (not deleted) and a new session id/generation is created on the next message.
  A bot with no dispatcher configured has nothing to clear. The clear route exists only in web compositions with the
  `connection` service; on a non-web composition the page shows that the list failed to load.
- Role presets only choose the **capability composition** of an agent; provider, model, cwd and `restrict` still come
  from the bot dispatcher's config, and `/effort` still applies to the bot. A different model per role is not part of
  this feature.
- The installed defaults are `claw-admin` and `claw-user`, so upgrading Claw tools activates role routing for every
  bot: the first message of each role creates a fresh role session (the previous native session stays in storage and
  is not reused unless a role is set to follow the Bots page). To keep a role on the native path, select **Follow
  Bots page** (`''`) for that role; to keep every bot native, set both maps to `''` (or disable Claw tools, which also
  returns messages to the native dispatcher/presets).
- Role routing is additive for roles explicitly following the Bots-page preset; the native path remains their
  behavior. A missing/broken configured preset falls back to the built-in role preset, and a normal user fails closed
  if that is unavailable too (never routed to the native preset). Disabling Claw tools leaves existing role sessions
  in storage (listed only by Claw tools' own page while it is enabled) and returns all messages to the native path.
- Role sessions get dispatcher guidance from Claw's own prompt section. Output selection: explicit non-`none` bot
  dispatch output; else the native dispatcher record's output as-is (including `none`, preserving e.g. Lark's
  no-auto-answer behaviour, and reusing `weixin-answer` when present); else Claw's fallback (`claw-role-answer`) for a
  bot with no native record yet (e.g. a fresh Weixin bot, whose first message routes straight to a role session). A
  brand-new bot on a platform whose native output would be `none` (e.g. a fresh Lark bot with no native record) still
  gets the Claw fallback until a native record exists; native sessions keep their previous output behaviour.
- Role command receipts are process-local: a redelivery within the same process replays `/stop`, `/compact` and other
  role command replies without re-executing side effects, and `/new`/`/clear` use a durable native reset operation id.
  After a process crash/restart, a redelivered `/stop` or passthrough command could execute again (the same narrow
  window native receipts close durably); `/new`/`/clear` stay idempotent through the native reset receipt.
- The role answer fallback's own-message tracker is chat-wide (the same rule as the Weixin fallback): if two role
  sessions run turns concurrently in one group chat and one role publishes through `im_reply` within two seconds of
  the other role's turn start, the other turn's fallback may be skipped. A model that calls `im_reply` itself is not
  affected. Role sessions that share a group chat therefore have this narrow fallback limitation, not a routing leak.
- The in-process follow-native marker that resets a stale role session after switching back is not durable: after a
  process restart, switching back to a routed preset may resume the pre-switch role context; send `/new` from the
  home chat or clear the role session on the page to start fresh.
- Claw tools inspects and clears only dispatcher sessions of current connector bots (the source fallback only runs
  when the connector service is absent/unreadable; a mounted connector with zero bots lists nothing); the role keys
  follow the `im:dispatcher:<source>:admin|user` convention. Arbitrary hosted sessions (tasks, one-shots, other
  plugins) are out of reach. Changing a role preset or map takes effect on the next message of that role (the role
  session resets with `dispatcher:composition` when its composition changes); switching to follow the Bots page
  routes that role back to the native dispatcher without deleting its role session.
- The admin sender list is also the `claw-admin` preset list: operators added only for `/new`/`/effort` permissions
  also receive shell/files/subagents tools in the shared admin session. Use a separate operator list if the two sets
  should differ (not implemented). Preset display names (`Claw 管理员` / `Claw 普通用户`) are Chinese in both locales.
- Session titles are a best-effort convenience: Claw writes them with the `fallback` source so it can refresh the
  uid when a shared role session gets a new speaker; a manual `user` rename or a `provider` title is never replaced,
  and operator renames therefore stop uid refreshes for that session. Cold-session backfill needs `sessionController`
  and only runs when it can read the session list; without those services a session gets its title when next opened.
  Uids come from the live `im/message` sender id; old logs only have the `<im-message from>` attribute and look like
  uids only for adapters that put the id there (CJK/name-like values are skipped), so an old log may retain a title
  without a uid. Titles fit DSH's default 80-byte budget by truncating the bot label first; a much longer configured
  `maxTitleBytes` is handled by the session-title service.
