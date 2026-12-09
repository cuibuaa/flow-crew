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
  - {id: correct, text: Deliver independently reviewed work.}
inputs: []
outputs: []
commands: []
results: []
allowBlocked: false
---
Describe the goal, evidence, real constraints and what the report must show.
```

All six fields are required. An optional `title` string names the run; otherwise the body’s first `# ` heading is used, or no title. Criteria must be nonempty; the other arrays may be empty.
New runs use a fixed work → gate → repair graph. Before review, the engine establishes passing evidence for required commands. For upgrade compatibility, see [runtime pin and restart](operations.md#runtime-pin-and-restart).
Unrelated unknown fields, duplicate YAML keys and duplicate IDs within a collection are refused.
IDs start with an ASCII letter and then contain letters, digits, `_` or `-`.

## Inputs outputs and validation

| Field | Declaration |
|---|---|
| `criteria` | `{id, text}` outcome obligations with nonempty text |
| `inputs` | `{id, path, kind, frozen, sha256?}`; kind is `file` or `directory`; frozen is a required boolean |
| `outputs` | `{path, kind, existing}`; existing is `create`, `update`, `append` or `replace` |
| `commands` | `{id, argv, env, inputs, required, durationMs?, dependsOn?, score?}`; inputs are declared input IDs |
| `results` | `{id, text, continue?}` finite allowed result labels with nonempty text and an optional Boolean |
| `allowBlocked` | Whether a gate may accept a blocked outcome |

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
Required command/output obligations constrain delivery even when a model approves it. There
is no separate brief `validation` block.

The retired keys `commands[].unconfined` and `bounds` are accepted and ignored; omit them.
Setup prints an advisory on stderr. Runtime retired keys are listed in
[configuration](configuration.md). All authors, providers and commands run with host-account
rights, with no interactive approval prompt. Run limits are in
[operations](operations.md#inspect-guide-and-stop).

The engine requires applicable exit-zero evidence for every required command before delivery, reusing eligible passing receipts under the rules below. Commands may produce delivered bytes. See [preservation](operations.md#preserve-and-reclaim) for selection of those bytes.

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

With `dependsOn`, an earlier passing result for the same command may be reused when Git
finds no change under those paths since it ran. A later failed, unfinished or interrupted
run, a restore, a changed hash of a declared command input, or an unavailable diff requires
a rerun. Without `dependsOn`, any author change requires a rerun.

Do not declare `dependsOn` when the result depends on hardware, network, time or
anything outside the checkpoint tree. Omitting it makes any author change invalidate
evidence; with no author change since the result it still counts. The engine does not
observe whether external conditions stayed fixed. An incomplete dependency list can retain a
result whose real inputs changed; listing every dependency is the brief author's
responsibility.

A command that creates effects outside the process tree (scheduled tasks, services,
containers) must clean them up on every exit path, including failure and cancellation.

Result IDs are opaque labels. Set `allowBlocked` explicitly; a missing capability is evidence for review. The [answer protocol](agent-protocol.md#answers-and-gate-verdicts) owns result selection and accepting verdicts.

With per-round review, set `continue: true` on a result that should start another work round after acceptance.
The next author starts from the accepted tree and receives the earlier accepted reports and required-command receipts.
Accepting a result without `continue: true` finishes the run. If a later round is cancelled or stopped, the last
accepted tree is retained and `flowcrew status` shows its `acceptedRound`.

### Round budgets and branches

`roundDurationMs`, `runDurationMs`, and `branches` are optional positive integers.
`roundDurationMs` caps each author invocation. At the time box the engine stops the author and measures
the tree it left. With per-round review, `runDurationMs` starts with the first work round, caps each author's
remaining time, and retains the last accepted round. Commands and review can finish after that limit.

`branches` defaults to one. With several branches, each author works in a private copy of the accepted
tree, so declared outputs must be project-relative. The engine runs required commands on each candidate
in turn after all authors stop. One required command can declare `score: {direction: max}` or
`score: {direction: min}`. Its last non-empty stdout line must be a finite number.

Passing candidates with scores rank first. Candidates with passing commands and no readable score follow,
then candidates with failed required commands. Ties go to the lowest branch number.
With per-round review the gate reviews the first candidate. A repairable rejection sends that tree to the repair author
and back through commands and review. An irreparable rejection ends the run. Other candidates stay in the
history, which appears in status and in the next author's input with their reports.

When a brief declares `runDurationMs` and a required `score`, the budget starts with one measurement of the
required commands on the starting tree. If they all pass, its score is the baseline to beat. Each author gets
the smaller of `roundDurationMs` and the remaining time after reserving `branches` times the longest evaluation
wall time so far, including the baseline. A round starts only if that box is positive. A measurement that takes
longer than the previous maximum can run past `runDurationMs`.

The highest-ranked candidate becomes the next round's starting tree if all required commands pass and its score
strictly improves on the incumbent in the declared direction. A passing candidate with a readable score can set
the incumbent when the baseline failed. The budget determines when these rounds end. At the end of `runDurationMs`,
one gate reviews the best accepted round with the round table and receipts. Budget for this review after
`runDurationMs`. Acceptance delivers that round as `complete` or `accepted_blocked`. Rejection records the findings
and delivers the starting tree as `failed`.
If no round qualified, the run delivers the starting tree with `cancelled` and `run_limit` and skips review.
The starting tree is also the fallback on cancellation or a terminal failure before publication.

```yaml
runDurationMs: 3600000
roundDurationMs: 600000
branches: 2
commands:
  - id: evaluate
    argv: [node, evaluate.mjs]
    env: {}
    inputs: []
    required: true
    score: {direction: max}
```

### Required commands that already fail on the base

Required commands must pass for reviewed delivery. A non-zero exit blocks publication as `command_nonzero`;
an unfinished or not-started command also cannot satisfy a required command. There is no
second run on a base copy and no automatic pre-existing waiver.

Historical receipts that carry a base result remain readable and display their recorded
`pre-existing` or `introduced` basis. That historical classification does not waive a non-zero
required command in the current runtime.

## Authoring and verification principles

State the outcome and the evidence that would establish it; let the author choose its approach within the fixed workflow. Keep the brief self-contained: goal, original evidence locations, real constraints, observable criteria, required products and report. Name an
exact path or API only when it is a requirement; label every other mechanism as an
example. Say where the evidence has gaps. A figure, list, conclusion or preferred answer
the operator supplies is a cross-check, not a premise or a criterion: say what it depends
on and whether it is complete, keep expected values apart from measured ones in the
report, and say whether the method was adjusted to match an expectation.

- **Freeze what must not change.** Choose the supplied evaluators and original evidence to
  declare `frozen: true` (field rules: [inputs and validation](#inputs-outputs-and-validation)).
- **Validate completely.** Declare the project's complete configured validation as
  `required: true` commands; the [command rules](#inputs-outputs-and-validation) say what to
  report and when.
- **Spend expensive checks once, at the end.** Declare an expensive or
  environment-dependent command `required: true` and let the author use cheap
  checks. State where it runs and the smallest sample a work stage uses after a change.
  When its result depends on the environment, say how fresh evidence is obtained if nothing
  changed (reuse rules: `dependsOn` in [inputs and validation](#inputs-outputs-and-validation)).
  Run every check at the cheapest fidelity that still tests the claim; add real time,
  devices or data only where the claim depends on them.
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
  product in its real environment with the reference's content, and have a reviewer list
  every difference rather than relying on a threshold or property check. Each claimed
  difference needs side-by-side captures of both at the same position and size, quoted; a
  description of the whole artifact only says where to look.
- **Decide what happens to existing behaviour.** Where the work replaces, removes or could
  break behaviour that users or tests rely on, state what stays and what changes;
  otherwise the stage that speaks last decides. For a behaviour-preserving rewrite, also
  freeze an inventory of the old contracts and decide each one, and ask for: what
  production runs and what was removed, parity between base and final on identical
  recorded inputs with a check shown to fail on an injected change, size before and after,
  a design account of mechanisms added and removed, and a cutover and rollback
  description. Tracked specifications change only for an authorized contradiction, with the
  affected assertion explained. Shared production state is read only through copies;
  deployment and pushes need separate authority; suspected defects outside the scope are
  reported, not fixed.

## Research briefs

For time-budgeted optimisation, set `runDurationMs` and `roundDurationMs` so several measured rounds
can fit the budget. A time-budgeted research brief without a `score` should mark every result `continue: true`
so the run budget governs when work ends. To explore several directions per round, set `branches`.
See [round budgets and branches](#round-budgets-and-branches).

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
- **`results` name every honest ending**, including negative ones such as `no_improvement`, so a run that finds nothing better can finish accepted with evidence. A blocked result must still meet every criterion and all required command and output obligations; `allowBlocked` permits `accepted_blocked` without waiving them. An unavailable required evaluator leaves an incomplete attempt to resolve or cancel.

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
