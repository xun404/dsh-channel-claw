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
- Any durable activity (user message, turn, step) restarts the idle window.
- A running agent is never interrupted: a busy attempt is deferred by another window.
- Context pressure below the minimum is left alone (summarising a tiny history costs more than it saves).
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
| `/whoami` | Shows sender id, chat key/type, bot identity, **role (admin/normal user) and effective Agent preset**, and whether you count as an admin — the values needed to configure permissions and presets | everyone |
| `/effort` | Shows the bot dispatcher model, configured thinking level and the levels the model advertises | everyone |
| `/effort <level>` | Validates the level, sets this bot's thinking strength and persists it through the profile config editor; the live agent switches on the next step (both role agents included) | privileged |
| `/effort default` | Clears this bot's thinking-strength override (follows the model default) | privileged |
| `/stop`, `/new`, `/clear`, `/compact` (and any passthrough name configured on the native row) | Forwarded unchanged to the native plugin when the sender's role follows the Bots-page preset; **role-routed senders** get role-scoped execution (see Agent presets below) | privileged |

Privileged commands follow three live settings on the configuration page:

- **Privileged command access**: `Everyone` (native default, nothing changes until configured) or `Admins and the bot
  owner only`.
- **Admin sender IDs**: one per line — bare platform user id (`ou_xxx`, Weixin `o9cq…@im.wechat`), `platform:userId`
  (`weixin:o9cq…`), or `botId|userId`. `/whoami` in chat shows the sender id. The bot's recorded owner (the person who
  scanned the QR code on the Bots page) always counts as an admin, so switching to admin-only never locks the owner
  out of `/stop`/`/new`.
- **Per-command overrides** (optional): each of `/stop`, `/new`, `/clear`, `/compact`, `/effort <level>` can follow the
  global mode, be open to everyone, or require admins. For example: global admins + `/compact` open to everyone.

Read-only commands (`/help`, `/status`, `/whoami`, bare `/effort`) are always allowed, matching the native plugin's
rule for `/status` and `/help`. In role-routed chats `/status` is rendered by Claw tools for the sender's own role
session (session id, role+preset, model, state, queue, last activity). Unaddressed commands in groups and unknown
`/names` fall through untouched. When Claw tools is absent or disabled, the native commands behave exactly as before.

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
  bot, POST `{ sourceId, role }` (`native` / `admin` / `user`) clears one dispatcher session.
- Only dispatcher sessions of **current connector bots** are listable/clearable; an unknown `sourceId` is refused (404)
  and arbitrary hosted sessions (tasks, one-shots, other plugins) are out of reach. Each reset passes
  `expectedGeneration`, so a concurrent reset is reported as `changed` rather than clobbering a newer generation;
  one bot's failure does not abort a global clear.
- The route sits inside the web connection's trust/authentication fence (owner peer only); without the `connection`
  service (non-web composition) the section reports that it cannot load the list.

### 5. Agent presets: admin and normal-user role sessions

DSH Agent presets are ordinary `@deepseek-ai/dsh-agent-preset` declarations: the capability set (persona, tools,
skills, compaction, delegation) an Agent is composed from. The preset of a Session is fixed: `agentPresets.select()`
locks once the Session starts its first turn, and the native IM dispatcher keeps **one** hosted session per bot
(`im:dispatcher:<source id>`) whose composition stores the preset. A single session therefore cannot give an admin a
powerful preset and an ordinary user a restricted one without resetting the session and losing context.

Claw tools ships two presets and routes each addressed, non-command message into an independent role session:

| Preset | Capabilities | Who uses it |
|---|---|---|
| `claw-admin` (Claw 管理员) | Full operator capability set, mirroring the built-in `standard` preset: persona, AGENTS instructions, time context, bash/pwsh, filesystem read/write/edit/search, jobs, schedule, skills, goal, plan mode, compaction + tool-result pruner, subagents/workflow, ask-user, todo, web — minus the Web-profile management tools (plugin manager, cordis call, deliverables). | Bot owner + `commandAdmins` (the same admin identity as the command layer) |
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
  means the built-in preset (`claw-admin` / `claw-user`); an explicit empty string means **follow the bot's native
  Bots-page preset** for that role; any other value selects a roster preset. A role whose effective preset equals the
  bot's native preset passes its messages to the native dispatcher/answer route unchanged, so configurations that
  only override one role keep the native path for the other. A configured preset that is missing or broken from the
  live `agentPresets` registry is logged and falls back to the native dispatcher instead of breaking the bot.
- **Routing order.** Both Claw listeners are prepended; the command listener is registered second so it runs first,
  then the role router, then the native command plugin/answer listeners/dispatcher. Commands (`/help`, `/whoami`,
  `/effort`, `/status`, `/new`, `/clear`, `/stop`, passthrough names) are answered or gated before role routing;
  the role router claims only addressed non-command messages. Delivery is idempotent per message key through
  `im.sessions.deliveredTo`, `ensure`/`reset` writes are serialized per key, and a composition change resets that
  role's session with the native `dispatcher:composition` reason.
- **Role-scoped commands.** For a role-routed sender, `/new` and `/clear` reset only the sender's role session
  (idempotent operation id per message key), `/stop` cancels only the sender's role agent, `/status` reports the
  sender's role session, and passthrough commands such as `/compact` run against the sender's role agent through
  `ctx.commands.execute`; a missing command in the active preset or a missing role session is explained in the
  reply. `/whoami` shows role and effective preset; `/help` notes the role-session scope. For a role following the
  native preset, commands still fall through to the native plugin.
- **Output renderer.** A session's `output` chooses the renderer for a turn's final text. Role sessions prefer, in
  order: the bot dispatch `output` when it is not `none`; the native dispatcher record's `output` when that is not
  `none` (so an existing Weixin bot keeps `weixin-answer` and its automatic answer fallback); otherwise Claw's own
  `claw-role-answer` renderer. That renderer uses the same conservative rules as the Weixin fallback: publish only
  a completed turn with assistant text, and skip when the turn published anything itself (`im/stored` self message
  since just before the turn started, or the chat history's latest message). The practical effect is that role
  sessions never lose automatic final-answer delivery just because routing moved to a new session key; on platforms
  whose native implementation uses `output: 'none'` (for example Lark), role sessions now also auto-send final text
  when the model did not call `im_reply`, while native sessions keep their previous behaviour.
- **Prompt guidance.** The native `im:dispatcher` prompt section (order 81) only knows native dispatchers. Claw tools
  registers a second section (`im:dispatcher:claw-roles`, order 82) that returns the bot's dispatch prompt for role
  sessions and an empty string for every other agent, so the model still knows it is an IM bot and how to reply.
- **Other integrations.** `botEffort` maps both role session keys back to the bot's source id, so one per-bot effort
  applies to the admin and user agents too. Idle compaction covers every hosted session, role sessions included. The
  session-clear page lists/clears native/admin/user sessions. Changing a role preset or the preset map makes the next
  message reset that role's session on the new composition.
- **Group chats.** Role routing follows the sender's identity in any chat: admins enter the admin session and normal
  users the user session even when both address the bot in the same group. Because the sessions are independent,
  alternating senders never resets context and never leaks one role's conversation into the other.

## Page layout

The page fills the Plugins detail column (up to 960px) and is a real ARIA tablist with five tabs: **Agent presets**
(the default tab), **Reasoning effort**, **Bot sessions**, **Commands & permissions**, **Idle compaction**. Only the
selected panel renders; every draft, status line and in-flight request lives in the page component, so switching tabs
never loses unsaved edits. The Agent presets tab shows two dropdowns per bot (admin preset, normal-user preset) fed by
the optional `remote.agentPresets` roster — the same roster the Bots page uses — with **Follow Bots page** (`''`) as
the first option and preset-id text inputs when the roster cannot be read. Selecting the built-in default omits the
map entry on save, so an all-default configuration leaves no override in the profile patch. The Bot sessions tab
groups each bot and shows one line per native/admin/user session with its own clear action, plus per-bot and global
clear actions. Each
panel is one card with a description header, rows that align the bot/label/description on the left and the control on
the right, and a footer with the Save/Reset actions and the result line. Below 760px rows collapse to one column and
the tab bar wraps. Tabs support Left/Right/Home/End and expose stable `data-claw-tab`/`data-claw-panel` attributes;
row and action attributes (`data-claw-bot`, `data-claw-session`, `data-claw-clear`, `data-claw-preset-role`,
`data-claw-preset-bot`) make UI checks target an exact bot, role/control, session or clear action. Styling is one
component-owned `<style>` element with `.claw-*` classes and Theme CSS variables
(light/dark themes), because the bundle loader has no CSS pipeline; no stylesheet or UI-primitive import is needed.

## Configuration

Open **Plugins → Claw tools → dsh-channel-claw → configure**, then use the tabs:

**Agent presets**

| Control | Default | Meaning |
|---|---|---|
| Admin preset (per bot) | `claw-admin` | Agent preset for the bot owner and `commandAdmins`; choose **Follow Bots page** (`''`) to keep the native preset for admins. |
| Normal user preset (per bot) | `claw-user` | Agent preset for every other sender; choose **Follow Bots page** (`''`) to keep the native preset for normal users. |
| Follow Bots page (`''`) | — | Uses the bot's current Bots-page preset for that role and leaves that role on the native dispatcher/answer route. |

**Compaction policy**

| Field | Default | Meaning |
|---|---|---|
| Idle window (minutes) | 30 | Quiet time with no new activity before compaction runs. |
| Minimum context pressure (tokens) | 8000 | Sessions below this pressure are skipped. |

**Bot model (reasoning effort)**

| Control | Default | Meaning |
|---|---|---|
| Per-bot effort | Model default | Thinking level for that bot's answering agent; levels come from the model catalog. |

**Chat commands & permissions**

| Control | Default | Meaning |
|---|---|---|
| Privileged command access | Everyone (native default) | Who may run privileged commands: everyone, or admins and the bot owner. |
| Admin sender IDs | empty | One sender id per line (bare id, `platform:id` or `botId|id`). The bot owner is always an admin. |
| Per-command overrides | empty | Optional `Follow global` / `Everyone` / `Admins only` per privileged command. |

**Bot sessions**

| Control | Meaning |
|---|---|
| Refresh sessions | Re-read the bot/session list from the Host route. |
| Clear session (per session line) | Reset that dispatcher session — native, admin or normal user — equivalent to `/new`. |
| Clear all sessions of this bot | Reset every existing session of one bot (native + admin + user). |
| Clear all bot sessions | Reset every existing session of every listed bot in one click. |

Saving writes a profile override (`cordis.patch.yml`); the row itself declares no config, so only fields with real
overrides are serialized. Resetting clears the override and restores the defaults above.

## Limits

- Compaction needs the session's agent to be live and idle. A session whose agent was disposed is compacted on its next
  idle window after a message reopens it, not while cold.
- A session whose preset composes no `/compact` command is skipped and logged.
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
- Command replies from Claw tools are Chinese text (matching the native plugin's default locale). The native row's
  own `allow`/`admins` config still applies underneath: Claw tools only adds restrictions on top; allowed commands are
  executed by the native plugin and keep its durable receipts. `/effort <level>` needs the profile configuration
  editor (`ctx.configEditor`) to persist; a deployment without it is told to use the Plugins page. Native passthrough
  names are read from the native row when readable; otherwise only `/compact` is gated.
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
- Role routing is additive: the native commands/dispatcher remain unchanged for roles following the Bots-page preset
  and act as the fallback when a preset cannot be resolved. Disabling Claw tools leaves existing role sessions in
  storage (listed only by Claw tools' own page while it is enabled) and returns all messages to the native path.
- Role sessions get dispatcher guidance from Claw's own prompt section and, when the bot dispatch output is `none`
  and the native session has no output renderer, from Claw's final-answer fallback (`claw-role-answer`). On platforms
  with native `output: 'none'` (e.g. Lark) this means role sessions auto-send the final assistant text when the model
  did not call `im_reply`; native sessions keep their previous output behaviour. With Weixin's native dispatcher
  record present, role sessions reuse `weixin-answer` and keep the existing Weixin fallback semantics.
- Claw tools inspects and clears only dispatcher sessions of current connector bots; the role keys follow the
  `im:dispatcher:<source>:admin|user` convention. Arbitrary hosted sessions (tasks, one-shots, other plugins) are out
  of reach. Changing a role preset or map takes effect on the next message of that role (the role session resets with
  `dispatcher:composition` when its composition changes); switching to follow the Bots page routes that role back to
  the native dispatcher without deleting its role session.
