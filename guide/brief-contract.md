# Brief contract

For authors writing a self-contained goal and evidence contract. A brief is a UTF-8 file with YAML
(or JSON) frontmatter between `---` delimiters followed by an opaque body.
Code validates declarations without deriving policy from prose. The run receives the
parsed declaration and complete body, not the originating conversation. Setup stores the
original bytes and SHA-256 digest in the run record.
Status shows the digest; `flowcrew status <run-id> --brief` prints the bytes until land
deletes raw evidence. Keep the saved brief if it must outlive the run.

```yaml
---
criteria:
  - {id: correct, text: Retries are bounded and the tests cover the bound.}
inputs: []
outputs: []
commands:
  - {id: test, argv: [npm, test], env: {}, inputs: [], required: true}
results: []
---
Describe the goal, evidence, real constraints and what the report must show.
```

All five fields are required. An optional `title` string names the run; otherwise the body’s first `# ` heading is used, or no title. Criteria must be nonempty; the other arrays may be empty.
The optional fields `runDurationMs` and `review` shape [the rounds](#rounds-and-delivery). For upgrade compatibility, see [runtime pin and restart](operations.md#runtime-pin-and-restart).
Unrelated unknown fields, duplicate YAML keys and duplicate IDs within a collection are refused.
IDs start with an ASCII letter and then contain letters, digits, `_` or `-`.

## Rounds and delivery

A run is a sequence of rounds. Each round is a fresh author session followed by **the check**: the engine runs every
required command on the tree that session left. The check passes only when each command exits 0. No model takes part
in that decision.

An author session receives the brief's text, criteria and declarations; the remaining time when the brief has
`runDurationMs`; the working copy; and, only when the round before it failed, that check's results as log files or the
review's reproducible failure. It resumes no earlier session and receives no other history. Queued
[operator guidance](operations.md#inspect-guide-and-stop) is added to it.

**How a run ends.** The first row that applies decides; otherwise another round starts.

| After a round, or at the limit | The run |
|---|---|
| The check passed | Delivers. With `runDurationMs` it may [keep improving](#keep-improving) first |
| No required command, and the session returned a valid final answer | Delivers, whether or not it changed the tree |
| `runDurationMs` is used up | Delivers, and starts no further round |
| No required command, and the session returned no valid final answer | Parks: nothing vouches for the tree |
| The check failed, and the session left exactly the tree it started from | Parks, whether or not an earlier tree passed |
| The check failed, and the brief has no `runDurationMs` | Parks |

(A declared [review](#review) or queued [guidance](operations.md#inspect-guide-and-stop) comes before delivery and can ask for further rounds.)

**What is delivered.** Every delivery, including that of a cancelled run, takes **the last tree that
passed the check, otherwise the current tree**. A run that ends by itself with a
passing tree is `complete`; at the limit without one it is `incomplete` with `delivery.check: not_passed`. With no required
command it is `complete` when the last session returned a valid final answer and `incomplete` (`delivery.check: none`)
otherwise. A `resume` after `runDurationMs` is used up follows the same rule, after checking a tree not yet checked: with
no passing tree it ends `incomplete`.

A parked run shows `stopReason: attempt_failed` and the check output; [the controls](cli.md#read-and-steer) continue or end
it. A round that leaves the tree unchanged under a failing check is where a provider that cannot run (quota, login) or an
author that edits nothing ends. There is no failure counter.

However an author session ends, its tree is a round and is checked. The engine does not ask why a session failed. The
result label is the author's claim only when the session returned a valid final answer; the claim stays when the engine
restored a frozen input that session had changed.

**Safety stops.** A session whose processes cannot be proven closed is not checked: the run parks with
`stopReason: recovery_unknown`, and `flowcrew resume` reconciles it. A command whose processes cannot be proven closed, or a
result that cannot be recorded, also waits for the operator. Cancel such a run before landing it. A frozen input that cannot be
restored fails the run (`isolation_refused`).

Status and the run record add a `delivery` field to an ended run. It holds two independent facts about the delivered
tree:

| `delivery.check` | Meaning |
|---|---|
| `passed` | Every required command exited 0 on it |
| `not_passed` | No round passed; it is the current tree |
| `none` | The brief declares no required command |

| `delivery.review` | Meaning |
|---|---|
| `none` | No review was attempted, that is, no review provider was launched: the brief declares none, no time was left, or the run was cancelled or landed first |
| `no_failure` | The last review that answered reported no reproducible failure. It may have left notes: status counts them in `lastReview.notes` |
| `failures` | The last review that answered reported reproducible failures: status counts them in `lastReview.failures` and its notes separately, and each item names its round when it is not the delivered one |
| `unavailable` | A review's provider was launched and no review gave a usable answer: it did not start working, timed out or answered invalidly |

**A check that already passes before the work lets the loop deliver after one round, whatever that round did.** Declare
a check that tests the outcome: one that fails on the starting tree and passes only when the goal is met.

`runDurationMs` is an optional positive integer. The clock starts with the first author session, and the limit bounds
author sessions and reviews, and keeps counting while a run is parked. A session still running then is stopped and the tree it left is used. **The limit does
not stop the check:** the tree the last session left is checked to completion, so a run can end later than the limit by
up to that check's duration, and no further round starts. A command's `durationMs` records a notice and does not stop it (it is
stopped only if that notice cannot be recorded; [commands](#inputs-outputs-and-validation)); `flowcrew cancel` stops a check that does not end.

### Keep improving

Set `continue: true` on a result to ask for another round when an author claims it and the check passes. This needs
`runDurationMs` to bound it: without one, a pass delivers whatever result is claimed. Rounds go on while time remains,
and the delivery is the last tree that passed the check. A passing round that changes nothing ends them early; a failing one parks the run, as above. The engine
compares no scores: a round that must not make things worse needs a required command that fails when it does. The next author starts from the current tree and
receives no earlier report. A failing round is handled as in the table above.

### Review

`review: true` asks for a model review. It is off by default. The review runs before delivery, after a round whose
check passed or, with no required command, whose author returned a valid final answer, and inside the run's time. It reports
findings and never decides pass or fail. A finding that shows that what the brief asks for is not met, or that the change
broke behaviour the project's own tests or documentation rely on, carries the command that reproduces it and its output. Any
other problem is a note without a command, for the person accepting the work.

A reproducible failure with time remaining starts another round with it as input, and that round is checked. A note
never starts one. When the last review reported a reproducible failure and a later round changed the tree, the new
tree is reviewed again once it passes. That review gets the earlier findings and the change since the tree the earlier
review saw, and checks only whether the findings are fixed and whether that change breaks anything. This repeats until
a review reports no reproducible failure, a round changes nothing, or `runDurationMs` is used up; a failed check is
handled as in the table above. Reviewing again needs `runDurationMs` to bound it: without it, the fixed tree is
delivered without another review.

Status shows the last review that answered as `lastReview`: the `round` whose tree it saw, its `failures` and its `notes`. `acceptedRound` is the last round that passed. What earlier reviews reported is in [`reviews.json`](operations.md#the-delivery).
A review that was launched and gave no usable answer is not repeated; without an earlier answer the tree is delivered with
`delivery.review: unavailable`. A review that was never launched, because no time was left or the operator
landed the run before it, leaves `delivery.review: none` and a note saying so. A run that keeps improving until its time
limit leaves the review no time.

## Inputs outputs and validation

| Field | Declaration |
|---|---|
| `criteria` | `{id, text}` outcome obligations with nonempty text |
| `inputs` | `{id, path, kind, frozen, sha256?}`; kind is `file` or `directory`; frozen is a required boolean |
| `outputs` | `{path, kind, existing}`; existing is `create`, `update`, `append` or `replace` |
| `commands` | `{id, argv, env, inputs, required, durationMs?, dependsOn?}`; inputs are declared input IDs |
| `results` | `{id, text, continue?}` finite result labels with nonempty text and an optional Boolean |

Input and output paths must each be unique. Paths are literal relative or absolute
paths, with nonempty components; dot/dot-dot, backslash and control characters are refused.
Characters `* ? [ ] { } :` are accepted literally, without glob expansion.
A path in prose is only a reference. Declare intentional reuse of existing outputs.
Setup copies working files into the run so local dependencies and configuration are available.
`frozen: true` binds a file or directory to its setup contents for input audits. Use `false` for mutable input.
The audits detect changes and restore or quarantine eligible inputs under the [platform boundaries](operations.md#platform-boundaries).
A supplied file `sha256` is a
lowercase SHA-256 identity; preparation measures and binds actual input identities.

See [preparation](operations.md#preparation-and-command-evidence) for copied bytes and source Git handling.
For outputs, `create` requires absence; `update` and `append` require existing content;
`replace` accepts either. Existing type must match `kind`. Append preservation checks
the original content. These declarations identify required products, original baselines
and what evidence is preserved. They do not restrict filesystem permissions; see the
[execution boundary](operations.md#platform-boundaries). Relative outputs belong to the
run’s private project copy; absolute outputs are held exclusively by one run until closure
and capture release them. A conflicting setup names the holding run.

Commands declare exact argv (nonempty executable), explicit non-secret `env` map,
input IDs and `required` boolean. The optional positive safe-integer `durationMs`
records a journal notice and run attention when that command passes the declared time; the
command keeps running and ends with its own receipt. If the notice cannot be recorded, the
command is stopped with process receipt cause `duration` and the operation fails as unknown;
inspect status before continuing. Commands receive the operator's PATH recorded at setup;
a declared `env.PATH` overrides it. No per-brief absolute PATH is needed.
FlowCrew supplies no HOME by default; the project's `npm test` decides HOME when needed.
A declared TMPDIR is used unchanged; when absent it defaults to the scratch directory of that execution. What setup
checks and does not establish: [preparation](operations.md#preparation-and-command-evidence).
Required commands are the check; declared outputs must also be preserved for a run to end `complete`. There
is no separate brief `validation` block.

The retired keys `commands[].unconfined` and `bounds` are accepted and ignored; omit them.
Setup prints an advisory on stderr. Runtime retired keys are listed in
[configuration](configuration.md). All authors, providers and commands run with host-account
rights, with no interactive approval prompt. Run limits are in
[operations](operations.md#inspect-guide-and-stop).

The check runs each required command again after every round; an earlier passing result is never carried forward.
Commands that are not required are shown to the author and not run by the engine. Commands may produce delivered bytes.
See [the delivery](operations.md#the-delivery) for selection of those bytes.

An optional `dependsOn: string[]` declares every project path the command result depends
on, for example `dependsOn: [src/, tests/check.mjs, package.json]`. A file names itself;
a directory includes everything beneath it. Paths must be literal, project-relative
and normalized: no absolute paths, dot/dot-dot, backslashes or empty components.
A trailing directory slash is accepted and removed. The array must be nonempty when
present. Setup validates declarations and refuses dependency paths through
symlinks because checkpoint trees record links, not their targets. Future paths are
allowed and count as changes when added or deleted. Checkpoints record files tracked at setup,
untracked paths admitted by the project's `.gitignore` rules, and declared inputs, outputs and
command dependencies, including their directory contents. Ordinary directories are recorded as parents
of selected entries. Declare an empty directory to retain it. Restore leaves other ignored files and
the root Git repository in place.

`dependsOn` only widens what checkpoints record. Earlier releases also used it to reuse a passing result while those
paths were unchanged; the field still parses and is validated, and no result is reused.

A command that creates effects outside the process tree (scheduled tasks, services,
containers) must clean them up on every exit path, including failure and cancellation.

Result IDs are opaque labels. The author claims one in its final answer; status and the dashboard show it as the
author's claim, and the engine verifies nothing about it. See [keep improving](#keep-improving) for `continue`.

`allowBlocked`, required by earlier releases, is still accepted and has no effect: no model verdict accepts or blocks a run.

### Required commands that already fail on the base

A non-zero exit fails the check, and a run that ends that way is `incomplete` with `command_nonzero`; an unfinished or
not-started command also fails it. There is no second run on a base copy and no automatic pre-existing waiver, so a
required command that fails for a reason the author cannot change keeps every round failing.

Historical receipts that carry a base result remain readable and display their recorded
`pre-existing` or `introduced` basis. That historical classification does not waive a non-zero
required command in the current runtime.

## Authoring and verification principles

State the outcome and the evidence that would establish it; let the author choose its approach. Keep the brief self-contained: goal, original evidence locations, real constraints, observable criteria, required products and report. Name an
exact path or API only when it is a requirement; label every other mechanism as an
example. Say where the evidence has gaps. A figure, list, conclusion or preferred answer
the operator supplies is a cross-check, not a premise or a criterion: say what it depends
on and whether it is complete, keep expected values apart from measured ones in the
report, and say whether the method was adjusted to match an expectation.

- **Freeze what must not change.** Choose the supplied evaluators and original evidence to
  declare `frozen: true` (field rules: [inputs and validation](#inputs-outputs-and-validation)).
- **Validate completely.** Declare the project's complete configured validation as
  `required: true` commands: they alone decide whether the work passes.
- **Test the outcome.** Include a command that fails before the work and passes only when the
  goal is met; see [rounds and delivery](#rounds-and-delivery).
- **Keep the check affordable.** Every required command runs after every round. Say which cheap
  checks the author uses while working, run each check at the cheapest fidelity that still tests
  the claim, and add real time, devices or data only where the claim depends on them.
- **Reuse before replacing.** Adopt an existing approach, evaluator or tool and verify it.
  Compare candidates or build a new instrument only when that choice is the question, and
  then say why the existing one does not serve.
- **State what stays and what changes** when replacing behaviour users rely on; see the
  [reference-match and rewrite examples](#task-examples).
- **Make failures visible.** Every verification wait has a no-progress limit and reports
  its cause; an unexpected error reaches a log or an exit, never silence.

## Task examples

These checklists are examples for tasks whose acceptance calls for them.

- **Judge a match to a reference by paired evidence.** When acceptance is that the product
  matches an approved reference, freeze the reference as an input, exercise the real
  product in its real environment with the reference's content, and have the report (and a
  declared [review](#review)) list every difference rather than relying on a threshold or
  property check. Each claimed
  difference needs side-by-side captures of both at the same position and size, quoted; a
  description of the whole artifact only says where to look.
- **Decide what happens to existing behaviour.** Where the work replaces, removes or could
  break behaviour that users or tests rely on, state what stays and what changes;
  otherwise whichever session worked last decides. For a behaviour-preserving rewrite, also
  freeze an inventory of the old contracts and decide each one, and ask for: what
  production runs and what was removed, parity between base and final on identical
  recorded inputs with a check shown to fail on an injected change, size before and after,
  a design account of mechanisms added and removed, and a cutover and rollback
  description. Tracked specifications change only for an authorized contradiction, with the
  affected assertion explained. Shared production state is read only through copies;
  deployment and pushes need separate authority; suspected defects outside the scope are
  reported, not fixed.

## Research briefs

For time-budgeted optimisation, set `runDurationMs` and mark every improving result `continue: true`, so the run budget
governs when work ends. Delivery is the last tree that passed the check, so the check itself must reject a candidate that
is not better than the one it replaces; see [keep improving](#keep-improving).

A research brief uses the ordinary fields:

- **The evaluator is a frozen declared command.** Declare it and its data as `inputs`
  with `frozen: true` (what freezing does: [platform boundaries](operations.md#platform-boundaries)),
  and run it as a `required: true` command that lists them in its `inputs`. The command's
  receipt is the measurement. Keep the evaluator and its measurement data outside the author's
  control using permissions or a separate evaluation service.
- **The candidate is an `outputs` entry** the author edits, usually with `existing: update`.
- **`criteria` say what counts**: the measured baseline, the candidate measurement and the
  evaluator receipt, reproduced at the same scale against an unchanged incumbent or
  constant control, and the evidence that separates a supported ceiling from success.
- **`results` name every honest ending**, including negative ones such as `no_improvement`. The label is the author's
  claim, so the check decides what a negative ending delivers: a check that requires a gain leaves it
  `delivery.check: not_passed`, with the report as evidence. An unavailable required evaluator fails the check.

Frozen data the run can read is not sealed: freezing detects changes to the measurement,
but the run can still tune against it, and the best of many candidates looks good on the
data it was chosen on. Keep the data that decides adoption outside the run and score the
finalist there once, in a step the run cannot influence. For a runnable positive case and
a negative control, see `examples/README.md` (research briefs) in the FlowCrew checkout.

Gains measured on the data a run searched on are often overfitting or extra inference
compute, and a validation split drawn from the same source does not prevent that. When a
research brief can end in a claimed improvement, its criteria ask the report to state each
of these, or to say plainly which is missing:

- **Production baseline:** the incumbent is measured as production runs it. Compare how its
  inputs are built (prompt format, options, settings) with what production sends.
- **Separate decision data:** the data that decides adoption shares no items and no
  construction (source, generator, prompt format) with the data searched on.
- **Compute-matched control:** the incumbent given the candidate's average inference budget,
  for example more samples or retries.
- **Executor:** the model or backend the result was measured on; a result from one executor
  is untested on others.
- **Search size:** how many variants were scored, with the interval on the search data.
- **Cost:** what the change costs to produce and to use.

## Evidence authoring policy

Apply these when the task makes the claim; ordinary engineering does not inherit research
policy.

- Facts only the author owns, such as the baseline, measurement policy and allowed
  stopping results, stay explicit when missing; do not invent them.
- For aggregate claims show baseline and result distributions, per-item contributions,
  largest share, leave-one-out results and how concentrated contributions affect the
  conclusion. For intermittent defects give before and after rates with denominators.
- Verify a plausible numeric result another way, including what the instrument returns
  when broken, and prove the experiment varied the variable it claims. Preserve failed or
  invalid measurements unchanged and label their defect.
- Attribute prior conclusions or re-establish their evidence: read the original files and
  treat summaries as cross-checks.
