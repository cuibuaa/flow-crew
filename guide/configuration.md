# Effective configuration

For operators choosing runtime roles and storage. Setup selects the installed package's
`config/runtime.json` unless `--config <file>` selects another file. It checks declarations,
input/output facts and effective settings, then records the configuration and pins the
runtime. Start launches that record; resume uses its original pin. Project-local defaults
do not select configuration.

| Field | Declaration |
|---|---|
| `roles` | Required nonempty list of `{id, description, backend, model, effort, prompt?}` |

Role IDs must be unique. Backend is `codex`, `claude` or `agy`. Model and effort are nonempty strings. New runs require roles with ids `work` and `gate`. Work and repair use `roles/work.md`. Review uses `roles/gate.md`. A role's optional `prompt` is appended to the shipped instruction. Unrelated unknown configuration and role fields are refused.

The retired runtime keys `sharedCaches`, `devices` and `providerHomes` are accepted and
ignored; omit them. Setup prints an advisory on stderr. Retired brief keys are listed in
the [brief contract](brief-contract.md#inputs-outputs-and-validation).

## Precedence and adapters

Setup's `--backend codex|claude|agy` replaces the backend of every role. With no override, the run uses
the first configured role's backend. Setup records the settings start will use. Give all roles of a
configuration the same backend; a role whose backend differs from the run's is refused when it is first invoked.
There is no automatic installed-provider chooser. Live work needs that provider
installed and authenticated. A role's explicit model and effort take precedence. The value `default` selects native
settings and then built-in defaults; setup records each selected value and its source.
Provider invocations retain caller context and selected native settings. Command environment defaults and overrides are in the
[brief contract](brief-contract.md#inputs-outputs-and-validation).
All programs retain the OS account's ordinary filesystem permissions.

The old configuration keys `bounds` and `adapterInputLimitChars` are also accepted and
ignored, with an advisory; omit them.

For pauses and recovery see [operations](operations.md#inspect-guide-and-stop); command timing belongs to the [brief contract](brief-contract.md#inputs-outputs-and-validation).

## Antigravity model and effort

The `agy` backend passes explicit `model` and `effort` values as Antigravity CLI flags.
Use `agy models` to choose available model names and `agy --help` for effort options.
For `model: "default"`, setup records the model selected in
`~/.gemini/antigravity-cli/settings.json` if present. Otherwise Antigravity chooses its
default at invocation time. For `effort: "default"`, Antigravity uses the selected
model's native effort. Here is a runtime configuration with an explicit model for both roles.

```json
{
  "roles": [
    {"id": "work", "description": "Implement the brief", "backend": "agy", "model": "Gemini 4 Neon (High)", "effort": "default"},
    {"id": "gate", "description": "Review the deliverables", "backend": "agy", "model": "Gemini 4 Neon (High)", "effort": "default"}
  ]
}
```

Replace the example model with a name available to your account, then run
`flowcrew setup <brief> --config <file>`.

Antigravity uses its native permissions in `auto` mode and can load local customizations.
On accounts or hosts where `auto` is unavailable, Antigravity uses its standard mode.
Headless stages cannot answer approval prompts. Inspect the stage evidence if a tool was
denied, and use CLI permission rules for any needed access.
[Antigravity execution modes](https://antigravity.google/docs/cli/modes) and
[CLI permissions](https://antigravity.google/docs/permissions?tab=cli).

## Storage and runtime

The default state directory is `$XDG_STATE_HOME/flowcrew`, otherwise
`$HOME/.local/state/flowcrew`. It contains `state.sqlite` and the default `store/`.
`FC_HOME` overrides the database directory and its default store; an explicit
`FLOWCREW_STORE_ROOT` independently overrides the store. Use a local filesystem with
SQLite WAL support. `FLOWCREW_RUNTIME_ROOT` overrides the installed package used for
new runs; it does not redirect existing pins.

Under the store, `runs/<run-id>/` holds raw evidence and `status.json`,
`pins/<run-id>/` holds the runtime copy, and `work/<run-id>/` holds isolated work.
For delivery layout and reclaim behavior, see [preservation](operations.md#preserve-and-reclaim).
For retention reporting see [held space](operations.md#held-space-of-ended-runs); maintenance waits are documented in [runtime pin and restart](operations.md#runtime-pin-and-restart).
