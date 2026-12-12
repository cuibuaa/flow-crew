# Optional session integration

For operators distinguishing persistent run status from frontend notification.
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

A refused setup reports once, completes its checklist entry and leaves the statusline; its preparation reason remains visible. Checklist completion is a display of terminal engine state, not human acceptance.
Missing, invalid or unreadable snapshots stay unavailable. A bound requester and
`notification.session: bound` establish identity only; `transport: unobserved` is not
a delivery receipt. Inspect the actual terminal evidence before accepting results.

## Delivery outcome

One interface serves every frontend: the requester prefix (`claude:` or `codex:`) is the only thing that selects how a message is
carried. The transitions it carries are the ones the Claude hook reports (a terminal or attention state, a quiet notice, a command past its
limit); one rule decides them for every frontend. Each carried transition leaves one record in the run's `session-push/` directory, next to
`status.json`, in one JSON format (`result`, `detail`, `state`, `at`, and `exit` when a process exited). `flowcrew status` and the monitor
read those records through the same reader and show them in `notification.delivery`; `status.json` itself never contains them and stays
readable by earlier hook versions. `land` keeps the records with `status.json`.

| `result` | Meaning |
|---|---|
| `accepted` | The frontend took the message: Codex accepted it, or the Claude hook claimed the report and returned it to the session. Not a read receipt |
| `failed` | The send failed; `detail` says why in plain words (for example codex or node missing, an unknown session, or a Codex home that does not hold the bound session) |
| `timeout` | The send did not finish within its time limit and was stopped |
| `unconfirmed` | A send was due or started and no outcome was recorded: the hook or sender has not run, ran elsewhere, or stopped |

A recorded outcome stays visible after the run's observed state becomes interrupted or unknown. A run whose frontend gives no outcome
shows `unconfirmed` with the reason. A new frontend plugs in as one transport entry in `rewrite-src/host/session-push.mjs`; it needs no new
command, directory or status field.

## Codex transport

For a `codex:` run, `flowcrew start` and `flowcrew resume` launch one detached sender, `flowcrew session-push notify <run-id>` (internal; it
takes no options), when they run inside the bound Codex session. The sender inherits that command's environment, so `codex queue
--thread <session-id> --message <text>` runs with the session's own `PATH` (which must hold `codex` and `node`) and `CODEX_HOME`. A start
or resume from any other environment launches no working sender, and its states show `unconfirmed`. There is at most one sender per run,
however many times start or resume run; it ends when the run is no longer running, and the next resume inside the session starts a new one.
Each send has a time limit (30 s) that holds even if a descendant of `codex` keeps its output open.

The message is information only and says no action is requested. A message queued while the Codex window is closed is still run:
for roughly the first minute after a window closes, the shared Codex server keeps the session loaded and runs the message unattended,
with that session's permissions. That is why the message must never ask for work. An idle session answers within about two seconds; a busy
one runs the message once after its current turn. Exit 0 from `codex queue` means accepted, not read.

Nothing is pushed for a controller crash or interruption, a host restart, a cancel or a setup refusal: those are shown in status. No outcome is
recorded for them, and a controller that dies leaves a sender that stops on its own. FlowCrew commands must run outside the Codex
sandbox: its Linux sandbox kills detached children and blocks the store and the Codex socket, so setup, start, resume and status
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
prove live frontend delivery. Use explicit `flowcrew status <run-id>` for inspection.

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
