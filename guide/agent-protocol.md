# Agent protocol

For contributors implementing model input and typed answers. The
receiving schemas and core admission own executable facts; prose is guidance.
[Brief contract](brief-contract.md) is the author-facing declaration.

## Dispatch

Invocations use `work` (author) or `gate` (review) purpose in the [round loop](brief-contract.md#rounds-and-delivery).
Every author invocation is a new session. The engine supplies the brief and, for a later round, only what the round
before it failed on. All calls use the same project copy and [execution boundary](operations.md#platform-boundaries).

The author's message holds, in order: the brief's title and body; its criteria, results, inputs, outputs and commands;
the remaining run time when `runDurationMs` is declared, saying that the check runs afterwards inside the same time when
the brief has a required command; the working copy and scratch paths; then at most one of

- **The previous check failed:** one line and one log file per required command, with exit state, stdout and stderr; or
- **The review reported a reproducible failure:** each reproducible finding's reason, command and output;

and any queued operator guidance. See [guidance delivery](operations.md#inspect-guide-and-stop) for ordering and
receipt consumption. Review invocations receive no guidance. Their message holds the brief and declarations, the working
copy, the results of the check they follow, and the change since the tree setup recorded.

Provider tool-start, tool-end, message and turn-end events feed provisional activity separately from authenticated final answers. See [live activity](operations.md#inspect-guide-and-stop) for progress and quiet notices.

## Answers

The generated schema is authoritative. Answers carry `kind` and `answer`:

- Work: `status` (`delivered`, `blocked`, `environment_gap`), `summary`, `caveats`,
  `remainingWork`, nullable `blocks`, and `result` when the brief declares result labels.
- Review: `summary` and `findings`, each `{reason, command, output}`. A finding is a reproducible failure when both
  `command` and `output` are non-empty.

No answer passes or fails anything. A work `status` is a report; the [check](brief-contract.md#rounds-and-delivery)
runs whatever it says. `result` is the author's claim. The one thing an answer selects is a further round: a claimed
result declared with `continue: true` after a passing check in a brief with `runDurationMs`, or a review finding that
can be reproduced.

An author session that ran and ends without a valid answer, or that the run limit stopped, still has its tree checked.
The provider adapters report `provider_unknown` when the provider reported a failure, or when its stream ended with no
terminal event before any message or tool call; for an author that parks the run. A stream that ends with no terminal
event after one is `invalid_answer`. Error text is never read.

**What can refuse an answer.** Receiving checks what the engine acts on: a work answer's `status` and `result`, and that
a review's `findings` is a list of objects. Unknown fields on the answer are refused too. Everything else is only
reported: `summary`, `caveats`, `remainingWork`, `blocks` and the finding fields. The schema asks for their shape, and a
value of that shape (text, or a list of text) is kept exactly as sent: spelling is not checked and the engine opens no
reported path. Any other value, or a missing one, is neither converted nor read into. The parsed answer says
`(not sent as text)` in its place (`blocks` becomes `null`, a command or output becomes empty). The saved answer bytes
keep everything as received.

### Stored gate verdicts

Earlier releases recorded a `gate` verdict with an outcome, a criterion map and classed findings. Those records stay
readable, in status and by [`land --accept-unmet`](operations.md#preserve-and-reclaim); no new run produces one. The
stored-answer reader uses a looser structural grammar and does not apply today's receiving schema to history.

## Model-facing text

The role texts, the answer-schema descriptions and the engine's own prose in the author's and the review's input are
written to one standard: who the model is and the outcome of its session; facts it cannot know (what happens to its
writes, which inputs it has, who decides); and the output contract the engine parses. Each answer-schema field is
described once, in one line.

## Scope

Input/output declarations define content obligations and evidence, while the OS account supplies filesystem permissions. Frozen-input checks and checkpoints persist across attempts; they do not prevent host writes. See the [execution boundary](operations.md#platform-boundaries) and [controls](cli.md#read-and-steer).

Pauses and retained continuation follow the [holding pattern](operations.md#inspect-guide-and-stop); restart behavior is owned by [runtime pin and restart](operations.md#runtime-pin-and-restart).

## Command evidence

A command carries exact operator argv/env, declared input IDs and required status.
Receipts record content/context identity, streams, full content generations/deltas and direct execution
outcome: complete with exit, unfinished with reason, or not started. Unfinished is not
zero. Command reservations retain unknown effects instead of silently replaying them.
The check after a round uses new receipts for every required command; see the [brief contract](brief-contract.md#rounds-and-delivery).
