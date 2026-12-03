# Getting started

For new users installing FlowCrew and preparing a run before live work.

## Install in a development checkout

Use Node.js 22.22.2 or newer, Git, Python 3 and rsync. The system rsync on macOS
is supported; GNU rsync is not required.
Read [platform boundaries](operations.md#platform-boundaries) for macOS, Ubuntu and containers.

```bash
git clone https://github.com/cuibuaa/flow-crew.git
cd flow-crew
npm ci --ignore-scripts
npm run build
npm link
flowcrew --help
```

The build produces the CLI, monitor and standalone session hook. Check `which flowcrew`
to confirm the checkout selected. `npm unlink -g flowcrew` removes the command link.

## Prepare a run

Write a self-contained brief using the [contract](brief-contract.md). Save it outside the
project in a separate folder per task, for example `<briefs-dir>/<task>/brief.md`, and use
a new filename for each revision. Setup copies the entire project, including
ignored files, so keeping briefs outside it avoids copying unrelated tasks into every run.
See [preparation](operations.md#preparation-and-command-evidence) for copied bytes and source Git handling.
From your project directory:

```bash
flowcrew setup <brief>
```

Here `<brief>` is the path to that saved file. Setup admits a run and prints its `run` id,
brief digest, project, command IDs and effective settings. It creates the runtime pin and
project copy without calling a model, provider or declared command. Optional `--project`,
`--backend` and `--config` select the project and runtime at this point
([CLI](cli.md#setup-and-start)); setup success proves no validation result.

## Start live work

Live work needs an installed, authenticated Codex CLI, Claude Code or Antigravity CLI. Runtime
[configuration](configuration.md) chooses roles and provider settings. Read the brief,
setup result and [execution boundary](operations.md#platform-boundaries) before starting:

```bash
flowcrew start <run-id>
flowcrew status <run-id>
```

Replace `<run-id>` with setup's returned `run`. Start launches that saved record; editing
the original brief or configuration does not change it. Status shows its brief digest;
`flowcrew status <run-id> --brief` prints the stored brief before land. To discard an
unstarted run, cancel it and land it. A successful launch is not acceptance.

## Use Google Antigravity

Install the `agy` executable, add it to your `PATH`, and sign in from the CLI. Run
`agy models` to see which models your account can use. [Antigravity CLI installation](https://antigravity.google/docs/install?tab=cli).

From the project directory, prepare a run using Google models for both work and review.

```bash
flowcrew setup <brief> --backend agy
```

Review the saved run and start it using the returned id. To choose exact models and
effort for each role, [supply a runtime configuration](configuration.md#antigravity-model-and-effort).
To prepare and launch from an Antigravity conversation, install the [coding-agent skills](#coding-agent-skills)
with `./skills/install.sh --agy` and use `/ship`.

## Inspect runs and storage

```bash
flowcrew monitor
flowcrew status <run-id>
```

Monitor opens the read-only dashboard. See [monitor options](cli.md#read-and-steer) and [operations](operations.md#inspect-guide-and-stop) for inspection and action.

Use the [controls](cli.md#read-and-steer) to guide, cancel or resume a run; recovery after
host restart needs explicit resume. After review, `flowcrew land <run-id>` preserves its
outputs and patch, then deletes its project copy, runtime pin and raw evidence, including
the stored brief. See [preservation](operations.md#preserve-and-reclaim) for the archive
layout and applying changes. [Configuration](configuration.md#storage-and-runtime) owns
storage locations and overrides.

## Coding-agent skills

```bash
./skills/install.sh
```

The installer defaults to user scope and selects each supported executable on `PATH`.
Use `--claude`, `--codex` or `--agy` to select an agent, and `--project` to install in the
current directory. `--uninstall` removes matching installed files and preserves changed
files. Use `--help` for the full syntax.

| Agent | User scope | Project scope |
|---|---|---|
| Claude Code | `~/.claude/skills` or `$CLAUDE_CONFIG_DIR/skills` | `.claude/skills` |
| Codex | `~/.agents/skills` | `.agents/skills` |
| Antigravity CLI | `~/.gemini/antigravity-cli/skills` | `.agents/skills` |

Codex and Antigravity share the project skill files, including during uninstall.
Each bundle has `SKILL.md` and its linked guide files under `references/`.
The installer registers a [session hook](session-push.md#installation-boundary) for Claude Code.

Invoke `/ship` in Claude Code or Antigravity CLI, or `$ship` in Codex. In an open
Antigravity session, run `/skills reload` after installing. [Antigravity skill discovery](https://antigravity.google/docs/skills).
The [ship procedure](../skills/ship.md)
writes the brief with you, runs setup, shows both, waits for new explicit confirmation,
then starts the admitted run id. `/fc-status` or `$fc-status` displays store/run status.
