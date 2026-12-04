# Agent protocol

For contributors implementing model input and typed answers. The
receiving schemas and core admission own executable facts; prose is guidance.
[Brief contract](brief-contract.md) is the author-facing declaration.

## Dispatch

Invocations use `work` or `gate` purpose in the [fixed workflow](brief-contract.md). Work and repair carry an outcome instruction; the reviewer judges the whole brief under its role text. The engine supplies the stage, complete brief and authenticated evidence. All calls use the same project copy and [execution boundary](operations.md#platform-boundaries).

Work, repair and author continuations may receive queued text guidance; independent gates do not. See [guidance delivery](operations.md#inspect-guide-and-stop) for ordering and receipt consumption.

Provider tool-start, tool-end, message and turn-end events feed provisional activity separately from authenticated final answers. See [live activity](operations.md#inspect-guide-and-stop) for progress and quiet notices.

## Answers and gate verdicts

The generated schema is authoritative. Answers carry `kind` and `answer`:

- Work: `status` (`delivered`, `blocked`, `environment_gap`), `summary`, `caveats`,
  `remainingWork` and nullable `blocks`.
- Gate: `outcome` (`accepted`, `accepted_blocked`, `rejected_repairable`,
  `rejected_irreparable`), `reason`, full criterion map, `findings`, `remainingWork`,
  context-permitted `result`.

Each criterion has pass/fail evidence. Findings have IDs, literal paths, reasons,
criterion IDs and class `criterion_unmet`, `regression` or `advisory`, with optional
command evidence. Every failing criterion and every `criterion_unmet` or `regression`
finding requires `briefQuote`: the complete violated sentence copied verbatim from the
brief. The receiving schema checks substring membership in the engine-owned brief body,
title or one criterion text, collapsing whitespace and trimming edges while preserving
case and punctuation. It does not split sentences or enforce sentence boundaries; the
gate is responsible for copying the whole sentence and judging whether it applies.
Quotes cannot span separate declarations. Passing criteria and advisory findings omit
`briefQuote` in new answers.

Both `accepted` and `accepted_blocked` refuse any `fail` criterion or `criterion_unmet`
or `regression` finding. Advisory findings are allowed with acceptance and do not create
another repair/routing channel.

A `rejected_repairable` answer must list at least one `criterion_unmet` or `regression`
finding; an answer with none is refused at receipt, naming that rule, and the gate answers again.

**Repair input.** The repair stage receives only the blocking findings (`criterion_unmet`,
`regression`) of the latest rejection, with their text; every criterion's status with the
reviewer's account of what it ran and saw; and the absolute path of that review's files. It does
not receive advisories or the review's overall reason. It is asked to fix the blocking findings at
their cause and keep the passing criteria passing.

**Re-review input.** A gate that reviews again also receives the change since the tree that same
gate stage last reviewed, whatever that review decided (`since-review.patch` in its workspace,
including changes to declared outputs outside the working copy), and that review's blocking
findings as claims to recheck, not as established facts. The whole change from the base is still
under review. The first review of a run is unchanged.
`accepted_blocked` requires brief `allowBlocked`. A final accepting gate must select a
declared result if finite result labels exist; their text/IDs are opaque to code.

Required command and output obligations still constrain completion. No model-authored
verdict can turn a nonzero required command or unpreserved delivery into success.
See [required commands](brief-contract.md#required-commands-that-already-fail-on-the-base) for passing evidence and historical receipt basis.
Author gaps remain evidence for review, not permission to waive a criterion.

A settled, authenticated gate answer keeps the validity it had at settlement. Routing
consumes that recorded disposition without applying today's answer grammar again. Old
stored answers without `briefQuote`, including acceptances the current schema would
refuse, remain readable and keep routing. The stored-answer reader deliberately uses a
looser structural grammar: optional `briefQuote` metadata is readable even on passing
criteria and advisory findings. It preserves historical records, including old answers
without quotes, without retroactively imposing today's field or verdict restrictions.
This reader does not admit new answers; answers awaiting settlement use the current
receiving schema. Authentication and transition consistency still apply.

## Scope

Input/output declarations define content obligations and evidence, while the OS account supplies filesystem permissions. Frozen-input checks and checkpoints persist across attempts; they do not prevent host writes. See the [execution boundary](operations.md#platform-boundaries) and [controls](cli.md#read-and-steer).

Pauses and retained continuation follow the [holding pattern](operations.md#inspect-guide-and-stop); restart behavior is owned by [runtime pin and restart](operations.md#runtime-pin-and-restart).

## Command evidence

A command carries exact operator argv/env, declared input IDs and required status.
Receipts record content/context identity, streams, full content generations/deltas and direct execution
outcome: complete with exit, unfinished with reason, or not started. Unfinished is not
zero. Command reservations retain unknown effects instead of silently replaying them.
Publication checks required command receipts on the delivered tree; see the [brief contract](brief-contract.md).
