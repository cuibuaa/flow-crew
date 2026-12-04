# Optional session integration

For operators distinguishing persistent run status from frontend notification.
Status remains available through [the CLI](cli.md#status-output) without a bound session.

## Status and session binding

Setup accepts optional `--requester <session>` and records the binding for start. When the flag is absent and the
environment has a `CLAUDE_CODE_SESSION_ID` that forms a valid `claude:<session-id>` requester, setup records that
value; Claude Code sets the variable in Bash tool and hook subprocesses to the current session id (the hook's
`session_id`), and updates it on `/clear`. An explicit `--requester` always wins. With no variable, or a value that
cannot form a requester, the run is unbound and setup does not fail.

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

The Wake command under Stop and SessionStart has an explicit 86,400-second (24-hour) timeout. Re-run the installer to upgrade older registrations. If a run ends after that window while the session stays idle, the session wakes for the result only at its next Stop or SessionStart. Binding is recorded; delivery remains unobserved.
