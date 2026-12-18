---
name: fc-ship
description: Turn the current conversation into a self-contained FlowCrew brief, prepare a run, get explicit confirmation, and start that run. Use when the user asks to hand off or ship work to FlowCrew.
---
<!-- flowcrew-skill-revision: 85 -->

# Ship a conversation to FlowCrew

Use `/fc-ship` in Claude Code or `$fc-ship` in Codex. The run never sees this conversation, only
the saved brief. Detailed facts live in the bundled [brief contract](../guide/brief-contract.md),
[CLI](../guide/cli.md) and [operations](../guide/operations.md).
`flowcrew` must be installed ([getting started](../guide/getting-started.md)); installing
skills alone does not install the command.

Messages to the user contain no HTML tags. For a run's state, point the user to `/fc-status` (Codex `$fc-status`) or the dashboard, not to a command that prints JSON.

## Author with the user

Inspect the selected project and original evidence. `flowcrew status` lists runs across
projects in the selected store ([storage](../guide/configuration.md#storage-and-runtime)).
Use `flowcrew status <run-id>` to identify prior work by source project and brief digest,
and `flowcrew status <run-id> --brief` to read its stored brief before land.
Carry useful prior evidence into declared inputs: an ended run's
status gives its patch and declared outputs under `deliveryPaths`; a run that has not ended has its files
under the store's `work/<run-id>/project/`. Explain unknown state.

Write the brief for the [round loop](../guide/brief-contract.md#rounds-and-delivery): the required commands alone decide whether the work passes, so at least one must fail before the work and pass only when the goal is met. Run it on the current code to see it fail; do not write a fix of your own to prove it can pass. Add `review: true` only when the user asks for a model review, and then declare `runDurationMs`: a later review checks the fixes until one finds no failure. See [runtime pin and restart](../guide/operations.md#runtime-pin-and-restart) for upgrade compatibility.

Save the brief using the [brief location convention](../guide/getting-started.md#prepare-a-run). Use the user's existing brief location when known; otherwise ask where they keep briefs. See [preparation](../guide/operations.md#preparation-and-command-evidence) for copied bytes and source Git handling.
Use the [brief contract](../guide/brief-contract.md), including its authoring principles,
research guidance when applicable, and evidence policy.
Declare `runDurationMs` when failed checks should retry by themselves; without it each failed check pauses the run.
It stops author and review sessions, not the check: the last tree is checked to completion, so a run can end later than
the limit by up to that check's duration.
Every delivery, `land` included, takes the last tree that passed, otherwise the current one.
For time-budgeted optimisation also mark every improving result `continue: true`, and make the check fail for a
candidate that is not better than the one it replaces.

## Prepare and confirm

From the project directory, run `flowcrew setup <brief> --template research` when the brief compares
candidates under a declared evaluator and defines result labels. For other briefs, run
`flowcrew setup <brief> --template engineering`.

`<brief>` is the saved file's path. Optional `--project <dir>`, `--backend codex|claude`,
`--config <file>` and `--requester <session>` belong to setup (inside Claude Code or Codex, setup binds the run to the calling session by default; `--requester` overrides it, and a shell that names both sessions binds neither)
([defaults](../guide/cli.md#setup-and-start)). Setup admits a run and prints `run`; it
creates a runtime pin and project copy but runs no provider or declared command.
Correct refusals. Setup success does not
establish command feasibility or validation success.

Show the user a summary of at most about 15 lines: what will be done, including that a passing result will be applied here, uncommitted ([wrap up](#wrap-up));
the paths the run may change; the check commands; review on or off; the time limit; and the path of the saved brief.
Add one line for each finding that needs the user's decision. Do not paste the brief, setup's output or your test run of the checks.
Ask only whether to start, not whether to apply the result, and wait for the answer, even when the frontend also asks the user to approve each command; the original ship request is not a confirmation.
If the brief, source or options need changing, cancel and land the unstarted record, then
repeat setup and confirmation for a new run.

## Start and follow the run

After confirmation, launch exactly the admitted record:

```bash
flowcrew start <run-id>
```

`<run-id>` is setup's returned `run`; start takes no brief file or setup options.
Once it has started, run `flowcrew monitor --background`, which starts the dashboard or finds the one already serving this store and leaves it running.
Report the operation result with the URL from its `FlowCrew monitor:` line (it opens on this computer only), and retain the run id beside the brief. On an unknown outcome
follow the [exit-code rules](../guide/cli.md#exits-and-storage).
In Claude Code with the `flowcrew` plugin active, its hook brings a bound run's message to this session, even one opened before the plugin was installed: do not poll or watch the run ([session integration](../guide/session-push.md)).

[CLI controls](../guide/cli.md#read-and-steer) cover status, guidance, cancel and resume;
[operations](../guide/operations.md#inspect-guide-and-stop) covers guidance delivery,
and [restart](../guide/operations.md#runtime-pin-and-restart) covers recovery. To change the workflow, prepare a new run with retained outputs declared as inputs.

## Wrap up

A `FlowCrew <run-id>: …` message says that a run this session started ended or needs the user. Handle several one at a time, in the order they arrived.

When `delivery.check` in `flowcrew status <run-id>` is `passed` and `status` is not `cancelled`:

1. Skip this step when the patch is empty. In the source project, run `git apply --3way <patch>`, or `git apply <patch>` when it is not in a Git repository, and do not commit. If Git reports `does not match index` or `does not exist in index`, `git add` those files and repeat. Resolve conflicts, then `git add` the resolved files so that the next patch can apply.
2. Run the brief's required commands there (`flowcrew status <run-id> --brief` prints the brief).
3. Tell the user the changed files (in Git they are staged, not committed; `git diff --cached` shows them), the check results, any conflicts and how you resolved them, the elapsed time, the number of rounds (the work stage's `attempts`), the tokens, what to check before accepting and, when there is one, the `reviews` file.
4. If the commands passed, run `flowcrew land <run-id>`.

Otherwise, and when a step above fails, explain the situation from status, give the options with their consequences and your recommendation, and wait for the user, who may want to discuss first. If the user accepts a criterion as unmet, follow the [human acceptance procedure](../guide/operations.md#human-acceptance).

End with the result. Ask a question only when something needs the user's decision; never offer to commit.

When a run's message started the turn, send one phone push before your final message: the title, check result and changed files, or the question for the user. In Claude Code the tool is `PushNotification`; if it is not in your tool list, load it with `ToolSearch`. If its result says the push was not sent, say so in the final message with the reason it gives and what the user can do ([Phone push](../guide/session-push.md#phone-push)).
