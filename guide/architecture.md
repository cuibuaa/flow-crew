# Architecture

For contributors locating the owner of a guarantee. Operator procedures live in
[operations](operations.md); typed model contracts live in [agent protocol](agent-protocol.md).

## Execution and settlement

```mermaid
flowchart LR
  Brief --> Setup[Setup: record, runtime pin and project copy]
  Setup --> Start[Start run id]
  Start --> Work
  Work --> Commands
  Commands --> Gate[Independent gate]
  Gate -->|admitted repair| Work
  Gate --> Settlement
  Settlement --> Records
```

The brief declares criteria, resources, exact commands and allowed results. Setup validates configured roles and declared commands for the [fixed workflow](brief-contract.md). The core executes one stage at a time; dependencies do not promise parallel execution. See [upgrade behavior](operations.md#runtime-pin-and-restart).
Independent reviewers run without author guidance. The [answer schema](agent-protocol.md#answers-and-gate-verdicts)
refuses acceptance alongside a declared violation and checks each violation's literal
brief quote. Settlement owns answer validity; routing consumes settled facts without
revalidating them against a newer grammar. Declared command
receipts and output preservation constrain delivery beyond a model's verdict.

Provider adapters decode their native stdout incrementally. One decoder supplies live
activity, the final answer and usage; provisional tool, message and turn events do not bypass
closure, content or schema authentication. Activity summaries are at most 200 characters
and omit command arguments, message bodies and environment values.

Claude uses stream-json input and output. It sends the initial prompt as a user message.
A single reader consumes new raw-file bytes while the provider runs; it needs no filesystem watcher. Final
decoding or native exit closes stdin. The final root result ends the invocation: Claude
gets 2 s to exit, then the owner is closed. Codex keeps exec with its configuration and rules isolation
flags. Antigravity uses streaming JSON and a fresh conversation per invocation. FlowCrew
supplies stage instructions and the answer schema through a temporary custom agent in
invocation scratch. It reads the final root response after `result` and validates it through
the normal settlement path. All backends follow the same [guidance delivery contract](operations.md#inspect-guide-and-stop).

## Owners

| Boundary | Responsibility |
|---|---|
| `contract/` | Strict brief/runtime/plan/answer grammars and canonical status decoding |
| `core/` | Pure admission, scheduling, review/repair decisions, C2 and settlement |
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
at observation boundaries; gate project changes are rejected. Same-account programs
can still reach other host paths. The full limits are in
[operations](operations.md#platform-boundaries).

The detached Node supervisor survives launcher exit. Recorded boot/start/group identities distinguish owners from reused PIDs. See [platform boundaries](operations.md#platform-boundaries) for descendant closure and [restart](operations.md#runtime-pin-and-restart) for recovery.

## Runtime and records

Execution and continuation use the run's verified runtime copy. Status, cancel and land use the installed package's compatible record readers and maintenance operations. See [runtime pin and restart](operations.md#runtime-pin-and-restart).
Evidence/checkpoints use immutable content identities. Publication of a derived view
never retracts an already committed event.

See [preservation](operations.md#preserve-and-reclaim) for reclamation and [held space](operations.md#held-space-of-ended-runs) for retention reporting.
