# Getting started

For new users installing FlowCrew and preparing a run before live work.

## Install

Use Node.js 22.22.2 or newer, Git, Python 3 and rsync. The system rsync on macOS
is supported; GNU rsync is not required.
Read [platform boundaries](operations.md#platform-boundaries) for macOS, Ubuntu and containers.

```bash
npm install -g flowcrew
bash "$(npm root -g)/flowcrew/skills/install.sh"
```

Install globally and run the installer, also as a coding agent installing FlowCrew for a user. A local or temporary
install loses the skills, and with them the confirmation before a run and the wrap-up after it.

For Claude Code the installer also installs the `flowcrew@flowcrew` plugin. Claude Code runs the session hooks from its
own copy of the plugin. After upgrading FlowCrew, rerun the installer to refresh that copy, then start a new session or
run `/reload-plugins`. Before `npm uninstall -g flowcrew`, run the same script with `--uninstall`.
The [installation boundary](session-push.md#installation-boundary) covers project scope, the optional
status line and [upgrading from 0.12.4 or earlier](session-push.md#upgrading-from-the-settings-based-installer).

`flowcrew --version` prints the installed version, and `flowcrew <command> --help` one command's syntax.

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

Live work needs an installed, authenticated Codex CLI or Claude Code. Runtime
[configuration](configuration.md) chooses roles and provider settings. Read the brief,
setup result and [execution boundary](operations.md#platform-boundaries) before starting:

```bash
flowcrew start <run-id>
```

Replace `<run-id>` with setup's returned `run`. Start launches that saved record; editing
the original brief or configuration does not change it. Status shows its brief digest;
`flowcrew status <run-id> --brief` prints the stored brief once setup has finished and until land. To discard an
unstarted run, cancel it and land it. A successful launch is not acceptance.

## Inspect runs and storage

```bash
flowcrew monitor
```

Monitor serves the read-only dashboard, or finds the one already serving this store, and prints its URL, which you open in a browser on the same computer. A session that launches a run gives you that link, and `/fc-status` (Codex `$fc-status`) tells you how runs stand. See [monitor options](cli.md#read-and-steer) and [operations](operations.md#inspect-guide-and-stop) for inspection and action.

Use the [controls](cli.md#read-and-steer) to guide, cancel or resume a run; recovery after
host restart needs explicit resume.

## Use the result

When a run ends or needs you, the session that launched it normally gets a message ([delivery outcome](session-push.md#delivery-outcome)). If the run ended by itself and the required commands passed, that session applies the
patch to your project without committing it (in Git, `git diff --cached` shows it), runs the commands there and reports to you; it lands the run once they pass there too. Otherwise, also for a run you cancelled, or if a step there fails, it explains the
situation, gives options with a recommendation and waits for your answer ([wrap up](../skills/fc-ship.md#wrap-up)).

To get the result as a push on your phone and continue there, turn on Claude Code's Remote Control: `/config` → **Enable Remote Control for all
sessions**. It applies to sessions started afterwards; in an open one run `/remote-control` once. It needs a claude.ai login. Allow the Claude app's
notifications and keep the app in the background. No push is sent while you are typing in that terminal ([details](session-push.md#phone-push)).
Codex has no such push: there, use a [notification command](session-push.md#notification-command), which can tell you through ntfy, Apprise, Telegram or any
other program and also works with Claude Code. For a run bound to a session, the dashboard shows [how to reopen it](session-push.md#reopening-the-session).

A run you started without a session waits for you. Its change is a patch; `/fc-status` tells you
where. Read the patch, then apply it in your project directory:

```bash
git apply --3way <patch>   # in a Git repository
git apply <patch>          # without one
```

An empty patch means the run changed no project file; there is nothing to apply.

FlowCrew itself never changes your project. See [the delivery](operations.md#the-delivery) for its layout and for runs that
failed, were cancelled or are parked.

When you no longer need the run, `flowcrew land <run-id>` frees its space: it deletes the project copy, runtime pin and raw evidence,
including the stored brief, and leaves the delivery as it is. [Configuration](configuration.md#storage-and-runtime) owns
storage locations and overrides.

## Coding-agent skills

The installer accepts `--claude`, `--codex`, `--global` and `--project`. The default scope is global
and absent agent executables are skipped. `--uninstall` reverses the install (changed skill
files are preserved) and `-h`/`--help` prints usage. Claude skills go under `.claude/skills`,
Codex skills under `.agents/skills`. Each has `SKILL.md` and linked guide files copied
into `references/`; checkout-only links become plain text. Project mode uses these
directories under the selected project. For Claude Code the installer also registers the session hook (Codex gets none), and
`--uninstall` removes that registration; see the current
[integration limitation](session-push.md#installation-boundary).

Earlier versions installed the skill as `ship`; Claude Code now reserves that name. The installer
deletes no skill directory: if it finds a `ship` entry in the target directory it prints its path, and you can
remove it yourself when FlowCrew installed it. Restart Claude Code after installing.

Invoke `/fc-ship` in Claude Code or `$fc-ship` in Codex. The [fc-ship procedure](../skills/fc-ship.md)
writes the brief with you, runs setup, shows a short summary and the path of the saved brief, waits for your confirmation,
then starts the admitted run id. `/fc-status` or `$fc-status` displays store/run status.
