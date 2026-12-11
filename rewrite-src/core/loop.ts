import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DeclaredCommand, Hash, Id } from '../contract/brief.js';
import { checkReceipts, passingRound, type Check, type RoundCheck } from '../contract/delivery.js';
import type { AttemptAddress, Invocation } from '../contract/runtime.js';
import { intervalOpen, reservationOpen, workAdmission, nextLifecycle, pendingGuidance, readProjection, type JournalPayload } from '../records/state.js';
import { authorActivity, quietObservation, type ExecutionActivity } from '../host/process.js';
import { captureCheckpoint, captureTree, materializeCheckpoint, preserveOutputs, settleFrozenInputs } from '../records/content.js';
import { readEvidence, decodeRefusal } from '../records/evidence.js';
import { identifyCommand } from '../exec/command.js';
import { decideNext, deliveryConclusion, attemptStop, checkFailure, commandPassed, commandPause, type Next } from './decisions.js';
import { reserveInvocation } from './reserve.js';
import { commitDecision } from './commit.js';
import { settle } from './settlement.js';
import type { Result } from '../contract/brief.js';
import { type AttemptReceipt, type AttemptRequest, type CommandReceipt, type Conclusion, type RunProjection, type RunStatusFile, type Writer } from '../contract/runtime.js';
import type { ContentScope } from '../records/content.js';
import type { CommandRequest } from '../exec/command.js';

/** Clock observation within one birth-bound unit; never compares monotonic values across boots. Value only; wall time is evidence, never a quality rule. */
export interface ClockReading {
  readonly at: string;
  readonly monotonicMs: number;
}

/** Runtime ports injected by ops, with no upward import; never permits callbacks to select routes or mint invocations. Result failures remain closed kinds; AttemptReceipt carries execution endings. */
export interface WorkflowPorts {
  attempt(request: AttemptRequest): Promise<Result<AttemptReceipt>>;
  command(request: CommandRequest): Promise<Result<CommandReceipt>>;
  publishStatus(observation: ClockReading, activeElapsedMs: number | null): Promise<Result<RunStatusFile>>;
  recordActivity(activity: ExecutionActivity): void;
  now(): ClockReading;
}

/** One writer/project claim and concrete runtime callbacks for the workflow. */
export interface WorkflowRequest {
  readonly writer: Writer;
  readonly scope: ContentScope;
  readonly ports: WorkflowPorts;
  readonly abort: AbortSignal;
}

/** Dispatch, settle and publish from the admitted frontier after prior owners have been reconciled. */
export async function runWorkflow(request: WorkflowRequest): Promise<Result<Conclusion>> {
  const { writer, scope, ports, abort } = request;
  const loaded = await readProjection(writer.journal);
  if (!loaded.ok) return loaded;
  let projection = loaded.value;
  if (projection.restoring) return { ok: false, kind: 'unknown', detail: 'Checkpoint restoration is incomplete; execution is fenced' };
  const start = ports.now();
  const interval = newId();
  let opened = false;
  let returned: { address: AttemptAddress; receipt: AttemptReceipt } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let snapshot: Promise<void> | undefined;
  let observationError: unknown;
  const { runDurationMs, commands: declared } = projection.brief.declaration;
  const required = declared.filter(command => command.required);
  let workStarted: number | undefined;
  const workElapsed = () => {
    if (!projection.workStartedAt) return 0;
    const now = ports.now();
    workStarted ??= now.monotonicMs - Math.max(0, Date.parse(now.at) - Date.parse(projection.workStartedAt));
    return Math.max(0, Math.ceil(now.monotonicMs - workStarted));
  };
  const remaining = () => runDurationMs === undefined ? null : Math.max(0, runDurationMs - workElapsed());
  /** The run clock starts with the first author reservation, so every invocation made after it carries the same deadline. */
  const timing = (): AttemptRequest['timing'] => {
    if (runDurationMs === undefined) return undefined;
    const remainingMs = Math.max(1, remaining()!);
    return { remainingMs, runDeadline: workStarted! + runDurationMs };
  };
  const active = new Set<{ activity: ExecutionActivity }>();
  const observe = async () => {
    for (const current of active)
      ports.recordActivity({...current.activity,observation:quietObservation(current.activity,Date.parse(ports.now().at))});
  };
  const elapsed = () => Math.max(0, Math.ceil(ports.now().monotonicMs - start.monotonicMs));
  const publish = async (p: RunProjection) => { await ports.publishStatus(ports.now(), p.intervals.some(intervalOpen) ? (opened ? elapsed() : null) : 0); };
  const refresh = async (): Promise<Result<RunProjection>> => {
    const fresh = await readProjection(writer.journal);
    if (fresh.ok) { projection = fresh.value; await publish(projection); }
    return fresh;
  };
  const commit = async (payloads: readonly JournalPayload[]): Promise<Result<RunProjection>> => {
    const saved = await commitDecision(writer, () => ({ok:true,value:{value:null,records:payloads}}));
    if (!saved.ok) return saved;
    projection=saved.value.projection;
    await publish(projection);
    return {ok:true,value:projection};
  };
  const retain = async (): Promise<Result<RunProjection>> => {
    const fresh = await refresh();
    if (!fresh.ok) { opened = false; return fresh; }
    if (!returned) return fresh;
    const saved = projection.attempts.some(receipt => isDeepStrictEqual(receipt.address, returned!.address))
      ? fresh : await commit([{ type: 'attempt_settled', receipt: returned.receipt }]);
    if (!saved.ok) { opened = false; return saved; }
    if (returned.receipt.closure !== 'dead') opened = false;
    returned = undefined;
    return saved;
  };
  /** Commit a conclusion, with the facts that must not be separated from it, unless cancellation arrived first. A decision
   * function may answer null: the run is not done after all. */
  function finish(conclusion: Conclusion, facts?: readonly JournalPayload[]): Promise<Result<Conclusion>>;
  function finish(decide: (p: RunProjection) => Result<Conclusion | null>, facts: readonly JournalPayload[]): Promise<Result<Conclusion | null>>;
  async function finish(decide: Conclusion | ((p: RunProjection) => Result<Conclusion | null>),
    facts: readonly JournalPayload[] = []): Promise<Result<Conclusion | null>> {
    const closed=await commitDecision(writer,p=> {
      const decision=typeof decide === 'function' ? decide(p) : {ok:true as const,value:decide};
      if (!decision.ok) return decision;
      const fenced=p.status === 'cancelled' || p.intents.some(intent=>intent.kind === 'cancel');
      const final: Conclusion | null = fenced ? {status:'cancelled',reason:'cancelled',detail:'cancelled'}
        : p.conclusion && nextLifecycle(p.status,'run') === null ? p.conclusion : decision.value;
      const records: JournalPayload[] = final && !fenced ? [...facts] : [];
      if (final && opened) records.push({type:'active_time_closed',interval,spentMs:elapsed()});
      if (final && (!p.conclusion || nextLifecycle(p.status,'run') !== null)) records.push({type:'lifecycle',conclusion:final});
      return {ok:true,value:{value:final,records}};
    });
    if (!closed.ok) return closed;
    projection=closed.value.projection;
    if (closed.value.value !== null) opened=false;
    await publish(projection);
    return {ok:true,value:closed.value.value === null ? null : projection.conclusion ?? closed.value.value};
  }
  const attemptConclusion = async (conclusion: Conclusion, receipt: AttemptReceipt): Promise<Conclusion> => {
    const diagnostics: string[] = [];
    for (const ref of receipt.evidence) {
      const bytes = await readEvidence(writer.journal, ref);
      if (!bytes.ok) { diagnostics.push(`${bytes.kind}: ${bytes.detail}; diagnostic ${ref.path}`); continue; }
      const refusal = decodeRefusal(bytes.value);
      if (refusal) diagnostics.push(`${refusal.kind}: ${refusal.detail}; diagnostic ${ref.path}`);
    }
    return { ...conclusion, detail: [conclusion.detail, ...diagnostics].join('; ') };
  };
  const execute = async (): Promise<Result<Conclusion>> => {
    await publish(projection);
    const admission = workAdmission(projection);
    if (!admission.ok) return admission;
    if (admission.value !== null) return { ok: true, value: admission.value };
    if (projection.intervals.some(intervalOpen) || projection.reservations.some(reservationOpen)
      || projection.owners.some(item => !isDeepStrictEqual(item.owner, writer.owner) && (item.state === 'live' || item.state === 'unknown'))
      || projection.invocations.some(invocation => invocation.address.kind === 'stage' && invocation.charge !== 'command'
        && !projection.closedInvocations.some(closed => isDeepStrictEqual(closed, invocation))
        && !projection.attempts.some(receipt => isDeepStrictEqual({ kind: 'stage', ...receipt.address }, invocation.address))))
      return { ok: false, kind: 'unknown', detail: 'Unresolved execution ownership, invocation, reservation or time' };
    const opening = await commit([{ type: 'active_time_opened', interval: { id: interval, owner: writer.owner,
      openedAt: start.at, spentMs: null } }]);
    if (!opening.ok) return opening;
    opened = true;
    // This is an observation cadence, never a verdict timeout. Slow callbacks cannot overlap.
    timer = setInterval(() => {
      if (snapshot) return;
      snapshot = (async () => {
        await observe();
        const fresh = await readProjection(writer.journal);
        if (fresh.ok) await publish(fresh.value);
      })().catch(error=>{observationError=error;}).finally(() => { snapshot = undefined; });
    }, 5000);
    timer.unref();
    // The tree capture this loop step already holds, if any: set by a command's after-read and dropped whenever something that can
    // write may have run since. Every other boundary reads the project itself.
    let held: Hash | undefined;
    const cancelled: Conclusion = { status: 'cancelled', reason: 'cancelled', detail: 'cancelled' };
    const commands = async (declared: readonly DeclaredCommand[], address: Parameters<typeof reserveInvocation>[0]['address']):
      Promise<Result<readonly CommandReceipt[] | Conclusion>> => {
      const receipts: CommandReceipt[] = [];
      const runDeadline = timing()?.runDeadline;
      for (const command of declared) {
        if (abort.aborted) return { ok: true, value: cancelled };
        // Each scheduled request gets a new execution identity. Only its reservation may be reused.
        const key = await identifyCommand(command, scope, undefined, held);
        if (!key.ok) return key;
        const fresh = await refresh();
        if (!fresh.ok) return fresh;
        const reserved = await reserveInvocation({ charge: 'command', address, command: { id: command.id, key: key.value },
          activeInterval: interval }, projection, writer);
        if (!reserved.ok) return reserved;
        const paid = await refresh();
        if (!paid.ok) return paid;
        if (reserved.value.kind === 'stop') return { ok: true, value: reserved.value.conclusion };
        if (reserved.value.kind === 'reused') { receipts.push(reserved.value.receipt); continue; }
        if (!reserved.value.reservation) return { ok: false, kind: 'invalid', detail: 'Command has no reservation' };
        if (abort.aborted || projection.intents.some(intent => intent.kind === 'cancel')) return { ok: true, value: cancelled };
        held = undefined;
        const measured = await ports.command({ command, key: key.value, reservation: reserved.value.reservation,
          ...(runDeadline === undefined ? {} : { runDeadline }) });
        if (!measured.ok) {
          const fresh = await refresh();
          if (!fresh.ok) return fresh;
          opened = false;
          return measured;
        }
        if (!isDeepStrictEqual(measured.value.key, key.value) || measured.value.command !== command.id)
          return { ok: false, kind: 'invalid', detail: 'Command receipt differs from requested identity' };
        receipts.push(measured.value);
        // Its after-read was taken once the process group was proven closed; an unproven group means nothing is held.
        if (!(measured.value.execution.state === 'unfinished' && measured.value.execution.reason === 'closure_unknown')) held = measured.value.after;
        const recorded = await refresh();
        if (!recorded.ok) return recorded;
        const pause = commandPause(projection.run, measured.value);
        if (pause) return { ok: true, value: pause };
      }
      return { ok: true, value: receipts };
    };

    /** The check: every required command on the tree the author session left. Pass is every one exiting zero. */
    const check = async (author: AttemptReceipt): Promise<Result<Conclusion | null>> => {
      // The tree the session left is the one settlement pinned, before any command wrote to it.
      const unchanged = projection.checkpoints.find(item => isDeepStrictEqual(item.address, author.address))!.tree === author.before;
      const measured = await commands(required, { kind: 'stage', ...author.address });
      if (!measured.ok) return measured;
      if ('status' in measured.value) return finish(measured.value);
      const frozen = await settleFrozenInputs(scope);
      if (!frozen.ok) return frozen;
      if (frozen.value.state === 'quarantined')
        return finish({ status: 'failed', reason: 'isolation_refused', detail: 'Frozen restoration not proven' });
      const checkpoint = await captureCheckpoint(scope, author.address, projection.materialized?.checkpoint ?? projection.checkpoints.at(-1)?.id ?? null,
        'safe', [], frozen.value.inputs);
      if (!checkpoint.ok) return checkpoint;
      const changed = frozen.value.state === 'restored' ? 'A required command changed a frozen input; it was restored.' : undefined;
      const result: Check = !required.length ? 'none'
        : measured.value.length === required.length && measured.value.every(commandPassed) ? 'passed' : 'failed';
      const round: RoundCheck = { round: (projection.rounds?.length ?? 0) + 1, address: author.address, checkpoint: checkpoint.value.id,
        check: result, ...(unchanged ? { unchanged: true as const } : {}), ...(changed ? { detail: changed } : {}) };
      // Time left, the operator takes over for either of two facts: the session changed nothing and no tree has passed, so another
      // one has nothing new to start from; or the check failed with no run duration to bound a retry.
      const parks = remaining() !== 0 && (unchanged && !passingRound([...(projection.rounds ?? []), round])
        || result === 'failed' && runDurationMs === undefined);
      // A run that parks here has an author stage still to do.
      const facts: JournalPayload[] = [{ type: 'checkpoint', checkpoint: checkpoint.value }, { type: 'round_checked', ...round },
        { type: 'stage_settled', stage: author.address.stage, state: parks ? 'pending' : 'settled', evidence: [] }];
      if (!parks) {
        const recorded = await commit(facts);
        return recorded.ok ? { ok: true, value: null } : recorded;
      }
      const failure = await checkFailure(writer.journal, projection, measured.value, changed);
      return finish({ status: 'parked', reason: 'attempt_failed', detail: `Round ${round.round}: `
        + (result === 'failed' ? 'the check failed' : 'there is no check to pass')
        + (unchanged ? ` and the author session (${author.ending}) left the tree unchanged` : '') + `.\n${failure.detail}\n`
        + `flowcrew resume ${projection.run} runs another round from this tree; flowcrew land ${projection.run} delivers the current tree as it is.` }, facts);
    };

    /** Put the tree about to be reviewed or delivered back in the project, if a later round left something else. */
    const placePassing = async (): Promise<Result<null>> => {
      const passing = passingRound(projection.rounds ?? []);
      if (!passing) return { ok: true, value: null };
      const checkpoint = projection.checkpoints.find(item => item.id === passing.checkpoint);
      if (!checkpoint) return { ok: false, kind: 'invalid', detail: 'The passing round has no checkpoint' };
      const tree = await captureTree(scope);
      if (!tree.ok) return tree;
      if (tree.value === checkpoint.tree) return { ok: true, value: null };
      const restored = await materializeCheckpoint(scope, writer, checkpoint);
      if (!restored.ok) return restored;
      const fresh = await refresh();
      return fresh.ok ? { ok: true, value: null } : fresh;
    };

    /** Deliver the last tree that passed the check, otherwise the current tree. Null means a new fact asks for another step. */
    const deliver = async (): Promise<Result<Conclusion | null>> => {
      const placed = await placePassing();
      if (!placed.ok) return placed;
      const outputs = await preserveOutputs(scope);
      if (!outputs.ok) return outputs;
      const last = projection.rounds?.at(-1);
      const failure = await checkFailure(writer.journal, projection, last ? checkReceipts(projection.reservations, last.address) : [], last?.detail);
      return finish(p => {
        const next = decideNext(p, remaining());
        if (!next.ok) return next;
        if (next.value.kind === 'stop') return { ok: true, value: next.value.conclusion };
        if (next.value.kind !== 'deliver') return { ok: true, value: null };
        return { ok: true, value: deliveryConclusion(p, outputs.value, remaining() === 0, failure) };
      }, [{ type: 'outputs_preserved', receipt: outputs.value }]);
    };

    /** One fresh author or review session. */
    const session = async ({ stage, context }: Extract<Next, { kind: 'stage' }>): Promise<Result<Conclusion | null>> => {
      const guidance = stage.purpose === 'gate' ? [] : pendingGuidance(projection);
      const address: AttemptAddress = { run: projection.run, stage: stage.id, attempt: newId(), invocation: 1 };
      const role = projection.launch.roles.find(role => role.id === stage.role);
      if (!role) return { ok: false, kind: 'invalid', detail: 'Unknown stage role' };
      if (stage.purpose === 'gate') {
        const placed = await placePassing();
        if (!placed.ok) return placed;
      }
      const reserved = await reserveInvocation({ address: {kind:'stage', ...address}, charge: guidance.length ? 'continuation' : 'work',
        activeInterval:interval }, projection, writer);
      if (!reserved.ok) return reserved;
      const recorded = await refresh();
      if (!recorded.ok) return recorded;
      if (reserved.value.kind === 'stop') return finish(reserved.value.conclusion);
      if (reserved.value.kind !== 'reserved') return { ok:false, kind:'invalid', detail:'Model invocation cannot reuse a command' };
      const invocation: Invocation = reserved.value.invocation;
      const running = await commit([{ type: 'stage_settled', stage: stage.id, state: 'running', evidence: [] }]);
      if (!running.ok) return running;
      if (abort.aborted || projection.intents.some(intent => intent.kind === 'cancel')) return finish(cancelled);
      const current: {activity: ExecutionActivity} = {activity:{
        invocation,source:stage.purpose === 'gate' ? 'gate' : 'author',stage:stage.id,state:'current',lastEventAt:null,lastTool:null,
        summary:null,toolRunning:false,observation:'unknown'}};
      active.add(current);
      let invoked: Result<AttemptReceipt>, settled: Awaited<ReturnType<typeof settle>> | undefined;
      try {
        await observe();
        const clock = timing();
        try {
          invoked = await ports.attempt({ ...(held ? {before:held} : {}), ...(clock ? {timing:clock} : {}),
            address, brief:projection.brief, plan:projection.plan, stage, role, invocation, context,
            live:{onActivity:event=>{current.activity=authorActivity(current.activity,event);}},
            ...(guidance.length ? { guidance: guidance.flatMap(intent => intent.kind === 'guide'
              ? [{ intent: intent.id, cursor: intent.expectedCursor, intervention: intent.intervention }] : []) } : {}) });
        } finally { current.activity={...current.activity,toolRunning:false}; }
        if (snapshot) await snapshot;
        // A returned reply is settled before any observation fault surfaces: finished work is durable.
        if (invoked.ok) {
          returned = {address,receipt:invoked.value};
          settled = await settle(projection, invoked.value, writer, scope);
          const retained = await retain();
          if (!retained.ok) return retained;
        } else opened = false;
        if (observationError) throw observationError;
        // Only here is a session marked ended: cadence observations run while its reply settles and must not publish the end first.
        // A provider's turn-end event is observed like any other and ends nothing.
        current.activity={...current.activity,state:'ended'};
        await observe();
      } finally { active.delete(current); }
      if (!invoked.ok) return invoked;
      settled = settled!;
      const receipt = projection.attempts.find(receipt => isDeepStrictEqual(receipt.address, address));
      if (!receipt && settled.ok) return { ok:false, kind:'unknown', detail:'Settlement receipt unavailable' };
      if (projection.conclusion && nextLifecycle(projection.status, 'run') === null) return finish(projection.conclusion);
      const effective = receipt ?? invoked.value;
      const stop = attemptStop(projection, effective, settled);
      return stop ? finish(await attemptConclusion(stop, effective)) : { ok: true, value: null };
    };

    for (;;) {
      held = undefined;
      const fresh = await refresh();
      if (!fresh.ok) return fresh;
      if (projection.status === 'parked' && projection.conclusion) return await finish(projection.conclusion);
      if (abort.aborted) return await finish(cancelled);
      const next = decideNext(projection, remaining());
      if (!next.ok) return next;
      if (next.value.kind === 'stop') return await finish(next.value.conclusion);
      const step = next.value.kind === 'check' ? await check(next.value.receipt)
        : next.value.kind === 'deliver' ? await deliver() : await session(next.value);
      if (!step.ok) return step;
      if (step.value) return { ok: true, value: step.value };
    }
  };
  let outcome: Result<Conclusion>;
  try { outcome = await execute(); }
  catch (error) { outcome = { ok: false, kind: 'unknown', detail: error instanceof Error ? error.message : String(error) }; }
  finally {
    if (timer) clearInterval(timer);
    if (snapshot) await snapshot;
  }
  if (returned) { const retained = await retain(); if (!retained.ok) return retained; }
  if (opened) {
    const closed = await commit([{ type: 'active_time_closed', interval, spentMs: elapsed() }]);
    if (!closed.ok) return closed;
  }
  return outcome;
}
function newId(): Id { return `r_${randomUUID()}`; }
