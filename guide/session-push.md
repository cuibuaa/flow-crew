# Optional session integration

How FlowCrew brings a run's result back to the session that launched it, and to you when you are away.
Status remains available through [the CLI](cli.md#status-output) without a bound session.

## Status and session binding

Setup accepts optional `--requester <session>` and records the binding for start. When the flag is absent, setup binds the
one calling session its environment names, and only when that is unambiguous:

| Setup runs inside | Variable | Binding |
|---|---|---|
| Claude Code | `CLAUDE_CODE_SESSION_ID` | `claude:<session-id>` |
| Codex | `CODEX_SESSION_ID` | `codex:<session-id>` |

Claude Code sets its variable in Bash tool and hook subprocesses to the current session id (the hook's `session_id`) and
updates it on `/clear`. An explicit `--requester` always wins. A value that cannot form a requester counts as absent. With
no usable variable the run is unbound and setup does not fail. A shell that carries both variables (an agent started from
another agent's shell) cannot tell which session is calling: setup binds neither, and prints one line on stderr with a
copyable `--requester claude:<id>` and `--requester codex:<id>` to choose from.

After `--continue`, or `--resume` without an explicit id, a subprocess may receive the initial startup id instead of
the id the hook sees. The run is then bound to an id the hook never reports and stays unwatched: pass
`--requester claude:<session-id>` explicitly in that case.

The canonical Claude hook associates
`claude:<session-id>` with that calling session. Its [configuration file](#installation-boundary) supplies
exactly two keys: a nonempty array `storeRoots` of unique absolute paths and an absolute `tasksRoot` path. It reads canonical `runs/<run-id>/status.json`
views through the canonical decoder, projects its own checklist entries and reports
attention transitions. New snapshots are v4; v2/v3 snapshots require migration or their original reader and never imply success. Compatibility is described in [runtime pin and restart](operations.md#runtime-pin-and-restart).
A stored snapshot is the last recorded observation, not continuous liveness proof. It does
not invoke the CLI, read SQLite, scan other session histories or control a run. The hook and monitor refresh controller birth/boot availability through the shared read-only native identity adapter. A dead controller, including one with a surviving helper, reports interruption once; unknown observation stays unknown. Both show the published step label.

At each Stop and SessionStart the hook also records, for this session's own runs, the folder the session was launched in and its Remote
Control id, for the [reopen entry](#reopening-the-session). A new session that starts in a project (not one that resumes or compacts) gets one line per run of
that project that another session launched and that is not landed or needs you, with that session's reopen entry. It tells you and does
not act on them unless you ask.

A refused setup reports once, completes its checklist entry and leaves the statusline; its preparation reason remains visible. Checklist completion is a display of terminal engine state, not human acceptance.
Missing, invalid or unreadable snapshots stay unavailable. A bound requester and
`notification.session: bound` establish identity only; `transport: unobserved` is not
a delivery receipt. Inspect the actual terminal evidence before accepting results.

## Delivery outcome

A run reports to up to two destinations: the session it is bound to, whose requester prefix (`claude:` or `codex:`) selects how the message is
carried, and your [notification command](#notification-command). One rule decides what is reported to both: the end of the run, a state that needs you
(parked, interrupted, unknown), a quiet notice or a command past its limit. An ended run is reported once its delivery is written, and not after it was landed. Each carried transition leaves one record in the run's `session-push/` directory, next to
`status.json`, in one JSON format (`result`, `detail`, `state`, `at`, and `exit` when a process exited). `flowcrew status` and the monitor
read those records through the same reader and show them in `notification.delivery` (the session) and `notification.channel` (the command); `status.json` itself never contains them and stays
readable by earlier hook versions. `land` keeps the records with `status.json`.

| `result` | Meaning |
|---|---|
| `accepted` | The message was taken: the command or Codex exited 0, or the Claude hook claimed the report and returned it to the session. Not a read receipt |
| `failed` | The send failed; `detail` says why in plain words (for example codex or node missing, an unknown session, or a Codex home that does not hold the bound session) |
| `timeout` | The send did not finish within its time limit and was stopped |
| `unconfirmed` | A send was due or started and no outcome was recorded: the hook or sender has not run, ran elsewhere, or stopped |

Each transition is sent once to each destination and never retried. A run whose frontend gives no outcome shows `unconfirmed` with the
reason. No outcome changes the run. A new frontend is one entry in `rewrite-src/host/session-push.mjs`.

The message to the session is the same for every frontend. It carries facts only: run, title, project, state, reason, patch path, the path
of what the reviews reported, each check command's exit code, how many failures and notes the last review reported, what to check before accepting (one item to a line), elapsed time and tokens. It points to [Wrap up](../skills/fc-ship.md#wrap-up) in
the fc-ship skill, which says what the session does with them.

## Phone push

In Claude Code the session sends one push to your phone after it has handled a run's message. That needs:

- Remote Control connected for that session. Simplest is `/config` → **Enable Remote Control for all sessions**, which applies to sessions started
  afterwards; in an open session run `/remote-control` once. A session that connects later shows only later messages on the phone.
- The Claude app's notifications allowed on the phone, and the app in the background.
- You away from the terminal: the push is skipped while you are typing in it.

Codex has no such push; use the notification command there.

## Notification command

Set `notify` in your [runtime configuration](configuration.md) to a program and its arguments. Setup records it with the run. For each
reported transition FlowCrew runs it once, with one line of JSON on its input, in the environment of the FlowCrew command that launched the
sender (below):

| Field | Meaning |
|---|---|
| `run`, `title` | Run id and brief title |
| `project` | The source project folder |
| `state` | For example `complete`, `incomplete`, `parked`, `interrupted` |
| `asked` | What is asked of you, in plain words |
| `patch`, `check`, `checks` | Delivery patch path; `passed`, `not_passed` or `none`; each command's exit code. Absent before the run ends, but a parked run has `checks` |
| `review` | The last review's result, as in the end message, for example `no failure, 1 note (round 1)`. Absent when no review answered |
| `reopen` | [How to open the session again](#reopening-the-session): `command` and, when there is one, the link `remote` |

This script turns the event into a short text and sends it with [ntfy](https://docs.ntfy.sh/publish/). Save it as
`~/.config/flowcrew/notify.sh`:

```bash
#!/bin/sh
set -eu
text=$(python3 -c '
import json, sys
e = json.load(sys.stdin)
r = e.get("reopen") or {}
failed = [c["id"] for c in e.get("checks") or [] if c["exit"]]
check = "failed: " + ", ".join(failed) if failed else e.get("check", "no result").replace("_", " ")
review = e.get("review") and "review: " + e["review"]
lines = [e["title"], e["state"] + ", check: " + check, review, e["asked"], r.get("remote")]
print(*filter(None, lines), sep="\n")
')
curl -sS --fail -o /dev/null --data-raw "$text" "https://ntfy.sh/$(cat ~/.config/flowcrew/ntfy-topic)"
```

Then set it in `~/.config/flowcrew/runtime.json`, next to `roles`:

```json
"notify": ["sh", "-c", "exec sh ~/.config/flowcrew/notify.sh"]
```

Anyone who knows an ntfy topic can read it, so put a long random name in `ntfy-topic`. For another service, replace the last line:

- [Apprise](https://github.com/caronc/apprise), with your service URLs in its own configuration file: `printf '%s' "$text" | apprise -t FlowCrew`
- A Telegram bot: `curl -sS --fail -o /dev/null -K ~/.config/flowcrew/telegram.curl --data-urlencode "text=$text"`, with these two lines in
  `telegram.curl`:

  ```text
  url = "https://api.telegram.org/bot<token>/sendMessage"
  data = "chat_id=<chat-id>"
  ```

Keep the topic, token and chat id in those files, readable only by you (`chmod 600`), not in `runtime.json`: setup records the command with the
run. The text leaves your machine, so send only what you are willing to share with the service. A command that fails, or runs longer than
30 seconds and is stopped, shows on the dashboard.

Commands that change a run (setup when it refuses, start, resume and cancel) launch the sender. It ends when the run stops and nothing is left to send. After
a host restart, or if the sender is killed, the next of these commands sends what is still owed.

## Reopening the session

`reopen` in status, the notification event, the dashboard and the new-session notice say how to open the bound session again:

- `remote`: for Claude Code with [Remote Control](https://code.claude.com/docs/en/remote-control) connected when the hook last ran, the session's claude.ai/code link, for your phone or a
  browser. Claude Code 2.1.199 or later names the connection to the hook; older versions give no link. The hook drops the link when it next runs after the connection ended.
- `command`: for Claude Code `cd <folder> && claude --resume <id>`, with the folder the session was launched in, because a resumed session works in the folder
  you resume it from. Without the plugin the folder is unknown and the command has no `cd`. For Codex `codex resume <id>`; when you run it elsewhere, Codex asks which folder to use.

Codex CLI documents no link to a local session, so a Codex entry has only the command.

## Codex transport

The sender is one detached process, `flowcrew session-push notify <run-id>` (internal; it takes no options). For a `codex:` run it sends the
session's message when it was launched inside the bound Codex session. It inherits that command's environment, so `codex queue
--thread <session-id> --message <text>` runs with the session's own `PATH` (which must hold `codex` and `node`) and `CODEX_HOME`. From any
other environment nothing reaches the session, and its states show `unconfirmed`. There is at most one sender per run and destination. Each send
has a time limit (30 s) that holds even if a descendant of `codex` keeps its output open.

A message queued while the Codex window is closed is still run:
for roughly the first minute after a window closes, the shared Codex server keeps the session loaded and runs the message unattended,
with that session's permissions. The message asks for work, so in that minute the session can apply a passing result to your project, uncommitted, with nobody
watching. An idle session answers within about two seconds; a busy one runs the message once after its current turn.

FlowCrew commands must run outside the Codex
sandbox: its Linux sandbox kills detached children and blocks the store and the Codex socket, so setup, start, resume, status and monitor
should be approved to run unsandboxed.

## Installation boundary

The skill installer bundles linked guides into each skill's `references/` directory. For Claude Code it also installs and
refreshes the session plugin from the FlowCrew package using Claude Code's own commands.

```bash
claude plugin marketplace add <package-root> --scope user
claude plugin install flowcrew@flowcrew --scope user
claude plugin marketplace update flowcrew
claude plugin update flowcrew@flowcrew --scope user
```

`<package-root>` is the installed package folder (`echo "$(npm root -g)/flowcrew"` for a global npm install).
`--project` installs and updates the plugin at project scope. The marketplace, which names a folder on this machine, is
always added at user scope, so the project's Claude settings carry no local path. Claude Code owns enabling, updating
and removing the plugin (`claude plugin list`, `disable`, `enable`). The installer neither reads nor edits your Claude
settings.

Claude Code runs the plugin from its own copy under its configuration directory and sets `${CLAUDE_PLUGIN_ROOT}` to that
copy. The Stop and SessionStart hooks run `dist-rewrite/flowcrew-session.mjs` there using `node` from the session's
`PATH`. After upgrading the FlowCrew package, rerun the installer at the same scope to refresh the copy. Start a new
Claude Code session or run `/reload-plugins` to load it.

The hooks read `flowcrew-session.json` in Claude's configuration directory (`CLAUDE_CONFIG_DIR`, otherwise `~/.claude`),
at either scope. It declares `storeRoots` and `tasksRoot`. The installer writes it only when it is absent, so operator
edits survive reinstalls, upgrades and removal. Each Claude configuration directory owns its own store and task
selection.

Before removing the package, run `install.sh --uninstall` (add `--project` for a project install) to uninstall the
plugin at that scope. The `flowcrew` marketplace entry stays because removing a marketplace also uninstalls its plugin
everywhere. When no project uses FlowCrew, remove it with `claude plugin marketplace remove flowcrew`.

The Wake hook under Stop and SessionStart has an explicit 86,400-second (24-hour) timeout. If a run ends after that window
while the session stays idle, the session wakes for the result only at its next Stop or SessionStart. Binding is
recorded; the [delivery outcome](#delivery-outcome) says what the frontend side observed. Installing the plugin does not
prove live frontend delivery. `/fc-status` (Codex `$fc-status`) and the dashboard show the run itself.

### Status line

A plugin cannot set a status line. To show running FlowCrew runs there, add this to your Claude `settings.json`, replacing
`<package-root>`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "nice -n 19 node \"<package-root>/dist-rewrite/flowcrew-session.mjs\" --statusline \"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/flowcrew-session.json\""
  }
}
```

A status line wrapper of your own can run the same command, passing on the JSON that Claude Code writes to its input.

### Upgrading from the settings-based installer

FlowCrew 0.12.4 and earlier wrote its hooks into your Claude settings. The plugin does not replace those entries: with
both present, both run. Before upgrading the package, run that version's `install.sh --uninstall` (from the project with
`--project` for a project install). It recognises only the commands of its own package folder and Node path. Otherwise,
delete by hand every handler under `hooks.Stop` and `hooks.SessionStart` whose command runs `flowcrew-session.mjs`, in
each settings file you installed into. A `statusLine` that runs `flowcrew-session.mjs --statusline` is not a hook and can
stay while the paths in it exist. A project install's `.claude/flowcrew-session.json` is no longer read by the hooks.
