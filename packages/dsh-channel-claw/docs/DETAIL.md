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
| `/whoami` | Shows sender id, chat key/type, bot identity and whether you count as an admin — the values needed to configure permissions | everyone |
| `/effort` | Shows the bot dispatcher model, configured thinking level and the levels the model advertises | everyone |
| `/effort <level>` | Validates the level, sets this bot's thinking strength and persists it through the profile config editor; the live agent switches on the next step | privileged |
| `/effort default` | Clears this bot's thinking-strength override (follows the model default) | privileged |
| `/stop`, `/new`, `/clear`, `/compact` (and any passthrough name configured on the native row) | Forwarded unchanged to the native plugin | privileged |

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
rule for `/status` and `/help`. Unaddressed commands in groups and unknown `/names` fall through untouched. When
Claw tools is absent or disabled, the native commands behave exactly as before.

### 4. Bot sessions: one-click clear

The configuration page lists every current connector bot with its dispatcher session (`im:dispatcher:<source id>`)
and offers **Clear session** per bot plus **Clear all bot sessions** in one click. Clearing calls the native
`ctx.im.sessions.reset` — exactly what `/new` does in chat: it cancels a running turn, disposes the live agent and
advances the session generation, so the next message starts a fresh context. The previous session log stays in the
session store; bot configuration, credentials, access rules and chat bindings are untouched, and the bot stays online.

- The page talks to the Host through an authenticated same-origin route registered by the plugin
  (`GET/POST /api/claw-tools/sessions`, `ctx.connection.fetch`): GET lists bots and their sessions (session id,
  generation, live/cold status, bound chat count); POST `{}` clears all listed bots, POST `{ sourceId }` clears one.
- Only dispatcher sessions of **current connector bots** are listable/clearable; an unknown `sourceId` is refused (404)
  and arbitrary hosted sessions (tasks, one-shots, other plugins) are out of reach. Each reset passes
  `expectedGeneration`, so a concurrent reset is reported as `changed` rather than clobbering a newer generation;
  one bot's failure does not abort a global clear.
- The route sits inside the web connection's trust/authentication fence (owner peer only); without the `connection`
  service (non-web composition) the section reports that it cannot load the list.

## Page layout

The page fills the Plugins detail column (up to 960px) and is a real ARIA tablist with four tabs: **Reasoning effort**,
**Bot sessions**, **Commands & permissions**, **Idle compaction**. Only the selected panel renders; every draft,
status line and in-flight request lives in the page component, so switching tabs never loses unsaved edits. Each
panel is one card with a description header, rows that align the bot/label/description on the left and the control on
the right, and a footer with the Save/Reset actions and the result line. Below 760px rows collapse to one column and
the tab bar wraps. Tabs support Left/Right/Home/End and expose stable `data-claw-tab`/`data-claw-panel` attributes;
row and action attributes (`data-claw-bot`, `data-claw-session`, `data-claw-clear`) make UI checks target an exact bot
or clear action. Styling is one component-owned `<style>` element with `.claw-*` classes and Theme CSS variables
(light/dark themes), because the bundle loader has no CSS pipeline; no stylesheet or UI-primitive import is needed.

## Configuration

Open **Plugins → Claw tools → dsh-channel-claw → configure**, then use the tabs:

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
| Clear session (per bot) | Reset that bot's dispatcher session (equivalent to `/new`); disabled when the bot has no session. |
| Clear all bot sessions | Reset every listed bot's dispatcher session in one click; disabled when no bot has a session. |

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
- Clearing a session resets the **dispatcher** session only; the old session log file is kept in the session store
  (not deleted) and a new session id/generation is created on the next message. A bot with a session owned by a
  different plugin owner or with no dispatcher configured is not cleared. The clear route exists only in web
  compositions with the `connection` service; on a non-web composition the page shows that the list failed to load.
