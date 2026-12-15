# Claw tools

Claw tools adds operator tooling to DeepSeek Harness IM bots without changing the native Bots page or the native IM
commands plugin. It is independent of any channel and works with every connector platform (Feishu, Weixin, …).

## Features

### Idle compaction

A quiet bot conversation keeps paying for a long history whose provider cache has expired. Claw tools watches hosted
IM sessions and, after the idle window, runs `/compact` inside that agent's scope so the next message starts from a
shorter, cacheable context.

- Only hosted IM sessions are touched; Web sessions are never compacted.
- Only real activity restarts the idle window: an IM/user `user/message`, `turn/start` or `turn/end`. Replacement
  messages `/compact` writes (`compact-checkpoint`) and runtime-context snapshots are not activity, so a compaction
  never schedules another compaction of its own checkpoint.
- Compaction runs only when compactable history reaches the minimum. Compactable history is the current surface minus
  a leading system prompt and the one retained tail node; raw prompt pressure includes the fixed system/tools overhead
  and is a poor trigger.
- A busy agent is never interrupted (the attempt is deferred to another window). Other failures — a summary that is
  not smaller than the shadowed span, a provider stream timeout — are logged and wait for the next real message or a
  manual `/compact`; they are not retried immediately.
- Both settings (`idleMs`, `minTokens`) are volatile and re-arm timers immediately on save.

### Session titles

DSH auto-titles only Web-style `user` messages, so IM dispatcher sessions would otherwise show as **未命名**. Claw
tools derives titles from the bot record, the session role and the latest sender uid:

| Session | Title |
|---|---|
| Native session of `羊副市长-feishu` (lark), sender `ou_fake_user` | `羊副市长-feishu · ou_fake_user` |
| Native session of `羊副市长-Wechat` (weixin), sender `o9cq_fake_user@im.wechat` | `羊副市长-Wechat · o9cq_fake_user@im.wechat` |
| Admin role session of `羊副市长-Wechat` | `管理员 · o9cq_fake_user@im.wechat · 羊副市长-Wechat` |
| Normal-user role session of `羊副市长-Wechat` | `普通用户 · o9cq_fake_user@im.wechat · 羊副市长-Wechat` |

- Role sessions lead with the role and uid so the narrow sidebar keeps the uid visible; the full title, including the
  bot name, is shown in the row hover card. A bot label that does not name its platform gets a `飞书` / `微信` / `QQ`
  prefix. Titles fit DSH's 80-byte default by truncating the bot label first.
- Generated titles are appended as `user` titles with empty `messageSeqs` — DSH's persisted log format requires
  `fallback`/`provider` titles to cite human user messages, which IM sessions do not have. Claw recognises its own
  generated shape (matching bot/role/uid format for the same session) to refresh the latest speaker uid in a shared
  role session; manual titles, provider titles and titles in older Claw formats are never overwritten.
- The uid comes from the live message sender (`sender.id`), with the `<im-message from>` envelope as fallback for cold
  sessions and old logs. Older IM logs whose `im_sessions` record was reset are matched to their bot through the
  `<im-chat source>` envelope and titled as that bot's native conversation; blank logs and deleted bots are skipped.
- Titles are set on `agent/created`, at mount, and by a one-time backfill that only resolves untitled sessions (no
  model request). Without the optional title/session services, a cold session is titled when next opened.

### Role presets and routing

Claw tools ships two ordinary Agent presets: **`claw-admin`** (manager-level: shell, files, web, skills, subagents,
plan/schedule, compaction) and **`claw-user`** (safe chat: conversation, web, compaction). Messages are routed by the
sender's role into independent dispatcher sessions — `im:dispatcher:<source>:admin` and `…:user` — with their own
history, bindings and preset.

- Role is the bot owner plus the configured **admin senders** (`commandAdmins`); everyone else is a normal user.
- By default admins use `claw-admin` and normal users use `claw-user`. Per bot, each role can instead use another
  preset or **Follow Bots page** (`''`). A missing/broken configured preset falls back to the role's built-in preset;
  if that is unusable too, admins fall back to the bot's native routing while normal users fail closed with an
  explanatory reply (never into a possibly admin-capable native preset).
- `/whoami` shows role, active preset and fallback state. Role-scoped `/new`, `/clear`, `/status`, `/context`,
  `/compact` (home chat required) and `/stop` (any bound chat) act only on the sender's own role session.
- Role sessions get their own dispatcher system prompt and reuse the bot's existing output renderer when present;
  otherwise Claw's fallback renderer answers the turn.
- The admin list also selects who gets the `claw-admin` preset. Only add people you trust with shell/file tools.

### Reasoning effort

For each bot with a dispatcher, the page lists the reasoning levels its routed model advertises (for example Low /
High / Max). The selection is stored per bot in the volatile `botEffort` map and applied to the bot's native and role
dispatcher agents on creation, resume and live configuration changes. Unsupported levels are skipped with a warning;
a manually chosen model/effort is not cleared unless Claw applied it.

### Chat commands and permissions

The native IM commands plugin still owns `/stop`, `/clear`, `/new`, `/status`, `/help` and passthrough commands such
as `/compact`. Claw prepends an additive listener that:

- answers `/whoami`, `/context`, `/effort [level|default]` and an extended `/help`;
- gates privileged commands (`/stop`, `/clear`, `/new`, configured passthrough names such as `/compact`, and
  `/effort <level>`) via the configurable access rules. Read-only commands stay open to everyone; the bot owner is
  always an admin;
- routes role-scoped commands to the sender's role session and forwards allowed native commands unchanged.

Unknown slash commands are never swallowed by the command layer: they go to the sender's role session as model input
(native-following senders keep the native path). `/effort <level>` validates against the model catalog and writes the
`botEffort` override through the same profile patch as the configuration page.

`/context` is read-only and always available. In an IM chat it reports the sender's session (role session when routed,
otherwise the bot's native session; mirroring `/status` home-chat scoping): session id, role/preset, model, context
window usage and remaining tokens, message-node count/tokens, and — for hosted bots — the idle compaction's compactable
history and threshold. The same command is also registered as a global agent command, so Web/Desktop sessions can run
`/context` for their own window usage (without the IM-only idle line). It depends on the optional `tokenMeter`; a
missing meter, an unrecorded context window, or a session with no provider usage is reported explicitly (with
`（估算）` when the value comes from the heuristic estimate rather than provider usage).

### Bot sessions

The **Bot sessions** tab lists each current bot's native, admin and normal-user dispatcher sessions and can clear one
session, one bot's sessions or all bot sessions. Clearing is the native `/new` reset path; it keeps the old log and
does not touch bot records, credentials or bindings. The list/clear API is an authenticated same-origin route; the
session list is a GET and clearing is a POST.

## Configuration page

**Plugins → Claw tools → dsh-channel-claw → configure** has five tabs: **Agent presets**, **Reasoning effort**,
**Bot sessions**, **Commands & permissions**, **Idle compaction**. Only the active panel renders; drafts survive tab
switches and save/reset apply immediately (volatile, no restart). Defaults:

| Setting | Default |
|---|---|
| Idle window | 30 minutes |
| Minimum compactable history | 8000 tokens |
| Admin / normal-user preset | `claw-admin` / `claw-user` |
| Per-bot effort | model default |
| Privileged command access | everyone (native default) |
| Per-command overrides | none |

The page uses the full Plugins detail column (max 960px), responsive rows under 760px, keyboard tab navigation, and
stable `data-claw-*` attributes for UI checks. Settings persist as profile overrides; resetting removes them so the
row defaults apply again.

## Limits and notes

- Admin senders are also the `claw-admin` tool users; there is no separate “command admin” vs “preset admin” list.
- Role sessions are shared per role, not per person: a group chat's admin and normal-user sessions each keep one
  history. The title shows the latest speaker uid; the conversation is not split by user.
- Titles are best-effort: bot renames/role preset changes do not rewrite an existing title; manual renames stay fixed;
  orphaned IM logs always map to the native conversation.
- Idle-compaction failures wait for the next real activity or manual `/compact`. A summary that cannot shrink a small
  span, or a provider stream timeout (for example `pi-ai stream idle timeout after 300000ms`), is a real model-call
  failure; DSH's `/compact` result text is generic, the real cause is in the session log's `compaction/end.error`.
- Compaction requires the agent to be live and idle; a cold session waits until a message reopens it. A preset
  without `/compact` is skipped and logged.
- `/context` is a measurement, not a live tokenizer: the context window comes from the last provider request context;
  before the first request it is unknown, and provider anchors can lag behind edits until the next measurement or
  request. A completely cold session that is neither live nor readable from the session store reports that it is not
  open yet; `/context` never wakes an agent just to read metrics.
- Effort applies to dispatcher agents (native and role), validated against the live model catalog.
- Role command receipts and the follow-native resume marker are process-local; after a restart a redelivered command
  could re-run once and a pre-switch role context may resume. `/new` from the home chat or clearing the role session
  starts fresh.
