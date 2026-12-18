# CLI reference

For operators choosing a command. `flowcrew --help` prints the public syntax and `flowcrew <command> --help` (or `-h`) one
command's; asking for help never runs the command, whatever else is on the line. `flowcrew --version` prints the installed version.
Install the command with the [getting started](getting-started.md) instructions.
Angle-bracket values below are placeholders. Detailed lifecycle and execution boundaries
belong to [operations](operations.md).

## Setup and start

| Command | Behavior |
|---|---|
| `flowcrew setup <brief> [--project <dir>] [--backend codex\|claude] [--config <file>] [--template <name>] [--requester <session>]` | Admit a run, pin its runtime and prepare its project copy (bound to the calling Claude Code or Codex session unless `--requester` says otherwise); print `run` without launching work |
| `flowcrew start <run-id>` | Launch exactly the record returned by setup; print `run` and `operation` |

The project defaults to cwd. See [configuration](configuration.md) for configuration selection and backend/model/effort precedence.
`--requester` is optional frontend identity, not a launch prerequisite. Without it, setup run inside Claude Code binds the
run to the calling session as `claude:<id>` from `CLAUDE_CODE_SESSION_ID`, and inside Codex as `codex:<id>` from `CODEX_SESSION_ID`,
when that value forms a valid requester; an explicit `--requester` always wins, with both variables present setup binds neither and
prints a copyable `--requester` line for each, and with no usable variable the run is unbound
([session binding](session-push.md#status-and-session-binding)).
Brief input is a file path, not stdin. All options above belong to setup; start takes only
the returned run id and never rereads the brief file.

Setup reports `run`, the brief path and SHA-256 `briefDigest`, selected project, declared
command IDs, the [role template](configuration.md#role-templates), effective role settings and the host-rights execution boundary. It executes
no provider or declared command and establishes no validation result. Review this result
before starting. To change the brief, project or options, cancel and land the prepared run,
then run setup again. A prepared but unstarted run can be cancelled and landed.
Setup failures that created a record report its run id for inspection and cleanup.
If creation cannot be confirmed, setup reports the attempted id as unconfirmed, retains
its directory and exits 3. Inspect status when the store is readable; cancel and land a
confirmed record. Do not retry creation into that address or delete it as an empty attempt.
Setup preserves the failure class: invalid input exits 2, conflict exits 1, and
unavailable or unknown exits 3, including failures after creation.
Retired declaration keys produce an advisory on stderr ([configuration](configuration.md)).

## Read and steer

| Command | Behavior |
|---|---|
| `flowcrew monitor [--port N] [--host H] [--store-root DIR ...] [--background]` | Serve the GET-only dashboard and print its URL (default `http://127.0.0.1:8795`); when one already serves the same stores on that host and port, print its URL and exit 0. With `--background` the server runs detached, so it keeps serving after the command returns and after the tool call or shell that ran it ends; the command prints the same URL line once the server answers, or exits nonzero with the reason |
| `flowcrew status [<run-id> [--brief]]` | Inspect one run, print its stored brief with `--brief`, or list runs across projects in the selected store |
| `flowcrew guide <run-id> <text>` | Queue author context without interrupting |
| `flowcrew cancel <run-id>` | Record cancellation and end the run; safe to repeat ([stopping](operations.md#inspect-guide-and-stop), [wait/refusal](operations.md#runtime-pin-and-restart), [delivery](operations.md#the-delivery)) |
| `flowcrew resume <run-id>` | Continue parked or interrupted work using the original runtime pin ([how a run ends](brief-contract.md#rounds-and-delivery)) |
| `flowcrew land <run-id> [--accept-unmet C3=reason ...]` | Free an ended run's space: delete its working bytes, keep its delivery unchanged and print where it is; record human acceptance of unmet criteria. A run parked with `attempt_failed` is ended first ([details](operations.md#free-the-space)) |

Repeat `--accept-unmet 'C3=reason'` for each criterion the human accepts as unmet. See [human acceptance](operations.md#human-acceptance) for what is recorded and where it shows.

```text
flowcrew land <run-id> --accept-unmet 'C3=Accept plateau at 0.842'
```

Without `--port`, monitor starts at 8795 and takes the next port while other programs or other stores' dashboards
hold one. With `--port`, a port held by anything else is an error. A dashboard started by an earlier release is not recognised.

Monitor uses the same default store as the CLI. Repeat `--store-root DIR` to read
multiple stores; supplying roots replaces the default. Stop the foreground server with
Ctrl-C; a `--background` server has no terminal, so stop it by its process (it holds the port it printed). The dashboard is read-only; act in the owning Claude Code or Codex session.

Guidance delivery, its `pending` and `delivered` states, and which runs refuse guide and resume are described in [operations](operations.md#inspect-guide-and-stop).
Prepare a new run with retained outputs as inputs to change workflow structure.

After a run ends, status shows `deliveryPending` until its delivery is written, then `deliveryPaths` says where. See [the delivery](operations.md#the-delivery) for what it holds and for applying the patch.

## Status output

An explicit id emits the status object, including `briefDigest` and `sourceProject`.
`flowcrew status <run-id> --brief` prints the stored brief bytes until land removes them; while setup is still
preparing the run it says so instead.
With no id, stdout is a JSON array of Result
objects (`{ok: true, value: ...}` or `{ok: false, kind, detail, run}`), one per recorded run
in the selected store, sorted by run name. Inspect failures in that array; an empty array can
mean the selected store has no recorded runs or its database is unavailable.

| Field | Meaning |
|---|---|
| `briefDigest`, `sourceProject`, optional `preparationReason` | Brief identity, original project and any setup refusal reason; the digest remains after land |
| `run`, `identity`, `journalCursor`, `statusSince` | Run/pin authority and committed event positions; statusSince is a cursor, not a timestamp |
| `status`, `currentStage`, `stopReason`, `attention` | Current availability, active stage and why operator attention is needed |
| `journalStatus` | The committed workflow lifecycle, separate from current controller availability |
| `focus` | The stage to look at, decided from journal facts: the running stage, the stage a parked run stopped at, or a stage needing correction; `null` when none. It can be set when `currentStage` is `null` |
| optional `delivery` | What is known about the delivered tree of an ended run: `check` (`passed`, `not_passed` or `none`) and `review` (`none`, `no_failure`, `failures` or `unavailable`), defined in the [brief contract](brief-contract.md#rounds-and-delivery). Absent while the run is not ended. `land` prints the same object as `verification`. Readers that ignore unknown fields keep working |
| optional `deliveryPaths` | Where the delivery is: `directory`, `patch` (its `changes.patch`) and, when a review answered, `reviews` (its `reviews.json`: what every answered review reported), all absolute. Present once the ended run's delivery is written, and unchanged by land ([the delivery](operations.md#the-delivery)) |
| optional `deliveryPending` | The live processes still writing an ended run's delivery. While present, the run is not reported as ended; it goes away with them |
| optional `checks` | Each required command's `id` and `exit` code on the tree an ended run delivered, or a parked run stopped at; `exit` is `null` when the command has none |
| optional `lastCheck` | The last completed check, also while a later round or a review runs: its `round`, and `checks` with each required command's `id` and `exit` code (`null` when it ended without one) |
| optional `acceptedUnmet` | Human acceptance recorded by `land --accept-unmet`: `criterionId`, `status`, `evidence`, `reason` and `at` of each ([human acceptance](operations.md#human-acceptance)) |
| optional `authorResult` | The result label the author of the delivered (or latest checked) round claimed. It is a claim; nothing verifies it |
| optional `acceptedRound` | The latest round that passed the check |
| optional `lastReview` | The last review that answered, also while a later round runs: the `round` whose tree it saw (absent when no checked round left that tree), `failures` (how many reproducible failures it reported; these go back to the author) and `notes` (how many other findings it left for you). Absent when no review answered |
| optional `advisoryFindings` | Things to check before accepting, each `{text, criterionIds}`: what the last review that answered reported, or why a review reported nothing (`criterionIds` empty), and for stored review verdicts of earlier releases the advisory findings of an accepting one. Absent when there are none. The monitor and the end-of-run message show the same list, led by the delivery and result claim |
| optional `reviewFindings` | The findings `lastReview` counts and `advisoryFindings` starts with, failures first, in parts, each `{text, command, output}`. One with both `command` and `output` is a failure, and its text starts `Review failure`; any other starts `Review note` |
| optional `checkpoints` (v4) | Count of safe saved checkpoint records and latest save time (`latestAt`); a run starts at count 0 with null time; projections older than this field omit it |
| optional `attention.cause` (v4) | `resume_refused` recorded by the activation parking owner when resume preparation fails before workflow entry; never inferred from detail text |
| `step` | Declared command ID or author/review attempt in `label`, start time and elapsed milliseconds; nullable when unavailable |
| `usage` | Known/partial/unknown usage, invocation count, active duration, available token/cost facts and raw references |
| `host`, `authority` | Observed host availability, execution boundary, declared content facts and effective settings when recorded |
| `notification`, optional `requester` | Session binding; transport is unobserved, not proof of delivery. `notification.delivery` and `notification.channel` are the recorded [outcomes](session-push.md#delivery-outcome) of the message to the session and of the notification command |
| optional `reopen` | How to [open the bound session again](session-push.md#reopening-the-session): `command`, and `remote` while the session has a Remote Control link. Computed when read; not in `status.json` |
| optional `interruption` | `interrupted` or `interrupted by restart` with the exact manual resume command |
| optional `reclaimed` | When land deleted the run's bytes (`at`) and the delivery directory (`delivery`) |
| optional `heldBytes` (v4) | Historical retained-byte measurement, displayed unchanged until cleanup completes; new endings do not measure directories |
| optional `heldSpacePending` (v4) | True for ended, unlanded runs with unmeasured retained space. `heldBytes` is absent; status, ending and cancel do not schedule measurement. Unmeasured space is never shown as zero |
| optional `retainedPaths` (v4) | Paths of the retained `run` record, `project` copy, `work` root and runtime `pin` for unmeasured space; the existing reclaim owner supplies these paths |
| optional `title` (v4) | Declared brief frontmatter `title`, otherwise its first `# ` heading; absent when neither exists. The dashboard falls back to the run ID. |
| optional `stages` | The author stage, and the review stage when the brief declares one: ID and role (`work` and `review`; runs of 0.12.x recorded the review's as `gate`), purpose (`work` or `review`), dependencies, goal, instruction (work only), commands, revision, state, engine-attempt count (one per round for the author), last ending, a stored verdict (`null` for new runs), and nullable start/settlement times. |
| optional `stages[].segments` | Recorded invocation and pause intervals: `kind`, nullable `startedAt` and `endedAt`; attempt intervals also carry engine `attempt`, `invocation` and recorded `ending` when settled. Historical aggregate intervals may carry `elapsedMs` from the measured step, so reading later does not extend recorded time. Continuations share an attempt ID; `attempts` counts distinct engine attempts. `startedAt: null` means an older projection did not retain the try time; an `ending` still records its outcome. |
| optional `stages[].summary` | The stage's own work summary or review reason, verbatim; no run-level summary substitution. |
| optional `stages[].commandProgress` | While the check runs: the author stage's required command IDs with addressed reservation/receipt states: `passed`, `running`, `not_started`, `failed` or `unfinished`. A historical command receipt with a base result carries `basis` (`pre-existing` or `introduced`; see the [brief contract](brief-contract.md#required-commands-that-already-fail-on-the-base)) and is retained after settlement; `source` and `reused` appear only in files written by earlier releases. |
| optional `guidance` (v4) | Each accepted guide's `guide` ID and `state` (`pending` or `delivered`, defined in [operations](operations.md#inspect-guide-and-stop)); delivered entries identify the author `invocation` (`run`, `stage`, `attempt`, invocation number). |
| optional `activity` (v4) | The latest execution `invocation` per author or review stage or declared command: `source` (`author`, `review` or `command`), `stage`, optional declared `command` ID, `state` (`current` or `ended`), nullable `lastEventAt`, `lastTool`, `summary`, and `toolRunning`. `observation` is `unknown`, `observing`, `progress` or `quiet`. Only recorded tool events or command stream modification times set `lastEventAt`; provider chatter and controller polls never do. Ended records retain observations; they do not claim current progress. |
| optional `activity[].notice` (v4) | One advisory `cursor` and `message` per quiet episode. This cursor identifies a row in the activity table, independently of `journalCursor`. A later quiet episode has a new cursor. A current quiet record reaches the dashboard's attention display and the session notice projection. Lifecycle `attention`, `stopReason` and execution policy stay unchanged. |
| optional `commandActivity` | Compatibility view of open engine-command observations; historical journal rows retain their quiet notices. New advisory notices appear only in `activity`, so older readers never confuse their IDs with journal cursors. New consumers read `activity` for author, review and command facts together. Activity uses an advisory SQLite table outside the decision journal; a failed activity write is logged and ignored. |
| optional `plan` | Current revision and pending definitions for inspection. Guidance supplies text to an author; it cannot replace the graph. |
| optional `startedAt`, `lastActivityAt`, `endedAt` | When setup admitted the run, latest committed fact time and lifecycle end. The run time shown to people counts from the earliest `stages[].startedAt` instead, when the first session started. Publication/poll time does not advance activity. No age implies a stuck verdict. |

For snapshot versions, record compatibility and continuation after upgrading, see
[runtime pin and restart](operations.md#runtime-pin-and-restart).

The publisher alone writes journal facts to this file. CLI status/list reads those
facts from the journal and applies a read-only availability overlay to stdout without
rewriting `status.json`. The monitor and session hook read v4 files and apply the same overlay.
A static file is a timestamped publication, not continuous liveness proof.

Controller availability and recorded-group closure are separate: a dead controller can
leave a live owned group. `host.activation` carries the controller identity and its
active/inactive/unknown observation with `checkedAt`. For v4, public readers show a dead
controller as `interrupted` and unavailable observation as `unknown`; the producer file
can still say `running`. A changed recorded boot exposes `interrupted by restart` when continuation is eligible.
`journalStatus` retains the committed lifecycle; `statusSince` is its journal cursor.
Displayed stage states belong to public output; v4 files
carry journal stage dispositions. New output for a run that is not running has no
current stage or step. Historical files may retain a parked current stage. Continuation is
manual. Status exits zero for valid inspection of failed/cancelled runs.
Unknown or partial usage must remain visibly unknown or partial.

Maintenance waits and unconfirmed-exit recovery are described in [operations](operations.md#runtime-pin-and-restart).

## Exits and storage

Successful operations normally emit JSON. When the reader of stdout or stderr closes early, as in `flowcrew status | head -1`, the
command still finishes and keeps its exit code; only the output ends. Exit 0 means the
operation succeeded, not that the deliverable passed. Exit 1 is conflict/refusal or a
reported unsuccessful operation; 2 is invalid input, including a
required run id that is omitted or an id that names no run; 3 is unavailable, unknown or
`not_confirmed_closed` or in-progress. Inspect stdout/stderr and current status before retrying an uncertain
operation. Unit entry returns a parked conclusion with exit 3 when no closure/claim obligation
is open, including accounting-only attention; an open closure/claim obligation on
non-final work is a refusal (1). Final entry returns the retained
conclusion even with cleanup attention: completed work exits 0, failed or cancelled
work exits 1. An unexpected exception during an operation is an unknown outcome (3); one that escapes the CLI entry exits 2. Repeated cancel of ended work,
resume of active work, and successful reclaim reruns are idempotent successes. A recorded cancel
returns exit 0 with closure or reconciliation details in its response. Status lists any open obligations.

[Configuration](configuration.md#storage-and-runtime) owns storage defaults and overrides.
