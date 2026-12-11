# Operations

For operators preparing, steering, verifying and preserving a run.
[CLI](cli.md) owns command syntax; the [brief contract](brief-contract.md) owns declarations.

## Identities and lifecycle

Setup admits a run and returns its `run` id; start launches that record. A run has a pinned
runtime, admitted brief, rounds, attempts and command receipts. Use that id for all controls.

| Status | Meaning |
|---|---|
| `preparing`, `refused` | Setup in progress or setup refused; inspect the preparation reason |
| `pending`, `running` | Admitted but unstarted, or executing work |
| `parked` | Retained work waiting for explicit continuation or recovery |
| `complete` | Delivered a tree that passed the check, or one that nothing checked when the brief has no required command |
| `accepted_blocked` | Recorded by earlier releases only |
| `incomplete` | The delivered tree did not pass the check, or output preservation did not establish completion |
| `failed` | Frozen-input isolation failure that could not be restored |
| `cancelled` | Explicit terminal cancellation |

Unresolved recovery ownership shows as `parked` with `stopReason: recovery_unknown`; this engine never writes the status `escalated`, though readers accept it. Public status can also show `interrupted` and `unknown`, which are availability overlays, not journal states.

An ended run also records [`delivery`](brief-contract.md#rounds-and-delivery), which says what is known about the delivered
tree. A run parked with `stopReason: attempt_failed` has a round the run cannot deliver or retry by itself
([how a run ends](brief-contract.md#rounds-and-delivery)). The detail shows the check output; `flowcrew resume` runs another
round from that tree and `flowcrew land` delivers the last tree that passed, otherwise the current tree.

Inspect `delivery`, `stopReason`, `attention`, command evidence and deliverables together. A lifecycle
label does not prove a scientific conclusion or human acceptance. Do not edit an active
run's workspace concurrently; unrelated edits cannot be attributed to its author.

## Preparation and command evidence

`flowcrew setup <brief>` (syntax and printed fields: [CLI](cli.md#setup-and-start)) admits
and records a run: it captures the brief, checks declarations, input identities, output
dispositions, source/record separation and effective settings, pins the runtime and prepares
the project copy. The copier reports unreadable entries as invalid setup with the paths it could not read.
For a project at the top of a Git work tree (including a linked worktree), setup copies working files and clones the source HEAD, history, tags, index and filemode without source remotes or hooks. Each clone holds its own objects. Other projects have no repository.
Setup keeps a comparison base so later edits to ignore rules can be compared against original working bytes.
Checkpoints capture tracked-at-setup paths, untracked paths admitted by the project’s `.gitignore` rules,
and declared project inputs, outputs and command dependencies, including their directory contents.
Ordinary directories are recorded as parents of selected entries. Declare an empty directory to retain it.
Restore leaves root `.git` and other ignored paths in place. If a path must change type to restore a checkpoint
and ignored content occupies that path, restore reports a conflict before changing project files.
Absolute inputs are audited separately and exact external outputs are retained.
Setup executes
no provider or declared command, so success establishes neither command feasibility nor
validation success. `flowcrew start <run-id>` launches exactly that admitted record.
A prepared but unstarted run can be cancelled and landed; a failed setup that created a
record also reports its id for inspection and cleanup. Before the first run record commits,
mkdir, schema setup and existing-run conflicts report no run effects and do not say setup began.
An uncertain creation reports the attempted id and store address as unconfirmed, retains
the directory and exits 3. Inspect status when readable, then cancel and land a confirmed
record; do not retry creation there or delete it as an empty attempt. A confirmed creation
survives later setup failures. Failure exits preserve their cause: invalid 2, conflict 1,
unavailable or unknown 3.

Command receipts record completed exits or explicit unfinished/not-started outcomes,
streams, tree identities and elapsed time. If a declared output changes during post-command
capture (`output_changed`), the command receipt keeps an `unpinned` result and the run parks
with `command_unfinished`; stop the outside writer before resuming, or cancel to keep the
evidence. Declarations and delivery obligations are in the
[brief contract](brief-contract.md#inputs-outputs-and-validation).

## Platform boundaries

All authors, providers and commands run with the OS account's ordinary rights.
FlowCrew no longer prevents writes outside the project, writes to frozen sources or
engine records, access to provider homes or credentials, use of host sockets, devices
or network, or interaction with other account processes. Invocation containment controls
local descendant lifetime; it does not restrict these account rights. FlowCrew retains
an accountable default workspace, cooperative ownership, observed
content/effect evidence and independent review. These are not OS security confinement.

The default workspace is the per-run project copy.
Absolute paths and copied symlinks can still lead outside it. Engine path checks prevent its own import, restore and reclaim operations
from targeting overlapping source/record destinations. They cannot stop other programs
running under the same account from changing source, records, runtime pins or credentials.

Frozen-input hashes and snapshots detect changes at observation boundaries, retain
evidence, restore eligible in-copy content and quarantine unproven or external changes.
External frozen inputs are not automatically rolled back. Changes made and restored
between observations can go undetected. Review invocations are independent and
receive no guidance. A review invocation never delivers bytes: settlement restores the reviewed project and declared exact outputs, retaining its observed writes as evidence. Its tools still have host rights, and out-of-project changes are not comprehensively audited.
A same-account journal is not a tamper-proof security boundary.

On Linux with a systemd user manager, author invocations and engine commands use a
delegated cgroup v2 scope, requiring `busctl`, `systemctl`, readable `cgroup.events` and
writable `cgroup.kill`. Its `cgroup` receipt proves recursive descendant closure,
including children that create their own group or session.

Elsewhere, including macOS and Linux containers without a user manager, every invocation
inherits a unique `FLOWCREW_INVOCATION` environment marker. Closure kills its authenticated
group, then repeatedly scans only current-user processes, killing exact marker matches
until no readable match remains. The `marker` guarantee is best effort: a child that
removed its marker is outside the guarantee. The owner retires after this close, so later
runs can start. Linux reads `/proc/<pid>/environ`; macOS reads `KERN_PROCARGS2` with the
existing Python native helper facility. No environment contents are printed. Permission
denials and macOS SIP-hidden/absent environments are reported as unknown PIDs, left
unsignalled, and do not hold ownership forever. If the entire scan is unavailable, the
receipt says descendant fate is unknown and retires the marker owner after group closure.
A genuine group drain or marked-process signal failure remains a failed close.

Normal ending, cancellation and controller recovery use the same recorded containment
field. Receipts carry `guarantee`, `detail` and any `unknownPids`; status includes the
latest closure detail in `host.interpretation`. Old records without containment keep
group-only closure. Recovery retains unknown direct exit when no exit was recorded,
while independently retiring successfully closed ownership.

Effects outside the process tree, such as scheduled tasks, services and containers, are
outside engine-managed closure; their cleanup duty is in the [brief contract](brief-contract.md#inputs-outputs-and-validation).

Host OS permissions, device availability, service access and native trust settings
still apply. Removing engine restrictions does not prove hardware or service availability.
Container and root execution require their own validation; they are not certified here.

Declared command argv and environment values are retained as supplied. At launch,
`FLOWCREW_INVOCATION` is reserved for ownership: marker-owned invocations receive the
recorded marker, replacing any inherited value; cgroup-owned invocations carry none.
PATH and TMPDIR defaults for commands are in the
[brief contract](brief-contract.md#inputs-outputs-and-validation). FlowCrew does not infer
permissions from environment paths, export a trust bundle or inject proxy/CA settings.
Provider invocations retain caller context and selected native configuration. Explicit
proxy/CA settings remain ordinary program inputs. Never put secrets in a brief's
recorded environment.

## Inspect, guide and stop

```text
flowcrew status <run-id>
flowcrew guide <run-id> "Keep the public API stable"
flowcrew cancel <run-id>
flowcrew resume <run-id>
```

Session binding and wake limits are documented in [session push](session-push.md).

Accepted text guidance is queued in commit order for the next author invocation; a pending guide starts one more round even after a passing check. Reviewers never receive it. Receipt consumption determines pending or delivered; delivery does not prove compliance.

Both provider adapters emit tool-start, tool-end, message and turn-end activity while
the provider is running. Summaries are at most 200 characters and omit potentially
secret command arguments, message bodies and environment values. Activity is provisional
observation; final answers still require authenticated closure, content and schema. One reader
consumes new raw-file bytes without filesystem watchers, so unavailable watch resources
do not affect invocation completion. The reader reuses one 64 KiB buffer per invocation
and polls every 100 ms for new bytes. Live read errors are logged and retried from the unchanged offset;
only the final authoritative read/decode can fail completion. Final decoding consumes the
retained bytes and closes Claude input on the root result or native exit. The root result
ends a Claude invocation: after it Claude has 2 s to exit by itself, then the invocation's
owner is closed, which ends every process it started, even one still blocked on input. That
receipt is `closed` with no exit code or signal and the answer stays delivered; an exit or
signal observed before then still decides, as for any native exit.

The [status reference](cli.md#status-output) owns stage, timing, command-progress and evidence-source fields. Older fixed-workflow records may omit timing fields; missing facts stay absent.
Optional `activity` shows current author tools, independent reviewer tools and engine commands before they end:
source, last relevant event time, tool and summary. The dashboard displays those facts
on the running stage; the session hook reads the same facts from the published v4 status file.
Activity does not advance the decision journal, and failed activity writes are logged and ignored. A running tool or
command with no observed progress for ten minutes creates one attention notice per
quiet episode. Recorded command samples retain the episode across controller restarts. New relevant activity clears the notice; a later quiet episode can
notify again. Silence never kills, fails or retries execution. Missing observations
stay unknown. Controller polls, PID liveness and CPU use are not progress; unrelated
provider chatter does not refresh an open tool. Engine commands use changes to their
own captured streams. A silent intentional wait can produce the same advisory.

The last-activity age fades without judging liveness. See [the status field table](cli.md#status-output)
for the wire fields. Old files without these fields remain readable; missing facts stay absent.

Use the [monitor command](cli.md#read-and-steer) to open the read-only dashboard.

When an ended run has something to check before accepting, status, the dashboard and the end-of-run message show one
"To check before accepting" list: a delivery that did not pass or was not verified, the author's result claim, and what a
declared review reported. A run with none shows no list.

The header counts **Needs you**, **Running** and **Ended · 24h**. It shows one time track per run, a current-stage
position, owning-session notification binding and collapsed evidence. An ended run that has
not been landed also shows the space it holds, and the header adds a **held, not landed**
total over those runs (see [held space](#held-space-of-ended-runs)). Expand details
for tries, check and review results, saved checkpoints and the reason a run stopped. It only serves GET;
act in the Claude Code or Codex session owning the run. Its single existing poll updates
published facts while retaining details and theme. It shares the hook and publisher's
read-only controller observation and single run/stage availability derivation; it never
infers liveness from elapsed time or writes the status file. Unsupported status values
make the file unavailable. Active totals sum recorded track time (with missing try times
disclosed); ended rows show age only when an end time was recorded.

Guidance supplies author context within the brief. To change the workflow, prepare a new run with retained outputs as inputs; see [controls](cli.md#read-and-steer).

After a controller dies, use `flowcrew status <run-id>` and then
`flowcrew resume <run-id>`. Resume authenticates and closes owned survivors, retains
captured streams and marks interrupted accounting `closed-unmeasured`. That state
means the command may have changed the project or external systems; it is never a
successful command receipt. The interrupted request is spent and is never dispatched
again. Continuation starts from the retained tree, and a pass still requires a current
run of every required command.

Inspect the retained streams and actual effects before resuming. Text guidance can
explain what to repair. To change workflow structure, prepare a new run with retained
outputs declared as inputs. A later check runs each required command as a new request.
Resume consumes the stop it ended;
it preserves the old uncertain result without immediately re-deciding that ending.
The old reservation and unknown result remain in history; they do not become
successful or silently execute again. Historical parks
do not fence a newly reserved invocation, while cancellation remains terminal.

Cancel records a fence without requiring the operator's cursor to match concurrent
progress and interrupts work. Once recorded, cancel returns `acknowledged`.
Unconfirmed closure appears in the operation detail. A recorded closure obligation appears as `closure_unconfirmed` attention.
Inspect the reported group and reaper, then repeat cancel to retry closure. Unconfirmed claim cleanup adds
`claim-unreleased`; interrupted accounting adds `accounting-unsettled`. Status lists
open obligations (`closure-unconfirmed`, `accounting-unsettled`, `claim-unreleased`)
as attention on any lifecycle, including final runs. The corresponding attention
reasons are `closure_unconfirmed`, `accounting_unsettled`, and `claim_unreleased`;
`attention.reason` names the earliest-recorded open obligation, in the same order as
`attention.obligations` (the state row reader orders by recording cursor, then key).
`stopReason` retains the conclusion's reason: when a blocking obligation parks a running run,
it names the obligation that parked it, even if that obligation is later discharged.
Obligations never replace a final conclusion or lift a cancellation fence. Only
`closure-unconfirmed` and `claim-unreleased` block new work; `accounting-unsettled`
records dead-activation bookkeeping and is discharged by reconcile.
Parked work resumes as a continuation segment. Terminal and cancelled work refuse guide
and resume; use retained evidence in a new brief when another run is needed. Unknown ownership/effects require inspection, never blind retry.

No counter of failures or rejections stops a run. With `runDurationMs`, failed checks start new rounds until the time
ends; without it, each failed check parks the run for you. A failing round whose session left the tree unchanged parks the
run too, even after an earlier pass: that is where a login or quota failure ends. With no required command, a session
without a valid final answer parks it. Fix the cause, then `flowcrew resume`. The run's
clock keeps counting while it is parked. A session that cannot be proven closed also parks
the run. Provider context exhaustion is a provider outcome; provider-internal loops need operator
cancellation. A command may declare its own `durationMs`.

## Runtime pin and restart

Setup copies the built runtime, configuration, skills and production dependencies into a per-run pin. Start, resume, guide and the run controller load that verified copy. Status, cancel and land use the installed package and compatible record readers. Node, providers and project tools remain external dependencies. Current snapshot readers require v4; v2/v3 snapshots need migration or their original reader. No automatic store conversion occurs.

Runs admitted with a model-authored graph are not supported by this version; finish or cancel them before upgrading.

### Stored records before upgrading

Some compatibility readers for older stored records were removed. Before upgrading, use the original runtime to finish
(or cancel and land) a run that still needs a legacy backstop reconstructed, which shows as `Unsupported stored backstop`,
and a run whose delivery an older runtime published without a journal record; land refuses to reclaim such a run.
Deliveries already recorded in the journal remain readable. Provider tool events are kept once, in the process
receipt's raw stdout, so a tool that read individual `nativeCommands` evidence refs should read that stream instead.

Missing or changed pins refuse continuation with an actionable original-pin restore
or new-run instruction. A host restart does not automatically resume work or install
a login item. Status/monitor interpret a differing boot identity as **interrupted by
restart** and show the exact `flowcrew resume <run-id>` command. Inspect and resume manually.
Processes never survive a restart, so cancel, resume and land close an invocation owner
recorded on an earlier boot as dead, whatever its closure facility, without probing or
signalling anything; no `closure-unconfirmed` obligation is recorded for it.

Cancel first records durable cancellation, cooperatively wakes the recorded controller,
then waits for its lifetime lock before reconciliation. Land waits before taking claims
needed for final capture. The observation window is 30,758 ms (6,500 + 24,258 ms from recorded
exit/capture observations). On timeout, the detail names the controller and elapsed wait.
Work and evidence stay retained. Repeat cancel after the controller exits to finish reconciliation or
land the ended run. Lock-access errors ask for repair before retrying.

For a live controller from an earlier build without a lifetime lock, cancel can record intent and report that closure needs the earlier build. Use that build to stop it or wait for exit before retrying land.

## Preserve and reclaim

Preserve unique files outside the declared output inventory, failed or invalid evidence and
any raw evidence you still need before reclaiming.

`flowcrew land <run-id>` is the only way to keep and free a run. It is not a read-only
audit and does not decide product acceptance: it preserves the declared outputs and then
deletes the run's bytes (listed below) in one step. It prints
`location`, `state` (`reclaimed`, or `partial` when preservation failed and nothing was
deleted; `partial` exits 1), `outputs`, `executionBoundary`, `evidence` (the raw-evidence and
output-artifact references observed; empty once reclaimed) and `delivery` (present once
reclaimed), and `acceptedUnmet` (acceptance recorded or recovered during publication;
empty on a cleanup-only repeat); a refusal prints `kind` and `detail` instead. A run that
has not ended (`pending`, `running` or `parked`, including one shown as interrupted) is
refused: run `flowcrew cancel <run-id>` first, then land it. The exception is a run parked with `attempt_failed`: land ends it
as `incomplete` and delivers the last tree that passed (`delivery.check: passed`), otherwise its current tree
(`not_passed`, or `none` with no required command). A cancelled run delivers by the same rule. The printed report holds the same
`delivery` object as `verification`. Every ended run can retain its
current declared outputs, including cancelled and failed work. No execution pin or safe
checkpoint is needed. The receipt says **Accepted delivery** when its
artifact identities match the delivery of a `complete` run, or **Retained observation, not an accepted delivery**
otherwise. Capture records bytes; the recorded delivery determines that label.
Retention never accepts a delivery, resumes a cancelled run, restores frozen inputs or
overwrites current work with a checkpoint. Output disposition checks remain publication
obligations; an output the run never produced is recorded as absent (`absent: true` in
`manifest.json`) and does not stop reclaim.

When a human accepts an unmet criterion, stop the run with cancel before land. Guidance
cannot change frozen criteria. Record that decision with a reason:

```text
flowcrew cancel <run-id>
flowcrew land <run-id> --accept-unmet 'C3=Accept plateau at 0.842'
```

Repeat `--accept-unmet` for more criteria. Land checks each id against the frozen brief
and refuses unknown ids as invalid (exit 2), before preserving or deleting anything. It records status
`not_assessed` and evidence `not assessed`, alongside the human's reason and the recording time. For a run
of an earlier release that has a gate verdict, it copies that verdict's criterion status and evidence
verbatim and refuses criteria it passed. The record belongs to the delivery; the run stays cancelled,
failed or otherwise ended as before. It does not relabel the output receipt.

Land requires invocation owners retired under their recorded closure
guarantee and settled claim obligations. Cgroup closure proves recursive descendant
closure; marker closure is best effort after authenticated group drainage and a scan of
same-user processes. Unreadable environments or an unavailable scan remain visible as
unknown descendant fate, but do not prevent marker retirement or retention. This guarantee
does not cover processes that cleared their marker or prove that an escaped writer cannot
change bytes later; see [Platform boundaries](#platform-boundaries).

Owners with a recorded `closed_owner` fact are not probed or signalled again. A dead or
reused owner observation alone does not skip the probe; a reused PGID belongs to its new
owner and cannot authorize signalling it. A closed time interval records accounting,
not descendant closure. Reconciliation probes unresolved owners, closes them under their
recorded guarantee and records `owner_closed` (stored as `closed_owner`) before output
capture. Output capture requires that recorded retirement; a dead group alone does not
retire its descendants. An unresolved closure obligation clears only after closure succeeds.

An external capture failure keeps that extent held and opens `claim-unreleased` attention
with the capture error. It never blocks retention of the other declared bytes. Ordinary
refusals, including a live prior claim, answer the caller without opening an obligation.

To reclaim an ended run, use:

```text
flowcrew cancel <run-id>   # if the run has not ended
flowcrew land <run-id>
```

Preservation failure deletes nothing. On success land materializes
outputs under `store/deliveries/<run-id>/` and deletes the project copy, the work root (which
holds scratch), the runtime pin and the raw evidence (everything in `runs/<run-id>/` except
`status.json` and the controller lock with its SQLite sidecars). It retains SQLite events,
current rows and `status.json`; status shows reclamation time and delivery location.
Every admitted-run delivery uses one layout, with `manifest.json` and `changes.patch`
always present; a never-admitted preparation has no workload outputs:

```text
deliveries/<run-id>/
  project/<path>   # relative declared outputs
  external/<n>    # absolute declared outputs
  manifest.json   # delivery facts, outputs and acceptedUnmet (human acceptance records)
  changes.patch   # Selected Git-representable project changes against the setup base
```

In `manifest.json`, `delivery` is the [delivery object](brief-contract.md#rounds-and-delivery) of the ended run (a run an earlier version ended has no such field), and `outputs` lists each declared `path`, `archive` slot and retained artifact `ref`.
An entry with `absent: true` had no bytes to archive. Land preserves that fact for both project and absolute outputs.
`acceptedUnmet` records the criterion, status, evidence, reason and time of each human acceptance.
The complete manifest is published with the archive before reclaim. Once a delivery
exists, land with acceptance records refuses without editing it. Repeat land without
records to finish interrupted cleanup; this needs only the journal's delivery fact, even
if the delivery directory was moved or removed. Read stored acceptance in the manifest.
This keeps the delivery immutable, including after reclaim, without a separate amendment store.

Land leaves absolute outputs in place; it never restores an absolute path from the archive.
From the original source project, apply the patch with
`git apply <delivery-dir>/changes.patch`, where `<delivery-dir>` is the reported delivery
location. This reproduces only git-representable changes. The full output archive keeps
content Git cannot represent, such as empty directories; restore that content from the
archive as needed. The patch captures selected Git-representable changes in the run's project copy against
setup's base, including changes outside declared outputs and when there are no relative
outputs. Files tracked at setup remain selected even when ignored; other files follow only the project's per-directory `.gitignore` rules, with every declared output selected even if ignored. Directory outputs contain selected children. Without Git metadata, setup's tracked set is the base minus those ignores. Host global excludes and `.git/info/exclude` do not apply. Declared outputs still define the required products and their existence checks;
only those outputs have full archives. An unknown base produces an explicit comment
instead of claiming an empty change. Older deliveries remain readable with their original
patch scope.
Land does not apply the patch or merge into the source project.
Resume refuses reclaimed work. Archives are built privately and published without
replacing a delivery directory. `run_reclaimed` is durable before raw bytes are removed.
After an interrupted reclaim, repeating `land` authenticates the archive or
finishes the remaining deletions, including when workspace, runtime or scratch directories
are already gone. Deletion skips absent targets and creates no missing directories,
including outside the store. The reclaim fact retires ownerless reservations matching
the run's recorded admission and writer epochs in its own transaction; land then
retires its held claims by their exact epochs. A later claimant keeps its row, and a later run can claim
the reclaimed project and external paths. An existing different delivery refuses without being
overwritten.
An external output extent belongs to execution only while that run can still act on it.
Terminal runs release these extents after confirmed execution closure and an authenticated
snapshot of the external bytes during closure reconciliation, independently of land or reclaim.
If cancel reports unconfirmed controller exit, inspect capture/I/O and repeat
cancel after exit to reconcile before reuse. Closure unknown or a
failed capture keeps the extent held; a conflicting setup names the holding run and tells
how to reconcile it. Reconciliation alone decides run closure from the unit observation, owner probes and
settled accounting and claims. Retirement consumes that result and checks the journal
cursor and exact resource epochs in its transaction; a changed cursor retires nothing
and opens attention. Output quiescence for snapshots and publication only probes owners
and can hold while the unit is active. There is no TTL. Replacing a dead operation owner deactivates its writer epoch in
the same claim transaction. Private workspace and record extents stay protected for later maintenance.
Once released, land uses the old run's retained refs, even if another run has overwritten
the external directory. Reclaim does not delete that directory or the new run's bytes.
Old stores use the same closure reconciliation and snapshots; no old pin is executed.

Explicit status regenerates its stdout view from committed journal facts and applies a
read-only controller observation; it never rewrites `status.json` or repairs measurements.
The ending/control writer publishes `status.json`; the dashboard reads that publication.

No automatic or age-based deletion runs. Land preserves declared outputs, not a full raw
run archive, source merge, push or conversation-ledger closure.

### Held space of ended runs

An ended run that has not been landed still holds its project copy, runtime pin, work root and
raw evidence. Status reports this retained space as unmeasured (`heldSpacePending: true`),
with the run record, project, work and pin paths in `retainedPaths`. Ending, cancel and status
never walk these directories to measure bytes. Historical `held_measured` events and recorded
`heldBytes` remain readable and displayed until cleanup completes. Unmeasured space is never
shown as zero. Land keeps the same reclaim extents; its controller lock identity survives cleanup.
The dashboard shows it ([monitor](#inspect-guide-and-stop)). Land the runs you have reviewed to free the space;
nothing is deleted automatically.

## Storage ownership

Storage defaults and overrides are in [configuration](configuration.md#storage-and-runtime).
One SQLite database owns events/current rows, writer epochs, command reservations
and resource ownership. Use a local filesystem with SQLite WAL support. `status.json` is
a derived atomic view, not a second authority. Missing/invalid views remain unknown until
a later mutating operation republishes them. Status reads current SQLite state without writing or walking trees. Raw command/native evidence and
checkpoint content live in the run's evidence repository until reclaim.
