<p align="center"><b>FlowCrew</b></p>

<h1 align="center">Give it a destination.<br>Not a flight plan.</h1>

<p align="center">Run your AI agents like a long-haul flight crew: they plan the route, reroute, and cross-check, for days if needed, with every move on the recorder.</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/cuibuaa/flow-crew/main/assets/flowcrew-engineering.svg" align="top" width="49%" alt="Engineering: the crew's track goes around a storm, circles once after a check says try again, and lines up with the runway next to a board of three ticked checks marked Done. No route is drawn ahead.">
  <img src="https://raw.githubusercontent.com/cuibuaa/flow-crew/main/assets/flowcrew-research.svg" align="top" width="49%" alt="Research: past the edge of the known map, marked Today's best, the crew plants flags on two new islands, turns back from dead ends, and crosses the coast of new land. A snowflake marks the compass that measures, labelled Judge frozen.">
</p>

<p align="center"><b>Stay in your flow. Let the crew fly.</b></p>

<p align="center"><a href="#take-off">Take off</a> · <a href="#watching-a-run-the-dashboard">What you see</a> · <a href="#the-destination-is-a-brief">Write a brief</a> · <a href="#how-the-crew-flies">How it flies</a> · <a href="#why-trust-the-landing">Why trust it</a></p>

<p align="center"><b>FlowCrew runs Claude Code or Codex on long coding and research tasks, for hours or days, while you get on with your own work.</b></p>

<p align="center"><b>Left, engineering:</b> land on the runway, every required check run by the engine and passing.<br><b>Right, research:</b> find new land, a result that beats today's best on a frozen evaluator, or a record that nothing did.</p>

---

Run directly, a long task needs a babysitter: someone keeps the session going, pushes the agent on when it stops, and checks its claim that it is done.
FlowCrew starts the agent from a written goal, runs your checks itself, normally starts a fresh session on what failed until they pass or the time you gave runs out, asks you when it cannot retry by itself, and records every step.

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

   A coding agent installing it for a user runs both commands too: a local or temporary install loses the skills, and with them the confirmation before a run and the wrap-up after it.

   For Claude Code this also installs the `flowcrew@flowcrew` plugin. After upgrading FlowCrew, rerun the installer and start a new session; from 0.12.4 or earlier, [remove the old hooks](https://github.com/cuibuaa/flow-crew/blob/main/guide/session-push.md#upgrading-from-the-settings-based-installer) first. [Installation details](https://github.com/cuibuaa/flow-crew/blob/main/guide/getting-started.md).
2. In Claude Code or Codex, describe where you want to end up and type `/fc-ship` (Claude Code) or `$fc-ship` (Codex). It writes the brief with you, checks it, shows you a short summary with the path of the saved brief, and asks whether to start. Right after the run starts, the session gives you the link to the [dashboard](#watching-a-run-the-dashboard).
3. Go back to your own work. **FlowCrew comes back to you; you don't watch the run.** When the run ends, FlowCrew normally wakes the session that launched it ([delivery outcome](https://github.com/cuibuaa/flow-crew/blob/main/guide/session-push.md#delivery-outcome)), and that session [wraps up](https://github.com/cuibuaa/flow-crew/blob/main/skills/fc-ship.md#wrap-up). If the run ended by itself with your checks passing, it applies the patch to your project without committing it, runs the checks again there and tells you what changed; it lands the run once they pass there too. Otherwise, also for a run you cancelled, or if a step there fails, it explains why, offers options with a recommendation and waits for your answer. For the header example below, the session says something like:

   ```text
   FlowCrew finished "Reject newlines in header values" in 2 rounds (6 min).
   npm test passed in the run and again here.
   Applied, staged and not committed: src/headers.js (git diff --cached shows it).
   The run is landed. Look over the diff before you commit.
   ```

   **Away from your desk?** The same result can reach you:
   - **The Claude app on your phone.** In Claude Code, run `/config` once, turn on **Enable Remote Control for all sessions** and allow the app's notifications. The woken session then [sends a push](https://github.com/cuibuaa/flow-crew/blob/main/guide/session-push.md#phone-push) with the result, and you can answer it from your phone.
   - **ntfy, Telegram or any other service.** Set a [notification command](https://github.com/cuibuaa/flow-crew/blob/main/guide/session-push.md#notification-command). FlowCrew runs it with one JSON event when a run ends or needs you; the sample script sends:

     ```text
     Reject newlines in header values
     complete, check: passed
     Check the result before you accept it.
     ```

   Check in any time with `/fc-status` (Codex `$fc-status`), which also gives you the [dashboard](#watching-a-run-the-dashboard) link again. To steer or stop a run, ask the session that launched it.

> [!WARNING]
> **Everything a run starts uses your OS account's ordinary rights.** FlowCrew keeps work in a separate project copy and records evidence, but it does not confine files, credentials, network or other processes. Read the [full execution boundary](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#platform-boundaries) before you approve a run.

## Watching a run: the dashboard

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/cuibuaa/flow-crew/main/assets/dashboard-dark.png">
  <img src="https://raw.githubusercontent.com/cuibuaa/flow-crew/main/assets/dashboard-light.png" width="100%" alt="The FlowCrew dashboard with three runs: one needs you after a failed check and shows the command that reopens its session, one is being reviewed after its check passed, and one has finished and lists the files it changed.">
</picture>

Right after a run starts, the session that launched it gives you the dashboard link in its launch report, normally **http://127.0.0.1:8795**. Open it in a browser to see how your runs stand and which need you. It opens on this computer only, and no browser opens by itself. The session starts the dashboard if none serves your store and reuses it if one does, so sessions normally share one; `/fc-status` (Codex `$fc-status`) gives you the link again. You can also run [`flowcrew monitor`](https://github.com/cuibuaa/flow-crew/blob/main/guide/cli.md#read-and-steer) yourself; Ctrl-C stops one you started that way. Other computers cannot reach it unless you start it with `--host`, which adds no password.

Runs are grouped into **Needs you**, **Running** and **Ended, newest first**. Each card says in plain words how the run stands, what the check and the review found, how long it took and the tokens it used; an ended run also lists its changed files. A run that needs you shows what is asked and, if a session is bound to it, a command that reopens that session (with Remote Control, also a link for your phone). The page is **read-only**. [More on the dashboard](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#inspect-guide-and-stop).

## The destination is a brief

A brief says what "arrived" looks like. It never says how to get there. It settles three things: what done means (criteria in plain sentences), what must not change (tests, evaluators or data marked frozen), and which checks decide whether the work passes (commands such as your test suite, which the engine runs itself after every round). It also names the files the run must produce.

`/fc-ship` turns your conversation into a brief. Say you have added a test that fails today, and ask: "reject header values that contain newlines, and keep every test passing". `/fc-ship` drafts a brief with that as its criterion, `src` as its output, the `tests` folder frozen and `npm test` as a required command: it fails now and passes only when the job is done.

A research brief works the same way: freeze the evaluator, and name the possible results, such as "a candidate beat today's best" and "nothing beat it; every attempt is recorded". Two runnable [research example briefs](https://github.com/cuibuaa/flow-crew/blob/main/examples/README.md#research-briefs) show both outcomes. For the exact format, read the [brief contract](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md) and the [minimal example](https://github.com/cuibuaa/flow-crew/blob/main/examples/README.md#check-a-brief).

## How the crew flies

```mermaid
flowchart LR
  B[Brief: the destination] --> W[Crew works: a fresh session]
  W --> G{Your checks}
  G -- fails, time left --> W
  G -- passes, or time is up --> D[Result + recorder]
  G -. fails with nothing changed, or no time limit .-> H[Holding: pause and ask you]
  H -- you resume --> W
```

| On a flight deck | In FlowCrew |
| --- | --- |
| No flight plan from the passenger | The brief states the destination. The [brief contract](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#rounds-and-delivery) defines the rounds. |
| Pilot flying | Your existing agent CLIs, Codex or Claude Code, do the work. |
| Pilot monitoring | The engine runs your required commands after every round, and their exit codes alone decide. Nobody grades their own work. |
| Go-around | With a run time limit, a failed check normally starts a fresh session that is given that failure ([how a run ends](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#rounds-and-delivery)). |
| Frozen instruments | Frozen tests, evaluators and data are checked against their original bytes at the end of every attempt. Changes are normally put back, and the evidence is kept ([platform boundaries](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#platform-boundaries)). |
| Holding pattern | When the run cannot retry by itself, for example without a run time limit, it keeps its work and asks you. |

## Why not just resume the session?

For long work that should keep improving until time is up, the usual way is to keep one session going and keep telling the agent to continue. FlowCrew instead starts a fresh session each round and runs your checks itself ([how a brief asks to keep improving](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#keep-improving)). With the same Codex model and time limit on 51 tasks from SWE-bench Verified and AlgoTune:

**Same results with 45 % fewer input tokens.**

Over the 51 tasks, resuming used 333.3 M input tokens and FlowCrew 184.5 M, cached input included, for the same results within noise: a fresh session does not carry the whole earlier conversation forward.

<details>
<summary>Per-benchmark numbers and limits</summary>

| | Resume the session | FlowCrew |
| --- | --- | --- |
| [AlgoTune](bench/minimal-loop-algotune/README.md), 11 speed-up tasks: speed of the delivered code | 1× | 0.95× (95 % CI 0.78×–1.17×), within noise |
| AlgoTune: input / output tokens | 116.2 M / 0.67 M | 58.5 M / 0.68 M |
| [SWE-bench Verified](bench/minimal-loop-swebench/README.md), 12 bug fixes: fixes passing hidden tests | 6 of 12 | 5 of 12, within noise |
| SWE-bench, 12: input / output tokens | 75.1 M / 0.51 M | 33.8 M / 0.41 M |
| [SWE-bench Verified with the issue's tests visible](bench/minimal-loop-swebench/README.md#with-the-issues-tests-visible-28-more-bug-fixes), 28 bug fixes | 19 of 28 | 19 of 28 |
| SWE-bench, 28: input / output tokens | 142.0 M / 1.08 M | 92.2 M / 0.86 M |

Input tokens per benchmark were 0.45× to 0.65× of resuming. Uncached input, resume and FlowCrew: AlgoTune 2.06 M and 1.44 M; SWE-bench 12, 1.6 M and 2.1 M; SWE-bench 28, 3.3 M and 4.0 M (both SWE-bench pairs are total minus cached). Of the 51 FlowCrew deliveries, 47 passed the check FlowCrew runs and 4 did not: two test runners never started, and two runs were stopped by the benchmark's time limit.

In these runs the agent almost never stopped with its check failing, so they measure the cost of fresh sessions, not the gain from retrying after a failed check. Method, per-task numbers and limits are in the benchmark notes linked in the table.

</details>

## Permissions the agents run with

Provider approval prompts are disabled. Setup may read native model and effort defaults; invocation rules, hooks and other settings are isolated. See [configuration](https://github.com/cuibuaa/flow-crew/blob/main/guide/configuration.md#precedence-and-adapters).

## Cost and what limits a run

FlowCrew has no billing of its own: every model call goes through your own Codex or Claude Code CLI and its login, so it counts against that subscription or API account.
There is no cap on spend or tokens, and FlowCrew cannot predict what a run will cost.
A brief's `runDurationMs` limits the time for author and review sessions, not a check that is running ([rounds and delivery](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#rounds-and-delivery)).
Command timing and attention notices follow the [command rules](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#inputs-outputs-and-validation).
A run's token counts are in its status and on the dashboard; when Claude Code reports a dollar cost, status records that too.

## Stopping a run and getting results back

To stop a run, or resume one the crew paused, ask the session that launched it. A cancelled run normally still leaves a delivery, and the launching session asks you before applying any of it ([stopping a run](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#inspect-guide-and-stop)). How completely a stop ends the run's processes depends on your system ([platform boundaries](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#platform-boundaries)). Effects outside the machine, such as remote jobs, are yours to clean up.

The agent works in the run's own project copy, and FlowCrew itself never writes to your repository. An ended run normally leaves a delivery with the change as a patch. [Take off](#take-off) says when the launching session applies it. To apply it yourself, for example after a run no session was told about, `/fc-status` gives the patch path and [the delivery](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#the-delivery) the command. Landing frees the run's copy, checkpoints and evidence and keeps the delivery. See [held space](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#held-space-of-ended-runs) and [restart and closure](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#runtime-pin-and-restart).

## Why trust the landing?

- **The checks decide.** The engine runs your required commands itself, and a passed delivery means each exited 0 on that tree. No model takes part. A check that already passes before the work proves nothing, so declare one that tests the [outcome](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#rounds-and-delivery).
- **The instruments are frozen** by detection and restore, not by a lock: see [platform boundaries](https://github.com/cuibuaa/flow-crew/blob/main/guide/operations.md#platform-boundaries).
- **A second opinion when you ask.** A brief can declare a [review](https://github.com/cuibuaa/flow-crew/blob/main/guide/brief-contract.md#review). It reports what it found and never decides pass or fail; any change a reviewer makes to the project is discarded.
- **The recorder keeps everything.** Command output, model answers and file history stay in a private Git repository for each run until you land it. Run events stay in SQLite.
- **Trust, then read.** A passed delivery means its declared checks passed; read the actual work and evidence before accepting it. Skills are instructions to the coding agent, whose compliance the engine cannot guarantee.

## Runs on

- Linux and macOS (both run in CI) with Node.js 22.22.2 or later, Git, Python 3 and rsync.
- systemd is optional. Containers are not certified.
- Agents: your existing Codex and/or Claude Code CLIs, with their own logins. Codex runs every role by default. Each role (`work`, which writes, and `review`, which reviews when a brief asks) can run on its own backend. To write on Codex and review on Claude, each with its own default model, save this as `~/.config/flowcrew/runtime.json` (or under `$XDG_CONFIG_HOME/flowcrew/`; see [configuration](https://github.com/cuibuaa/flow-crew/blob/main/guide/configuration.md#effective-configuration) for precedence):

  ```json
  {
    "roles": [
      { "id": "work", "description": "work role", "backend": "codex", "model": "default", "effort": "default" },
      { "id": "review", "description": "review role", "backend": "claude", "model": "default", "effort": "default" }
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
