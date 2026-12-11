import { commandContext } from '../exec/policy.js';
import { mkdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { idSchema, type DeclaredCommand, type Hash, type Ref, type Result } from '../contract/brief.js';
import type { CommandExecution, CommandKey, CommandReceipt, Owner, Reservation, Writer, ProcessReceipt } from '../contract/runtime.js';
import { launchInvocation, type ProcessPorts } from '../host/process.js';
import { captureGeneration, hashInputs, contentDelta, type ContentScope } from '../records/content.js';
import { publishedEvidence } from '../records/evidence.js';
import { readCommand, commitCommand } from '../records/state.js';
import { readExecution } from '../records/state.js';

/** One immutable declaration and run-local invocation reservation. */
export interface CommandRequest {
  readonly command: DeclaredCommand;
  readonly key: CommandKey;
  readonly reservation: Reservation;
  /** `performance.now()` reading at which the run's time ends; the command is cancelled then. Absent when the brief bounds no run. */
  readonly runDeadline?: number;
}
/** Execution resources without retry or publication policy. */
export interface CommandContext {
  readonly scope: ContentScope;
  readonly writer: Writer;
  readonly process: ProcessPorts;
  readonly abort: AbortSignal;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
export const commandDeclarationIdentity = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

/** Identify exact declaration, tree, input identities and fixed run context. The tree is read from the project unless the caller
 * passes the capture it already holds (its recorded hash; the manifest was published with it). Only the inputs the command
 * declares are read: the key binds no others. */
export async function identifyCommand(command: DeclaredCommand, scope: ContentScope, stored?: CommandKey['execution'], held?: Hash): Promise<Result<CommandKey>> {
  if (!scope.brief.declaration.commands.some(value => same(value, command)))
    return { ok: false, kind: 'conflict', detail: 'Command differs from operator declaration' };
  const indices = command.inputs.map(id => scope.brief.declaration.inputs.findIndex(input => input.id === id));
  if (indices.some(index => index < 0)) return { ok: false, kind: 'invalid', detail: 'Undeclared command input' };
  const tree = held ? await publishedEvidence(scope.journal, held) : await captureGeneration(scope);
  if (!tree.ok) return tree;
  const inputs = await hashInputs(scope, indices);
  if (!inputs.ok) return inputs;
  const execution = commandContext(scope.authority, command, stored?.id ?? `exec_${randomUUID()}`);
  if (stored && !same(stored, execution)) return { ok: false, kind: 'conflict', detail: 'Stored command context differs from policy' };
  return {
    ok: true, value: {
      generation: tree.value, execution, tree: tree.value.sha256, declaration: commandDeclarationIdentity(command),
      inputHashes: inputs.value.map(ref => ref.sha256),
      context: commandDeclarationIdentity({
        layout: scope.layout, journal: scope.journal.root, brief: scope.brief.digest,
        inputBaseline: scope.inputBaseline, outputBaseline: scope.outputBaseline, authority: scope.authority, execution
      })
    }
  };
}

/** Reuse or execute one authenticated reservation and commit its direct receipt. */
export async function runDeclaredCommand(request: CommandRequest, context: CommandContext): Promise<Result<CommandReceipt>> {
  const { scope, writer } = context;
  if (!idSchema.safeParse(request.reservation.identity).success)
    return { ok: false, kind: 'invalid', detail: 'Invalid reservation identity' };
  if (writer.journal.root !== scope.journal.root || writer.kind !== 'execution')
    return { ok: false, kind: 'conflict', detail: 'Command writer scope mismatch' };
  // Fresh read: the key must still describe the bytes this command is about to run on.
  const identified = await identifyCommand(request.command, scope, request.key.execution);
  if (!identified.ok) return identified;
  if (!same(identified.value, request.key) || !same(request.key, request.reservation.key))
    return { ok: false, kind: 'conflict', detail: 'Command identity changed before execution' };
  const recorded = await readCommand(scope.journal, request.key);
  if (!recorded.ok) return recorded;
  const reservation = recorded.value;
  if (!reservation || reservation.identity !== request.reservation.identity || !same(reservation.key, request.reservation.key)
    || !same(reservation.invocation, request.reservation.invocation))
    return { ok: false, kind: 'conflict', detail: 'Reservation not authenticated' };
  if (reservation.state === 'committed') {
    if (reservation.receipt.command !== request.command.id)
      return { ok: false, kind: 'conflict', detail: 'Committed command identity mismatch' };
    return { ok: true, value: reservation.receipt };
  }
  // The journal conservatively folds unresolved reservations as uncertain; only the fresh reserve return authorizes this execution.
  if (request.reservation.state === 'uncertain') return { ok: false, kind: 'unknown', detail: 'Uncertain reservation cannot execute' };
  if (request.reservation.state !== 'reserved') return { ok: false, kind: 'conflict', detail: 'Reservation state mismatch' };
  const invocation = reservation.invocation;
  if (invocation.charge !== 'command' || invocation.address.run !== scope.layout.location.run)
    return { ok: false, kind: 'conflict', detail: 'Invalid command invocation' };
  let scratch: string;
  try {
    if (!request.key.execution) return { ok: false, kind: 'invalid', detail: 'Command reservation lacks effective execution context' };
    scratch = request.key.execution.scratch;
    await mkdir(resolve(scratch, '..'), { recursive: true });
    await mkdir(scratch); // One execution owns its reserved context.
  } catch (error) {
    return { ok: false, kind: (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'conflict' : 'unavailable', detail: String(error) };
  }
  const dispatch = readExecution(scope.journal, invocation);
  if (!dispatch.ok) return dispatch.kind === 'conflict'
    ? {ok:false,kind:'conflict',detail:'Command execution fenced'} : dispatch;
  // One callback records the reservation's limit once through the process writer's queue.
  let limit: Promise<Result<number>> | undefined;
  const io = { onLimit: () => limit ??= context.process.recordProcess({ type: 'command_limit', key: request.key }) };
  const before = request.key.tree;
  // Unlike the command's own limit, the end of the run's time stops it, as a cancellation does.
  const deadline = new AbortController();
  const left = request.runDeadline === undefined ? undefined : request.runDeadline - performance.now();
  if (left !== undefined && left <= 0) deadline.abort();
  const timer = left === undefined ? undefined : setTimeout(() => deadline.abort(), Math.min(Math.max(0, left), 2147483647));
  const measured = await measure(launchInvocation({
    argv: request.command.argv, cwd: scope.layout.project,
    env: request.key.execution!.env, durationMs: request.command.durationMs
  }, context.process, AbortSignal.any([context.abort, deadline.signal]), io), context).finally(() => clearTimeout(timer));
  if (!measured.ok) return measured;
  const { execution, stdout, stderr, refusal } = measured.value;
  // The main command's tree and receipt facts are fixed here, before anything else runs. An output that changed while the tree was
  // read (a writer outside the containment) is a fact of this command and goes into its receipt; any other failure of the
  // observation is a failure of the run, as before.
  const observed = await observeAfter(scope, request.key.generation!);
  if ('ok' in observed) return observed;
  const receipt: CommandReceipt = {
    key: request.key, command: request.command.id, execution, stdout, stderr,
    before, ...observed,
    spent: { durationMs: measured.value.durationMs }, ...(measured.value.owner ? { owner: measured.value.owner } : {})
  };
  const committed = await commitCommand(writer, null, reservation, receipt);
  return !committed.ok ? committed : refusal ?? { ok: true, value: receipt };
}

/** What the command left: its tree and the delta from `from`. Only the capture's `output_changed` (a declared output changed while the tree
 * was read) is the command's `unpinned` result. Every other failure, a `conflict` of any other source included, is returned as it is. */
async function observeAfter(scope: ContentScope, from: Ref): Promise<Pick<CommandReceipt, 'after' | 'delta'> | Pick<CommandReceipt, 'unpinned'> | Extract<Result<never>, { ok: false }>> {
  const after = await captureGeneration(scope);
  if (!after.ok) return after.kind === 'output_changed' ? { unpinned: { detail: after.detail } } : after;
  const delta = await contentDelta(scope.journal, from, after.value);
  return delta.ok ? { after: after.value.sha256, delta: delta.value } : delta;
}

interface Measured {
  readonly execution: CommandExecution; readonly stdout: Ref; readonly stderr: Ref; readonly durationMs: number; readonly owner?: Owner;
  /** The launch refusal when the program never ran to a receipt; the receipt is still recorded, then the refusal returned. */
  readonly refusal?: Extract<Result<never>, { ok: false }>;
}
/** Evidence for a launch that left no process behind: nothing on stdout, the refusal on stderr. */
async function refusalStreams(context: CommandContext, refusal: unknown): Promise<Result<{ readonly stdout: Ref; readonly stderr: Ref }>> {
  const stderr = await context.process.putEvidence(Buffer.from(JSON.stringify({ refusal })));
  if (!stderr.ok) return stderr;
  const stdout = await context.process.putEvidence(new Uint8Array());
  return stdout.ok ? { ok: true, value: { stdout: stdout.value, stderr: stderr.value } } : stdout;
}
/** Describe one launched program as a command receipt does. Unknown/conflicting launches leave no measurement to describe. */
async function measure(launched: Promise<Result<ProcessReceipt>>, context: CommandContext): Promise<Result<Measured>> {
  const spawned = await launched;
  if (!spawned.ok && (spawned.kind === 'unknown' || spawned.kind === 'conflict')) return spawned;
  const process = spawned.ok ? spawned.value : undefined;
  let execution: CommandExecution;
  if (!process) execution = { state: 'not_started', reason: 'preparation_failed' };
  else if (process.state === 'closure_unknown') execution = { state: 'unfinished', reason: 'closure_unknown' };
  else if (process.terminationCause) execution = { state: 'unfinished', reason: process.terminationCause };
  else if (process.state === 'not_started') execution = { state: 'not_started', reason: 'preparation_failed' };
  else if (process.signal !== null) execution = { state: 'unfinished', reason: 'signalled', signal: process.signal };
  else if (process.exit !== null && process.signal === null) execution = { state: 'complete', exit: process.exit };
  else execution = { state: 'unfinished', reason: 'closure_unknown' };
  const streams = process ? { ok: true as const, value: { stdout: process.stdout, stderr: process.stderr } } : await refusalStreams(context, spawned);
  // The evidence of a refused launch could not be written: the refusal that led here stays beside that failure.
  if (!streams.ok) return spawned.ok ? streams : { ...streams, detail: `${streams.detail}; launch refused: ${spawned.kind}: ${spawned.detail}` };
  return { ok: true, value: { execution, ...streams.value, durationMs: process?.durationMs ?? 0, ...(process?.owner ? { owner: process.owner } : {}),
    ...(!spawned.ok ? { refusal: spawned } : {}) } };
}
