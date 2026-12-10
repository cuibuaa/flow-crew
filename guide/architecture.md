# Architecture

For contributors locating the owner of a guarantee. Operator procedures live in
[operations](operations.md); typed model contracts live in [agent protocol](agent-protocol.md).

## Execution and settlement

```mermaid
flowchart LR
  Brief --> Setup[Setup: record, runtime pin and project copy]
  Setup --> Start[Start run id]
  Start --> Work[Fresh author session]
  Work --> Check[Check: every required command]
  Check -->|fails, time remains| Work
  Check -->|fails, no run duration| Park[Parked for the operator]
  Check -->|passes| Review[Review, only if the brief declares it]
  Review -->|reproducible failure, time remains| Work
  Review --> Deliver[Delivery]
  Check -->|passes| Deliver
  Deliver --> Records
```

The brief declares criteria, resources, exact commands and result labels. Setup validates configured roles and declared
commands. The core runs one [round](brief-contract.md#rounds-and-delivery) at a time, and routes on recorded facts:
command exit states, the time left and the review's reproducible findings. Settlement owns answer validity; routing
consumes settled facts without revalidating them against a newer grammar. See [upgrade behavior](operations.md#runtime-pin-and-restart).

### Why the check alone decides

Measurements made while designing this loop:

- On 11 AlgoTune optimisation tasks, one extra fresh Codex session beat a single bare Codex session on all 11. The
  unreleased scored loop trailed that by about 0.19 in log-speedup: it spent time measuring and reviewing, and selection
  by score picked the wrong candidate.
- Resuming the first session instead of starting a fresh one gained nothing and used 2.3 times the input tokens.
- On 40 SWE-bench Verified patches, neither a read-only model review (it rejected 1 of 17 wrong patches) nor a
  test-writing review (it rejected 16 of 17 wrong and 22 of 23 right ones) separated right from wrong. Review plus
  repair ended with 22 of 40 correct, the same as the same extra time without review, at 2.3 times the tokens.

They are small samples of two benchmarks with one model family, not a general guarantee. They are why each round is a
fresh session, no model takes part in pass or fail, scores are not compared, and review is off unless a brief asks.

Provider adapters decode their native stdout incrementally. One decoder supplies live
activity, the final answer and usage; provisional tool, message and turn events do not bypass
closure, content or schema authentication. Activity summaries are at most 200 characters
and omit command arguments, message bodies and environment values.

Claude uses stream-json input and output. It sends the initial prompt as a user message.
A single reader consumes new raw-file bytes while the provider runs; it needs no filesystem watcher. Final
decoding or native exit closes stdin. The final root result ends the invocation: Claude
gets 2 s to exit, then the owner is closed. Codex keeps exec with its configuration and rules isolation
flags. Both backends follow the same [guidance delivery contract](operations.md#inspect-guide-and-stop).

## Owners

| Boundary | Responsibility |
|---|---|
| `contract/` | Strict brief/runtime/plan/answer grammars and canonical status decoding |
| `core/` | Admission, round routing, invocation and command reservation, and settlement |
| `exec/` | Output facts and settings, invocation composition, provider adapters and command execution |
| `records/` | SQLite event/current authority, immutable evidence, checkpoints, runtime pin and preservation |
| `host/` | Native process identity, invocation containment and closure, detached Node supervisor and operation workers |
| `ops/` | CLI composition, setup, control, status and land |

Code lives under `rewrite-src/`. Monitor readers consume canonical status; the standalone
session hook uses the same decoder without invoking the CLI or SQLite.

## Isolation and process recovery

Setup copies the project, including ignored working files, and snapshots declared inputs. Absolute inputs remain at their declared locations. See [preparation](operations.md#preparation-and-command-evidence) for source Git handling.
All authors, providers and commands run with host-account rights. Declared inputs and
outputs define content checks and retained evidence. Frozen-input audits detect changes
at observation boundaries; review project changes are rejected. Same-account programs
can still reach other host paths. The full limits are in
[operations](operations.md#platform-boundaries).

The detached Node supervisor survives launcher exit. Recorded boot/start/group identities distinguish owners from reused PIDs. See [platform boundaries](operations.md#platform-boundaries) for descendant closure and [restart](operations.md#runtime-pin-and-restart) for recovery.

## Runtime and records

Execution and continuation use the run's verified runtime copy. Status, cancel and land use the installed package's compatible record readers and maintenance operations. See [runtime pin and restart](operations.md#runtime-pin-and-restart).
Evidence/checkpoints use immutable content identities. Publication of a derived view
never retracts an already committed event.

See [preservation](operations.md#preserve-and-reclaim) for reclamation and [held space](operations.md#held-space-of-ended-runs) for retention reporting.
