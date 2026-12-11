---
name: fc-ship
description: Turn the current conversation into a self-contained FlowCrew brief, prepare a run, get explicit confirmation, and start that run. Use when the user asks to hand off or ship work to FlowCrew.
---
<!-- flowcrew-skill-revision: 77 -->

# Ship a conversation to FlowCrew

Use `/fc-ship` in Claude Code or `$fc-ship` in Codex. The run never sees this conversation, only
the saved brief. Detailed facts live in the bundled [brief contract](../guide/brief-contract.md),
[CLI](../guide/cli.md) and [operations](../guide/operations.md).
`flowcrew` must be installed ([getting started](../guide/getting-started.md)); installing
skills alone does not install the command.

## Author with the user

Inspect the selected project and original evidence. `flowcrew status` lists runs across
projects in the selected store ([storage](../guide/configuration.md#storage-and-runtime)).
Use `flowcrew status <run-id>` to identify prior work by source project and brief digest,
and `flowcrew status <run-id> --brief` to read its stored brief before land.
Carry useful prior evidence into declared inputs: project files are under the store's
`work/<run-id>/project/` before land, then declared outputs under
`deliveries/<run-id>/project/`. Explain unknown state.

Write the brief for the [round loop](../guide/brief-contract.md#rounds-and-delivery): the required commands alone decide whether the work passes, so at least one must fail before the work and pass only when the goal is met. Add `review: true` only when the user asks for a model review. See [runtime pin and restart](../guide/operations.md#runtime-pin-and-restart) for upgrade compatibility.

Save the brief using the [brief location convention](../guide/getting-started.md#prepare-a-run). Use the user's existing brief location when known; otherwise ask where they keep briefs. See [preparation](../guide/operations.md#preparation-and-command-evidence) for copied bytes and source Git handling.
Use the [brief contract](../guide/brief-contract.md), including its authoring principles,
research guidance when applicable, and evidence policy.
Declare `runDurationMs` when failed checks should retry by themselves; without it each failed check pauses the run.
It stops author and review sessions, not the check: the last tree is checked to completion, so a run can end later than
the limit by up to that check's duration.
A failing round that changes nothing pauses it either way, even after an earlier pass; with no required command, so does
a session without a final answer. Every delivery, `land` included, takes the last tree that passed, otherwise the current one.
For time-budgeted optimisation also mark every improving result `continue: true`, and make the check fail for a
candidate that is not better than the one it replaces.

## Prepare, show and confirm

From the project directory, run `flowcrew setup <brief> --template research` when the brief compares
candidates under a declared evaluator and defines result labels. For other briefs, run
`flowcrew setup <brief> --template engineering`.

`<brief>` is the saved file's path. Optional `--project <dir>`, `--backend codex|claude`,
`--config <file>` and `--requester <session>` belong to setup (inside Claude Code or Codex, setup binds the run to the calling session by default; `--requester` overrides it, and a shell that names both sessions binds neither)
([defaults](../guide/cli.md#setup-and-start)). Setup admits a run and prints `run`; it
creates a runtime pin and project copy but runs no provider or declared command.
Correct refusals and show any retired-key advisory from stderr. Setup success does not
establish command feasibility or validation success.

Show the user the exact saved brief, setup's complete result including its `template` line and direct exit code, and
`flowcrew start <run-id>` using the returned `run`. Explain the host rights and process
closure described by the boundary text in setup's result.
Ask for a **new explicit confirmation of that run, brief digest, source and recorded options**.
The original ship request or approval of unseen text is insufficient. Wait for the answer.
If the brief, source or options need changing, cancel and land the unstarted record, then
repeat setup, display and confirmation for a new run.

## Start and follow the run

After confirmation, launch exactly the admitted record:

```bash
flowcrew start <run-id>
```

`<run-id>` is setup's returned `run`; start takes no brief file or setup options.
Report the operation result and retain the run id beside the brief. On an unknown outcome
follow the [exit-code rules](../guide/cli.md#exits-and-storage).
For requester binding see [session integration](../guide/session-push.md).

[CLI controls](../guide/cli.md#read-and-steer) cover status, guidance, cancel and resume;
[operations](../guide/operations.md#inspect-guide-and-stop) covers guidance delivery,
and [restart](../guide/operations.md#runtime-pin-and-restart) covers recovery. To change the workflow, prepare a new run with retained outputs declared as inputs.

## Human wrap-up

Judge each criterion and limitation against the deliverables, command evidence and any review
findings (`flowcrew status <run-id>`, including `delivery`, `advisoryFindings` and `stages[].summary`). `authorResult`
is the author's own claim. A status label, model summary or zero CLI exit alone does not establish acceptance.

If the user accepts a criterion as unmet, follow the [human acceptance procedure](../guide/operations.md#preserve-and-reclaim), recording only the criteria and reasons the user approved.

Land deletes raw evidence, including stored brief bytes, so preserve anything still needed
beyond declared outputs first. Once the user has accepted the result and deletion is
authorized (terminal status alone does not authorize it), run `flowcrew land <run-id>`.
For delivery contents, patch selection and applying results, see [preservation](../guide/operations.md#preserve-and-reclaim).
