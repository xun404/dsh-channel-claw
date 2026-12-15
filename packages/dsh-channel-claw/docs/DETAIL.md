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

## Configuration

Open **Plugins → Claw tools → dsh-channel-claw → configure**:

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
