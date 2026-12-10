<p align="center"><b>FlowCrew</b></p>

<h1 align="center">Give it a destination.<br>Not a flight plan.</h1>

<p align="center">Run your AI agents like a long-haul flight crew: they plan the route, reroute, and cross-check, for days if needed, with every move on the recorder.</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/cuibuaa/flow-crew/main/assets/flowcrew-engineering.svg" align="top" width="49%" alt="Engineering: the crew's track goes around a storm, circles once after a check says try again, and lines up with the runway next to a board of three ticked checks marked Done. No route is drawn ahead.">
  <img src="https://raw.githubusercontent.com/cuibuaa/flow-crew/main/assets/flowcrew-research.svg" align="top" width="49%" alt="Research: past the edge of the known map, marked Today's best, the crew plants flags on two new islands, turns back from dead ends, and crosses the coast of new land. A snowflake marks the compass that measures, labelled Judge frozen.">
</p>

<p align="center"><b>Stay in your flow. Let the crew fly.</b></p>

<p align="center"><a href="#take-off">Take off</a> · <a href="#the-destination-is-a-brief">Write a brief</a> · <a href="#how-the-crew-flies">How it flies</a> · <a href="#why-trust-the-landing">Why trust it</a></p>

<p align="center"><b>FlowCrew runs Claude Code or Codex on long coding and research tasks, for hours or days, while you get on with your own work.</b></p>

<p align="center"><b>Left, engineering:</b> land on the runway, every required check run by the engine and passing.<br><b>Right, research:</b> find new land, a result that beats today's best on a frozen evaluator, or a record that nothing did.</p>

---

Run directly, a long task needs a babysitter: someone keeps the session going, pushes the agent on when it stops, and checks its claim that it is done.
FlowCrew starts the agent from a written goal, runs your checks itself, starts a fresh session on what failed until they pass or the time you gave runs out, asks you when it has no time limit to retry within, and records every step.

<p align="center">
  <a href="https://github.com/cuibuaa/flow-crew/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.22.2-brightgreen.svg" alt="Node >= 22.22.2" />
  <img src="https://img.shields.io/npm/v/flowcrew?color=2563eb" alt="FlowCrew npm version" />
  <img src="https://img.shields.io/badge/default_backend-Codex-111827.svg" alt="Codex default backend" />
</p>

## Take off

1. **Install.** You need Node.js 22.22.2+, Git, Python 3 and rsync, plus an authenticated Codex CLI or Claude Code for live work:

   ```bash
   npm install -g flowcrew
   bash "$(npm root -g)/flowcrew/skills/install.sh"
   ```

   For Claude Code this also installs the `flowcrew@flowcrew` plugin, which carries the session hooks; the installer does not edit your Claude settings. Install globally because Claude Code loads the plugin from the package folder, and its hooks stop working when a temporary `npx` cache path disappears. Upgrading from 0.12.4 or earlier? [Remove the old hooks](https://github.com/cuibuaa/flow-crew/blob/main/guide/session-push.md#upgrading-from-the-settings-based-installer) first.

   [Installation details](https://github.com/cuibuaa/flow-crew/blob/main/guide/getting-started.md).
2. In Claude Code or Codex, describe where you want to end up and type `/fc-ship` (Claude Code) or `$fc-ship` (Codex). It writes the brief with you, checks it, and asks you to confirm the exact saved brief before anything starts.
3. Go back to your own work. Check in any time with `/fc-status` (Codex `$fc-status`), which can also open the dashboard. To steer, stop or keep the results, ask the session that launched the run.

> [!WARNING]
> **Everything a run starts uses your OS account's ordinary rights.** FlowCrew keeps work in a separate project copy and records evidence, but it does not confine files, credentials, network or other processes. Read the [full execution boundary](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#platform-boundaries) and approve the exact saved brief digest before you start.

## The destination is a brief

A brief says what "arrived" looks like. It never says how to get there. It settles three things: what done means (criteria in plain sentences), what must not change (tests, evaluators or data marked frozen), and which checks decide whether the work passes (commands such as your test suite, which the engine runs itself after every round). It also names the files the run must produce.

`/fc-ship` turns your conversation into a brief, checks it, and shows you the whole saved brief before anything starts. For example, say "reject header values that contain newlines, and keep every existing test passing". `/fc-ship` drafts a brief with that as its criterion, `src` as the output the run may change, the `tests` folder frozen and `npm test` as a required command. Setup records the run; `/fc-ship` shows its id, saved brief, digest, command ids and execution boundary, then waits for your yes before starting it. When the run ends, `/fc-status` shows how it ended (`complete` with its delivery label, or incomplete, failed or paused with the reason), and landing puts the new `src` in `deliveries/<run-id>/project/src`.

A research brief works the same way: freeze the evaluator, and name the possible results, such as "a candidate beat today's best" and "nothing beat it; every attempt is recorded". Two runnable [research example briefs](https://github.com/cuibuaa/flow-crew/blob/main/examples/README.md#research-briefs) show both outcomes. For the exact format, read the [brief contract](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md) and the [minimal example](https://github.com/cuibuaa/flow-crew/blob/main/examples/README.md#check-a-brief).

## How the crew flies

```mermaid
flowchart LR
  B[Brief: the destination] --> W[Crew works: a fresh session]
  W --> G{Your checks}
  G -- fails, time left --> W
  G -- passes --> D[Result + recorder]
  G -. fails, no time limit .-> H[Holding: pause and ask you]
  H -- resume --> W
```

| On a flight deck | In FlowCrew |
| --- | --- |
| No flight plan from the passenger | The brief states the destination. The [brief contract](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#rounds-and-delivery) defines the rounds; [operations](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#runtime-pin-and-restart) covers upgrades. |
| Pilot flying | Your existing agent CLIs, Codex or Claude Code, do the work. |
| Pilot monitoring | The engine runs your required commands after every round, and their exit codes alone decide. Nobody grades their own work. |
| Go-around | A failed check starts a fresh session that is given that failure. |
| Frozen instruments | Frozen tests, evaluators and data are checked against their original bytes at the end of every attempt. Changes are put back; if the original can't be proven back, the run stops and keeps the evidence. |
| Holding pattern | Without a run time limit, a failed check pauses the run and asks you, retaining its work. See [holding pattern](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#inspect-guide-and-stop). |

## Permissions the agents run with

Provider approval prompts are disabled. Setup may read native model and effort defaults; invocation rules, hooks and other settings are isolated. See [configuration](https://github.com/cuibuaa/flow-crew/blob/main/guide/configuration.md#precedence-and-adapters).

## Cost and what limits a run

FlowCrew has no billing of its own: every model call goes through your own Codex or Claude Code CLI and its login, so it counts against that subscription or API account.
There is no cap on spend or tokens, and FlowCrew cannot predict what a run will cost.
A brief's `runDurationMs` bounds the rounds in time; without it, a failed check pauses the run under the [holding pattern](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#inspect-guide-and-stop).
Command timing and attention notices follow the [command rules](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#inputs-outputs-and-validation).
Each call's token counts are recorded in the run's status and shown on the dashboard; when Claude Code reports a dollar cost, that is recorded too.

## Stopping a run and getting results back

To stop a run, or resume one the crew paused, ask the session that launched it. Cancel returns as soon as the stop is recorded, then closes every process an author or command started and reports any closure it could not yet confirm: on Linux with a systemd user session a cgroup guarantees this; elsewhere FlowCrew kills processes carrying FlowCrew's environment marker, and processes that clear their environment can escape. Effects outside the machine, such as remote jobs, are yours to clean up.
The agent works in the run's own project copy, not in your repository, and FlowCrew does not merge, commit or push to your repository.
The copy, its saved checkpoints and the evidence stay until you land the run. Checkpoints cover the files Git tracked at setup, new files your `.gitignore` does not exclude and the paths the brief declares, so declare ignored inputs, outputs or empty directories that need to survive; restoring never touches the copy's `.git` or other ignored files.
Landing preserves declared outputs (an output the run never produced is recorded as absent) and selected project changes, then reclaims the run's working bytes. See [preservation](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#preserve-and-reclaim) for the delivery layout, patch selection and applying results.

See [held space](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#held-space-of-ended-runs) for retained paths and [restart and closure](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#runtime-pin-and-restart) for maintenance waits.

## Watching a run: the dashboard

Ask `/fc-status` (Codex `$fc-status`) to open the dashboard; it gives you the URL, normally **http://127.0.0.1:8795**.

```text
Needs you             Running              Ended · 24h
Paused at run limit   Author using a tool   Completed run
Claude Code · abcd… — session bound; delivery unobserved
```

The page groups attention into **Needs you**, **Running** and **Ended** (the header counts endings in the last 24 hours).
Each run has one time track showing where time went and the current stage.
Expand a run to see tries, check and review results, saved checkpoints and why it stopped.
It shows each author's live tool activity and flags a tool or command with no observed progress for 10 minutes.
For bound Claude Code sessions, see [session binding and wake limits](https://github.com/cuibuaa/flow-crew/blob/main/guide/session-push.md). Codex users inspect runs with `$fc-status`.

When an ended run has something to check before accepting (a delivery that did not pass or was not verified, the author's own result claim, a declared review's findings), the dashboard and the message to your session show it as a short "To check before accepting" list.

The dashboard is **read-only**; act in the session that launched the run.
[Operations and controls](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#inspect-guide-and-stop).

## Why trust the landing?

- **The checks decide.** The engine runs your required commands itself, and a passed delivery means each exited 0 on that tree. No model takes part. A check that already passes before the work proves nothing, so declare one that tests the [outcome](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#rounds-and-delivery).
- **The instruments are frozen.** The engine compares frozen inputs with their original bytes at the end of every attempt and puts changed ones back. This is detection and restore, not a lock: see [platform boundaries](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#platform-boundaries).
- **A second opinion when you ask.** A brief can declare one [review](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#review). It reports what it found and never decides pass or fail; any change a reviewer makes to the project is discarded.
- **The recorder keeps everything.** Command output, model answers and file history stay in a private Git repository for each run until you land it. Run events stay in SQLite.
- **Trust, then read.** A passed delivery means its declared checks passed; read the actual work and evidence before accepting it. Skills are instructions to the coding agent, whose compliance the engine cannot guarantee.

## Runs on

- Linux and macOS (both run in CI) with Node.js 22.22.2 or later, Git, Python 3 and rsync.
- systemd is optional. Containers are not certified.
- Agents: your existing Codex and/or Claude Code CLIs, with their own logins. Codex runs every role by default. Each role (`work`, which writes, and `gate`, which reviews when a brief asks) can run on its own backend. To write on Codex and review on Claude, each with its own default model, save this as `~/.config/flowcrew/runtime.json` (or under `$XDG_CONFIG_HOME/flowcrew/`; see [configuration](https://github.com/cuibuaa/flow-crew/blob/main/guide/configuration.md#effective-configuration) for precedence):

  ```json
  {
    "roles": [
      { "id": "work", "description": "work role", "backend": "codex", "model": "default", "effort": "default" },
      { "id": "gate", "description": "gate role", "backend": "claude", "model": "default", "effort": "default" }
    ]
  }
  ```

## When not to use FlowCrew

- A small edit you would watch anyway: run your agent directly.
- You can't yet say what "arrived" looks like: settle that first. Nobody can land on a destination that hasn't been named.
- You need the answer in minutes: the crew is built for long trips, and cross-checking takes time.

## Learn more

[Getting started](https://github.com/cuibuaa/flow-crew/blob/main/guide/getting-started.md) · [Example briefs](https://github.com/cuibuaa/flow-crew/blob/main/examples/README.md) ·
[Brief contract](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md) · [CLI reference (for scripts and CI)](https://github.com/cuibuaa/flow-crew/blob/main/guide/cli.md) ·
[Configuration](https://github.com/cuibuaa/flow-crew/blob/main/guide/configuration.md) · [Design and guarantees](https://github.com/cuibuaa/flow-crew/blob/main/guide/architecture.md) · [Contributing](https://github.com/cuibuaa/flow-crew/blob/main/CONTRIBUTING.md)

## License

[MIT](https://github.com/cuibuaa/flow-crew/blob/main/LICENSE).

## Author

Single-maintainer project. FlowCrew Captain — LinkedIn: [Profile](https://www.linkedin.com/in/qian-cui/)
