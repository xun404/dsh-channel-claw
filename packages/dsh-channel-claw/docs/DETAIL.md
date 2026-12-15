# Claw tools

Tools that work alongside bots in DeepSeek Harness. The plugin is independent of any single channel: it composes beside
the IM host and serves every connector platform (Feishu, Weixin, …) at once.

## What it does today: idle compaction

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

## Configuration

Open **Plugins → Claw tools → dsh-channel-claw → configure**:

| Field | Default | Meaning |
|---|---|---|
| Idle window (minutes) | 30 | Quiet time with no new activity before compaction runs. |
| Minimum context pressure (tokens) | 8000 | Sessions below this pressure are skipped. |

Saving writes the two values to the user patch layer; resetting clears the override and restores the defaults above.

## Limits

- Compaction needs the session's agent to be live and idle. A session whose agent was disposed is compacted on its next
  idle window after a message reopens it, not while cold.
- A session whose preset composes no `/compact` command is skipped and logged.
- The plugin needs the official IM bundle (`@deepseek-ai/dsh-im-bundle`) composed for the host, agent and command
  services; it starts no bot and reads no credential.
