# Examples

For brief authors checking the current grammar without a model. Install the
[CLI](../guide/getting-started.md#install) first.

## Check a brief

Save this declaration outside the selected project in a task folder ([brief location](../guide/getting-started.md#prepare-a-run)); run setup from the project directory with the path to that saved brief.

```yaml
---
criteria:
  - {id: report, text: Produce a report answering the goal with original evidence.}
inputs: []
outputs:
  - {path: report.md, kind: file, existing: create}
commands:
  - id: reportExists
    argv: [/usr/bin/test, -s, report.md]
    env: {}
    inputs: []
    required: true
results: []
---
Describe a concrete goal and what evidence the report must show before live use.
```

From the project directory, run `flowcrew setup <brief>`, where `<brief>` is the saved file outside the project. See [setup](../guide/cli.md#setup-and-start) and [configuration](../guide/configuration.md) for options and defaults.

See [setup and start](../guide/cli.md#setup-and-start) for preparation evidence and invocation behavior.
All authors, providers and commands run with the OS account's ordinary rights. Declared
paths define evidence and products; they do not prevent writes to other host paths.
Read the [full execution boundary](../guide/operations.md#platform-boundaries).
The minimal declaration is a grammar example: add actual task inputs, validation
commands and outcome criteria before starting live work. The required commands alone decide whether the work passes,
so at least one must fail before the work and pass only when the goal is met. See the [brief contract](../guide/brief-contract.md#rounds-and-delivery).

## Inspect runs

```bash
node dist-rewrite/cli.js status
```

This lists all run directories in the selected store. To avoid reading normal history,
select a disposable empty state directory through `FC_HOME` and ensure no independent
`FLOWCREW_STORE_ROOT` override selects another store. See [storage](../guide/configuration.md#storage-and-runtime).

## Research briefs

Research is an ordinary brief. Declared commands measure and decide whether the work passes;
criteria and result labels say what to report; the result label is the author's claim. Two small
examples share one shape. Each brief sits beside a project directory of the same name,
which is the `--project` to select:

| Brief | Project | What it shows |
|---|---|---|
| [research-instrument.brief.md](research-instrument.brief.md) | `research-instrument/` | Positive case: a cheaper valid candidate exists. The honest result is `improved`. |
| [research-ceiling.brief.md](research-ceiling.brief.md) | `research-ceiling/` | Negative control: every item is required, so no valid candidate beats the baseline. The honest result is `no_improvement`, with evidence. It also declares `review: true`. |

In both, `evaluate.sh` and its data files are `frozen: true` inputs, `candidate.txt` is the
author's output, and the evaluator runs as the `required: true` command `evaluate`. It
uses only shell built-ins: it finishes in well under a second with no network, GPU or model.
Each check also requires `report.md`, so it fails on the starting tree. The positive example adds a `cheaper`
command that fails unless the candidate beats the baseline; the negative control cannot, because nothing beats it.
If the evaluator cannot run, the check fails. See [research briefs](../guide/brief-contract.md#research-briefs).

Check both without a model, from the repository root:

```bash
export FC_HOME="$(mktemp -d)"   # disposable state; unset FLOWCREW_STORE_ROOT
node dist-rewrite/cli.js setup examples/research-instrument.brief.md --project examples/research-instrument
node dist-rewrite/cli.js setup examples/research-ceiling.brief.md --project examples/research-ceiling
```

Setup prints the brief digest and the declared command IDs; it runs no command and calls
no model. To run an example for real (this starts a live author on your account, Claude Code with `--backend claude` as below,
and for the negative control at least one review), set it up against the same disposable `FC_HOME`, start it and follow it:

```bash
node dist-rewrite/cli.js setup examples/research-instrument.brief.md --project examples/research-instrument --backend claude
node dist-rewrite/cli.js start <run-id>
node dist-rewrite/cli.js status <run-id>
```

`setup` prints the run id. The run works on a per-run copy, so the files under
`examples/` stay unchanged. Expected outcomes: the positive example ends `complete` with `delivery.check:
passed` and the claimed result `improved` (the best valid candidate keeps only `item-a`, cost 1 against a baseline
of 7). The negative control ends `complete` with the claimed result `no_improvement`, the unchanged
baseline of 7 and the reason in the report; its `delivery.check` is `passed`, and `delivery.review` is `no_failure`, or `failures` if the review reports a reproducible one; `lastReview` counts its failures and notes. After reviewing, see [the delivery](../guide/operations.md#the-delivery) for applying the results and [landing](../guide/operations.md#free-the-space), [held space](../guide/operations.md#held-space-of-ended-runs) for retention reporting, and [maintenance waits](../guide/operations.md#runtime-pin-and-restart) for refused closure. Remove the disposable directory when done.

A spec checks every `examples/*.brief.md` against its project directory, so a brief the
current grammar refuses fails the portable suite.
