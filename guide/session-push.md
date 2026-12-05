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
`claude:<session-id>` with that calling session. Its explicit configuration supplies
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

The skill installer bundles linked guides into each skill's `references/` directory
and registers the packaged `dist-rewrite/flowcrew-session.mjs` hook for Claude.
The selected Claude configuration directory owns `flowcrew-session.json` beside
`settings.json`. The registration passes that file's absolute path to the hook;
it declares `storeRoots` and `tasksRoot` and survives builds and npm upgrades.
Reinstallation preserves operator edits. Removal unregisters the hook and status
line while retaining that configuration for a later installation. Each Claude
configuration directory owns its own store/task selection, so separate clients do
not share mutable configuration inside the installed package.

Installation and removal retire the exact command formats written by the earlier
shared-shim and packaged-hook installers. Other hooks and user status lines remain.
The installer check verifies registration and file presence without starting a CLI
or provider. Installing skills does not prove live frontend delivery. Use explicit
`flowcrew status <run-id>` for inspection. Setup checks declarations and effective
settings; frontend delivery must be verified separately.

When cutting over from the shared-hook installer, registration removal uses the exact
command recorded in `hooks/flowcrew-session.json`, including its original Node path.
That receipt stays through reinstalls so uninstall can restore its saved user status
line. A status line edited by the user after installation is preserved. Uninstall
consumes the receipt after publishing settings. Installs without a receipt use only
the closed historical command list; similar user commands are preserved.

The Wake command under Stop and SessionStart has an explicit 86,400-second (24-hour) timeout. Re-run the installer to upgrade older registrations. If a run ends after that window while the session stays idle, the session wakes for the result only at its next Stop or SessionStart. Binding is recorded; the [delivery outcome](#delivery-outcome) says what the frontend side observed.
