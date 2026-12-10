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

Each criterion has pass/fail evidence. Findings have IDs, paths, reasons,
criterion IDs and class `criterion_unmet`, `regression` or `advisory`. No answer quotes the
brief: a blocking finding is judged on what the reviewer ran, not on a sentence it matched. Answers
settled before this change may carry `briefQuote` on failing criteria and findings; the stored-answer
reader below keeps them readable, and no engine step consumes the field.

**What can refuse an answer.** Receiving checks what the engine acts on: a work answer's `status`;
a gate's `outcome`, each criterion's `status`, that `findings` is a list whose entries each have a
`class`, and `result`. Unknown fields on the answer or on a criterion verdict are refused too.
Everything else is only reported: `reason`, evidence, `summary`, `caveats`, `remainingWork`,
`blocks` and every other finding field. The schema asks for their shape, and a value of that shape
(text, or a list of text) is kept exactly as sent: spelling is not checked and the engine opens no
reported path. Any other value, or a missing one, is neither converted nor read into. The parsed
answer says `(not sent as text)` in its place (`blocks` becomes `null`), and an unknown finding
field is left out of it. The saved answer bytes keep everything as received.

Both `accepted` and `accepted_blocked` refuse any `fail` criterion or `criterion_unmet`
or `regression` finding. Advisory findings are allowed with acceptance and do not create
another repair/routing channel.

A `rejected_repairable` answer must list at least one `criterion_unmet` or `regression`
finding; an answer with none is refused at receipt, naming that rule, and the gate answers again.

**Repair input.** The repair stage receives only the blocking findings (`criterion_unmet`,
`regression`) of the latest rejection, with their text; every criterion's status with the
reviewer's account of what it ran and saw; and the absolute path of that review's files. It does
not receive advisories or the review's overall reason. It is asked to resolve the blocking findings;
its stage instruction names that outcome.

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
stored answers, including acceptances the current schema would refuse and answers
that carry a retired `briefQuote`, remain readable and keep routing. The stored-answer
reader deliberately uses a looser structural grammar: optional `briefQuote` metadata is
readable on any criterion or finding. It preserves historical records without
retroactively imposing today's field or verdict restrictions.
This reader does not admit new answers; answers awaiting settlement use the current
receiving schema. Authentication and transition consistency still apply.

## Model-facing text

The gate role text, the answer-schema descriptions, repair's stage instruction and the engine's own prose in the gate's and
repair's input are written to one standard: who the model is and the outcome of its stage; facts it cannot know (what
happens to its writes, where its outputs go, which inputs it has); and the output contract the engine parses. Each
answer-schema field is described once, in one line, and a description is sent once on the wire however many outcomes share
the field.

## Scope

Input/output declarations define content obligations and evidence, while the OS account supplies filesystem permissions. Frozen-input checks and checkpoints persist across attempts; they do not prevent host writes. See the [execution boundary](operations.md#platform-boundaries) and [controls](cli.md#read-and-steer).

Pauses and retained continuation follow the [holding pattern](operations.md#inspect-guide-and-stop); restart behavior is owned by [runtime pin and restart](operations.md#runtime-pin-and-restart).

## Command evidence

A command carries exact operator argv/env, declared input IDs and required status.
Receipts record content/context identity, streams, full content generations/deltas and direct execution
outcome: complete with exit, unfinished with reason, or not started. Unfinished is not
zero. Command reservations retain unknown effects instead of silently replaying them.
Publication checks required command receipts on the delivered tree; see the [brief contract](brief-contract.md).
