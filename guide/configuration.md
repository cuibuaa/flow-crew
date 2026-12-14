# Effective configuration

For operators choosing runtime roles and storage. Setup uses `--config <file>` when given, otherwise
`$XDG_CONFIG_HOME/flowcrew/runtime.json` (`~/.config/flowcrew/runtime.json` when `XDG_CONFIG_HOME` is unset or empty) if you
have written that file, otherwise the installed package's `config/runtime.json`; an invalid user file is refused, never skipped,
and FlowCrew never creates it. Setup's output names the file it used. It checks declarations,
input/output facts and effective settings, then records the configuration and pins the
runtime. Start launches that record; resume uses its original pin. Project-local defaults
do not select configuration.

| Field | Declaration |
|---|---|
| `roles` | Required nonempty list of `{id, description, backend, model, effort}` |
| `notify` | Optional [notification command](session-push.md#notification-command), as a nonempty list: the program and its arguments. Setup records it with the run, so a change applies to runs prepared after it |

Role IDs must be unique. Backend is `codex` or `claude`. Model and effort are nonempty strings. A new run needs a role with ID `work` (the author) and, when its brief declares [`review`](brief-contract.md#review), one with ID `review` (the reviewer). Unknown configuration and role fields are refused, and so is a role with the ID `gate`, the reviewer's name up to 0.12.4: rename it to `review`.

The retired runtime keys `sharedCaches`, `devices` and `providerHomes` are accepted and
ignored; omit them. Setup prints an advisory on stderr. Retired brief keys are listed in
the [brief contract](brief-contract.md#inputs-outputs-and-validation).

## Role templates

`flowcrew setup <brief> --template <name>` uses the named directory under `$XDG_CONFIG_HOME/flowcrew/templates/`
(`~/.config/flowcrew/templates/` by default), or the same name under the installed package's `config/templates/`.
Copy a built-in directory to the user location, keep or rename it, and edit `work.md` for the author and
`review.md` for the review (up to 0.12.4 it was `gate.md`: rename yours). Both UTF-8 files are required. An empty file supplies no instruction.
The engine tells every review what to report as a failure and what as a note, so `review.md` need not.
Setup defaults to `engineering`. The built-in `research` template has an empty work prompt.
Setup shows the selected template's name, source, path and digest and pins the prompt bytes for the run.

## Precedence and adapters

Each role runs on its own configured backend, so one role may use Codex and another Claude (for example Codex writes and
Claude reviews). Setup's `--backend codex|claude` replaces the backend of every role; without it, each role keeps its
configured backend. Setup records each role's backend and settings, and start uses them. A model named in a role goes to
that role's backend unchanged: the backend and its model must match, and a model that backend does not accept fails as
that backend reports it.
There is no automatic installed-provider chooser. Live work needs that provider
installed and authenticated. A role's explicit model and effort take precedence. The value `default` selects native
settings and then built-in defaults; setup records each selected value and its source.
Provider invocations retain caller context and selected native settings. Command environment defaults and overrides are in the
[brief contract](brief-contract.md#inputs-outputs-and-validation).
All programs retain the OS account's ordinary filesystem permissions.

The old configuration keys `bounds` and `adapterInputLimitChars` are also accepted and
ignored, with an advisory; omit them.

For pauses and recovery see [operations](operations.md#inspect-guide-and-stop); command timing belongs to the [brief contract](brief-contract.md#inputs-outputs-and-validation).

## Storage and runtime

The default state directory is `$XDG_STATE_HOME/flowcrew`, otherwise
`$HOME/.local/state/flowcrew`. It contains `state.sqlite` and the default `store/`.
`FC_HOME` overrides the database directory and its default store; an explicit
`FLOWCREW_STORE_ROOT` independently overrides the store. Use a local filesystem with
SQLite WAL support. `FLOWCREW_RUNTIME_ROOT` overrides the installed package used for
new runs; it does not redirect existing pins.

Under the store, `runs/<run-id>/` holds raw evidence and `status.json`,
`pins/<run-id>/` holds the runtime copy, `work/<run-id>/` holds isolated work and `deliveries/<run-id>/` the delivery.
For delivery layout and reclaim behavior, see [preservation](operations.md#preserve-and-reclaim).
For retention reporting see [held space](operations.md#held-space-of-ended-runs); maintenance waits are documented in [runtime pin and restart](operations.md#runtime-pin-and-restart).
