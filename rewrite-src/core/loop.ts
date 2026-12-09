import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DeclaredCommand, Hash, Id } from '../contract/brief.js';
import { planGraph } from '../contract/plan.js';
import { nextRound, reviewEvaluation, workUsable, type AttemptAddress, type Candidate, type Invocation } from '../contract/runtime.js';
import { readEvents, intervalOpen, reservationOpen, commandInterrupted, workAdmission, nextLifecycle, pendingGuidance, readProjection, type JournalPayload } from '../records/state.js';
import { authorActivity, quietObservation, type ExecutionActivity } from '../host/process.js';
import { branchScope, captureCheckpoint, captureTree, copyProject, placeCandidate, preserveOutputs, restoreTree, settleFrozenInputs } from '../records/content.js';
import { readEvidence, decodeRefusal } from '../records/evidence.js';
import { identifyCommand } from '../exec/command.js';
import { decideNext, decidePublication, reviewCommandEvidence, selectedCommandIds, commandTarget, stageDepends, commandPause, receiptScore, rankCandidates, compareScores, runTimeLimit } from './decisions.js';
import { reserveInvocation, decideRetry, type RetryDecision } from './retry.js';
import { commitDecision } from './commit.js';
import { settle } from './settlement.js';
import type { Result } from '../contract/brief.js';
import { type AttemptReceipt, type AttemptRequest, type CommandReceipt, type Conclusion, type OutputReceipt, type RunProjection, type RunStatusFile, type Writer } from '../contract/runtime.js';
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
  command(request: CommandRequest, scope?: ContentScope): Promise<Result<CommandReceipt>>;
  publishStatus(observation: ClockReading, activeElapsedMs: number | null): Promise<Result<RunStatusFile>>;
  recordActivity(activity: ExecutionActivity): void;
  now(): ClockReading;
  wait(ms: number, abort: AbortSignal): Promise<void>;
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
  let recovered: { stage: Id; charge: Exclude<Invocation['charge'], 'command'>; previous: AttemptAddress } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let snapshot: Promise<void> | undefined;
  let observationError: unknown;
  const { roundDurationMs, runDurationMs, branches = 1, commands: declared } = projection.brief.declaration;
  const required = declared.filter(command => command.required);
  const scorer = declared.find(command => command.score);
  const scoredDirection = runDurationMs === undefined ? undefined : scorer?.score?.direction;
  let workStarted: number | undefined;
  const workElapsed = () => {
    if (!projection.workStartedAt) return 0;
    const now = ports.now();
    workStarted ??= now.monotonicMs - Math.max(0, Date.parse(now.at) - Date.parse(projection.workStartedAt));
    return Math.max(0, Math.ceil(now.monotonicMs - workStarted));
  };
  const budgetEnd = (p: RunProjection, round = p.accepted?.round) => runTimeLimit(p, workElapsed(), round);
  const timing = () => {
    if (!roundDurationMs && !runDurationMs) return undefined;
    const elapsedMs = workElapsed(), remainingMs = runDurationMs === undefined ? null : Math.max(0, runDurationMs - elapsedMs);
    const baseline = projection.baseline?.measurement;
    const reserveMs = baseline && branches * (projection.evaluations ?? []).reduce((longest, evaluation) =>
      Math.max(longest, evaluation.measurement?.wallMs ?? 0), baseline.wallMs);
    return {elapsedMs, remainingMs, timeBoxMs: Math.min(roundDurationMs ?? Infinity, (remainingMs ?? Infinity) - (reserveMs ?? 0)),
      ...(reserveMs === undefined ? {} : {reserveMs}),
      ...(runDurationMs !== undefined && workStarted !== undefined ? {runDeadline: workStarted + runDurationMs - (reserveMs ?? 0)} : {})};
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
  type Publication = Conclusion & Pick<OutputReceipt, 'continuedFrom'>;
  function finish(conclusion:Conclusion): Promise<Result<Conclusion>>;
  function finish(decide:(p:RunProjection)=>Promise<Result<Publication | null>>,outputs:OutputReceipt): Promise<Result<Conclusion | null>>;
  async function finish(decide:Publication | ((p:RunProjection)=>Promise<Result<Publication | null>>),outputs?:OutputReceipt): Promise<Result<Conclusion | null>> {
    const closed=await commitDecision(writer,async p=> {
      const decision=typeof decide === 'function' ? await decide(p) : {ok:true as const,value:decide};
      if (!decision.ok) return decision;
      const fenced=p.status === 'cancelled' || p.intents.some(intent=>intent.kind === 'cancel');
      const continuedFrom=decision.value?.continuedFrom;
      const final: Publication | null = fenced ? {status:'cancelled',reason:'cancelled',detail:'cancelled'}
        : p.conclusion && nextLifecycle(p.status,'run') === null ? p.conclusion
          : continuedFrom && decision.value?.reason !== 'run_limit' ? null : decision.value;
      const records: JournalPayload[] = [];
      if (outputs && (final || continuedFrom)) records.push({type:'outputs_preserved',
        receipt:{...outputs,...(continuedFrom && !fenced && (!final || final.reason === 'run_limit') ? {continuedFrom} : {})}});
      if (final && opened) records.push({type:'active_time_closed',interval,spentMs:elapsed()});
      if (final && (!p.conclusion || nextLifecycle(p.status,'run') !== null)) {
        const {continuedFrom: _continuedFrom, ...conclusion} = final;
        records.push({type:'lifecycle',conclusion});
      }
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
    if (projection.conclusion?.reason === 'backstop' && projection.status === 'parked') return { ok: true, value: projection.conclusion };
    if (projection.intervals.some(intervalOpen) || projection.reservations.some(reservationOpen)
      || projection.owners.some(item => !isDeepStrictEqual(item.owner, writer.owner) && (item.state === 'live' || item.state === 'unknown'))
      || projection.invocations.some(invocation => invocation.address.kind === 'stage' && invocation.charge !== 'command'
        && !projection.closedInvocations.some(closed => isDeepStrictEqual(closed, invocation))
        && !projection.attempts.some(receipt => isDeepStrictEqual({ kind: 'stage', ...receipt.address }, invocation.address))))
      return { ok: false, kind: 'unknown', detail: 'Unresolved execution ownership, invocation, reservation or time' };
    const previous = projection.attempts.at(-1);
    const completedBatch = previous && projection.invocations.some(invocation => invocation.branch
      && isDeepStrictEqual(invocation.address, {kind:'stage', ...previous.address}))
      && (projection.stageStates.some(stage => stage.stage === previous.address.stage && stage.state === 'settled')
        || scoredDirection && projection.evaluations?.at(-1)?.candidates.some(item => isDeepStrictEqual(item.address, previous.address)));
    if (previous && previous.ending !== 'delivered' && previous.ending !== 'time_box' && !completedBatch) {
      const history = await readEvents(writer.journal, 0);
      if (!history.ok) return history;
      const reservedAt = history.value.find(event => event.payload.type === 'invocation_reserved'
        && event.payload.invocation.charge !== 'command'
        && isDeepStrictEqual(event.payload.invocation.address, {kind:'stage',...previous.address}))?.seq;
      // Resume consumes the preceding stop for every ending. The retained receipt
      // remains evidence; closure reconciliation above must precede new effects.
      const continued = reservedAt !== undefined && projection.intents.some(intent => intent.kind === 'resume'
        && intent.expectedCursor >= reservedAt);
      if (!continued) {
        const decision = decideRetry({ projection, receipt: previous });
        if (decision.kind === 'retry') recovered = { stage: previous.address.stage,
          charge: decision.charge as Exclude<Invocation['charge'], 'command'>, previous: previous.address };
        else if (decision.kind === 'park' || decision.kind === 'stop') return await finish(await attemptConclusion(decision.conclusion, previous));
      }
    }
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
    let retry = recovered;
    const handleRetry = async (decision: RetryDecision, receipt: AttemptReceipt): Promise<Result<Conclusion> | null> => {
      if (decision.kind === 'park' || decision.kind === 'stop') return await finish(await attemptConclusion(decision.conclusion, receipt));
      if (decision.kind === 'retry') {
        retry = { stage: receipt.address.stage, charge: decision.charge as Exclude<Invocation['charge'], 'command'>, previous: receipt.address };
        const reset = await commit([{ type: 'stage_settled', stage: receipt.address.stage, state: 'pending', evidence: [] }]);
        if (!reset.ok) return reset;
      }
      return null;
    };
    // The tree capture this loop step already holds, if any: set by the restore's authentication, a selection read or a command's after-read,
    // dropped whenever something that can write may have run since. Every other boundary reads the project itself.
    let held: Hash | undefined;
    let target: Awaited<ReturnType<typeof commandTarget>> | undefined;
    const commandFacts = async () => {
      if (!held) {
        const tree = await captureTree(scope);
        if (!tree.ok) return tree;
        held = tree.value;
      }
      return target ??= await commandTarget(scope, held);
    };
    const commands = async (declared: readonly DeclaredCommand[], address: Parameters<typeof reserveInvocation>[0]['address'],
      candidate?: ContentScope): Promise<Result<readonly CommandReceipt[] | Conclusion>> => {
      const receipts: CommandReceipt[] = [];
      for (const command of declared) {
        if (address.kind === 'stage' && commandInterrupted(projection, address, command.id)) continue;
        if (abort.aborted) return { ok: true, value: { status: 'cancelled', reason: 'cancelled', detail: 'cancelled' } };
        // Each scheduled request gets a new execution identity. Only its reservation may be reused.
        const key = await identifyCommand(command, candidate ?? scope, undefined, held);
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
        if (abort.aborted || projection.intents.some(intent => intent.kind === 'cancel'))
          return { ok: true, value: { status: 'cancelled', reason: 'cancelled', detail: 'cancelled' } };
        held = target = undefined;
        let measured = await ports.command({ command, key: key.value, reservation: reserved.value.reservation }, candidate);
        if (!measured.ok) {
          const fresh = await refresh();
          if (!fresh.ok) return fresh;
          const committed = candidate && projection.reservations.find(item => item.state === 'committed' && isDeepStrictEqual(item.key, key.value));
          if (!committed || committed.state !== 'committed') { opened = false; return measured; }
          measured = {ok:true, value:committed.receipt};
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

    let evaluationStarted: number | undefined;
    const measure = async (address: Parameters<typeof commands>[1], candidate: ContentScope, previous: readonly CommandReceipt[] = []) => {
      held = target = undefined;
      const started = scoredDirection ? evaluationStarted ?? ports.now().monotonicMs : 0;
      evaluationStarted = undefined;
      const measured = await commands(required.filter(command => !previous.some(item => item.command === command.id)), address, candidate);
      if (!measured.ok) return measured;
      if ('status' in measured.value) return {ok:true as const, value:measured.value};
      const receipts = [...previous, ...measured.value];
      const score = await receiptScore(writer.journal, receipts.find(item => item.command === scorer?.id));
      const passed = receipts.length === required.length && receipts.every(item => item.execution.state === 'complete' && item.execution.exit === 0);
      const wallMs = scoredDirection ? Math.ceil(Math.max(0, ports.now().monotonicMs - started))
        + previous.reduce((sum, item) => sum + item.spent.durationMs, 0) : 0;
      return {ok:true as const, value:{score, passed, wallMs}};
    };

    const measureBaseline = async (address: AttemptAddress): Promise<Result<Conclusion | null>> => {
      if (!projection.baseline) {
        const frozen = await settleFrozenInputs(scope, false);
        if (!frozen.ok) return frozen;
        const checkpoint = await captureCheckpoint(scope, address, null, 'safe', [], scope.inputBaseline);
        if (!checkpoint.ok) return checkpoint;
        const clock = ports.now();
        const started = await commit([{type:'checkpoint', checkpoint:checkpoint.value},
          {type:'baseline_started', checkpoint:checkpoint.value.id, startedAt:clock.at}]);
        if (!started.ok) return started;
        workStarted = clock.monotonicMs;
      }
      const base = projection.checkpoints.find(item => item.id === projection.baseline?.checkpoint)!;
      const previous = projection.reservations.flatMap(item => item.invocation.address.kind === 'setup' && item.state === 'committed'
        && item.receipt.after !== undefined ? [item.receipt] : []);
      const partial = previous.at(-1)?.after;
      if (partial && partial !== base.tree) {
        const restored = await restoreTree(scope, partial);
        if (!restored.ok) return restored;
      }
      const measured = await measure({kind:'setup', run:projection.run}, scope, previous);
      if (!measured.ok) return measured;
      if ('status' in measured.value) return {ok:true, value:measured.value};
      const {score, passed, wallMs} = measured.value;
      const frozen = await settleFrozenInputs(scope, false);
      if (!frozen.ok) return frozen;
      if (held !== base.tree) {
        const restored = await restoreTree(scope, base.tree);
        if (!restored.ok) return restored;
      }
      const recorded = await commit([{type:'baseline_measured', measurement:{score:passed ? score : null, wallMs}}]);
      return recorded.ok ? {ok:true, value:null} : recorded;
    };

    const evaluate = async (author: AttemptReceipt): Promise<Result<Conclusion | null>> => {
      const last = projection.evaluations?.at(-1), round = nextRound(projection);
      const batch = projection.invocations.find(item => item.charge !== 'command'
        && isDeepStrictEqual(item.address, {kind:'stage', ...author.address}))?.branch?.batch;
      const cohort = batch ? projection.invocations.flatMap(item => {
        if (item.address.kind !== 'stage' || item.branch?.batch !== batch) return [];
        const {kind:_kind, ...address} = item.address;
        return [{branch:item.branch.number, address, scope:branchScope(scope, address)}];
      })
        : [{branch:last?.round === round ? last.candidates[0].branch : 1, address:author.address, scope}];
      const rows: Candidate[] = [];
      let wallMs = 0;
      const gate = planGraph(projection.plan.plan).last[0];
      for (const {branch, address, scope: candidate} of cohort) {
        const receipt = projection.attempts.find(item => isDeepStrictEqual(item.address, address));
        if (!receipt || !workUsable(receipt)) { rows.push({branch,address,score:null,outcome:'author_failed'}); continue; }
        const measured = await measure({kind:'stage', ...address, stage:gate.id}, candidate);
        if (!measured.ok) return measured;
        if ('status' in measured.value) return {ok:true, value:measured.value};
        const {score, passed} = measured.value;
        wallMs = Math.max(wallMs, measured.value.wallMs);
        rows.push({branch, address, score, outcome:passed ? 'measured' : 'command_failed'});
      }
      const candidates = rankCandidates(rows, scorer?.score?.direction), winner = candidates[0];
      const best = scoredDirection ? reviewEvaluation(projection)?.candidates[0].score ?? projection.baseline?.measurement?.score ?? null : null;
      const accepted = winner.outcome === 'measured' && winner.score !== null
        && (best === null || compareScores(winner.score, best, scoredDirection) < 0);
      const chosen = cohort.find(item => item.branch === winner.branch)!;
      const frozen = await settleFrozenInputs(chosen.scope);
      if (!frozen.ok) return frozen;
      if (frozen.value.state !== 'unchanged')
        return {ok:false, kind:'conflict', detail:'A frozen input changed during candidate measurement'};
      const checkpoint = await captureCheckpoint(chosen.scope, winner.address, projection.materialized?.checkpoint ?? projection.checkpoints.at(-1)?.id ?? null,
        'safe', [], frozen.value.inputs);
      if (!checkpoint.ok) return checkpoint;
      const selected = await commit([{type:'checkpoint', checkpoint:checkpoint.value},
        {type:'round_evaluated', evaluation:{round,candidates,checkpoint:checkpoint.value.id,
          ...(scoredDirection ? {measurement:{wallMs, accepted}} : {})}}]);
      if (!selected.ok) return selected;
      if (scoredDirection && !accepted) {
        if (batch) return {ok:true, value:null};
        const incumbent = projection.checkpoints.find(item => item.id === (projection.accepted?.checkpoint ?? projection.baseline?.checkpoint))!;
        if (checkpoint.value.tree === incumbent.tree) return {ok:true, value:null};
        const restored = await restoreTree(scope, incumbent.tree);
        return restored.ok ? {ok:true, value:null} : restored;
      }
      const placed = await placeCandidate(scope, checkpoint.value);
      return placed.ok ? {ok:true, value:null} : placed;
    };
    for (;;) {
      held = target = undefined;
      const fresh = await refresh();
      if (!fresh.ok) return fresh;
      if (projection.status === 'parked' && projection.conclusion) return await finish(projection.conclusion);
      if (abort.aborted) return await finish({ status: 'cancelled', reason: 'cancelled', detail: 'cancelled' });
      if (projection.status === 'cancelled' || projection.intents.some(intent => intent.kind === 'cancel'))
        return await finish({ status: 'cancelled', reason: 'cancelled', detail: 'cancelled' });
      const last = projection.attempts.at(-1);
      if ((branches > 1 || scorer) && last && projection.stageStates.some(state => state.stage === last.address.stage && state.state === 'settled')
        && projection.plan.plan.stages.some(stage => stage.id === last.address.stage && stage.purpose === 'work')
        && !projection.evaluations?.at(-1)?.candidates.some(candidate => isDeepStrictEqual(candidate.address, last.address))) {
        const evaluated = await evaluate(last);
        if (!evaluated.ok) return evaluated;
        if (evaluated.value) return await finish(evaluated.value);
        continue;
      }
      const next = decideNext(projection);
      if (!next.ok) return next;
      if (next.value.kind === 'stop') return await finish(next.value.conclusion);
      if (next.value.kind === 'transition') {
        const transitioned = await commit([next.value.transition]);
        if (!transitioned.ok) return transitioned;
        continue;
      }
      if (next.value.kind === 'publication') {
        const checkpoint = next.value.checkpoint;
        const tree = await captureTree(scope);
        if (!tree.ok) return tree;
        if (tree.value !== checkpoint.tree) return { ok: false, kind: 'conflict', detail: 'Delivery tree changed after gate' };
        const outputs = await preserveOutputs(scope, checkpoint);
        if (!outputs.ok) return outputs;
        const finished = await finish(async p=> {
          const next=decideNext(p);
          if (!next.ok) return next;
          if (next.value.kind !== 'publication') return {ok:true,value:null};
          const published = await decidePublication(writer.journal,p,next.value.checkpoint,outputs.value);
          if (!published.ok) return published;
          const accepted = published.value.status === 'complete' || published.value.status === 'accepted_blocked';
          const exhausted = !scoredDirection && budgetEnd(p, accepted ? (p.accepted?.round ?? 0) + 1 : p.accepted?.round);
          return exhausted ? {ok:true, value:{...exhausted, ...(accepted ? {continuedFrom:checkpoint.id} : {})}} : published;
        },outputs.value);
        if (finished.ok && finished.value === null) continue;
        return finished as Result<Conclusion>;
      }
      const { stage, context } = next.value;
      const scoredWork = scoredDirection && stage.purpose === 'work';
      if (scoredWork) {
        if (!projection.baseline?.measurement) {
          const baseline = await measureBaseline({run:projection.run, stage:stage.id, attempt:newId(), invocation:1});
          if (!baseline.ok) return baseline;
          if (baseline.value) return await finish(baseline.value);
          continue;
        }
        const clock = timing()!;
        if (clock.timeBoxMs <= 0) {
          if (clock.remainingMs! > 0) { await ports.wait(clock.remainingMs!, abort); continue; }
          if (!projection.accepted) return await finish({...budgetEnd(projection)!,
            detail:'Run time limit reached. No round qualified. Delivery is the starting tree.'});
          const completed = await commit([{type:'stage_settled', stage:stage.id, state:'settled', evidence:[]}]);
          if (!completed.ok) return completed;
          continue;
        }
      }
      const exhausted = !scoredWork && stage.purpose === 'work' && budgetEnd(projection);
      if (exhausted) return await finish(exhausted);
      const guidance = stage.purpose === 'gate' ? [] : pendingGuidance(projection);
      const continuation = guidance.length && projection.stageStates.some(state=>state.stage === stage.id && state.state === 'settled')
        ? projection.attempts.filter(receipt=>receipt.address.stage === stage.id).at(-1)?.address : undefined;
      const previous = continuation ?? (retry?.stage === stage.id ? retry.previous : undefined);
      const address: AttemptAddress = previous ? {...previous,invocation:previous.invocation+1}
        : {run:projection.run,stage:stage.id,attempt:newId(),invocation:1};
      if (continuation) {
        const reset = await commit(projection.plan.plan.stages.filter(item=>stageDepends(projection,item.id,stage.id)).map(item=>({type:'stage_settled' as const,stage:item.id,state:'pending' as const,evidence:[]})));
        if (!reset.ok) return reset;
      }
      let selectedIds = stage.commands ?? [];
      if (context.final || selectedIds.length) {
        const target = await commandFacts();
        if (!target.ok) return target;
        selectedIds = await selectedCommandIds(stage, projection, writer.journal, target.value, context.final);
      }
      const selected = selectedIds.map(id => projection.brief.declaration.commands.find(command => command.id === id)!);
      if (selected.length) {
        const measured = await commands(selected, { kind: 'stage', ...address });
        if (!measured.ok) return measured;
        if (!Array.isArray(measured.value)) return await finish(measured.value as Conclusion);
      }
      const charge = guidance.length ? 'continuation' : retry?.stage === stage.id ? retry.charge : 'work';
      const branching = branches > 1 && stage.purpose === 'work' && !continuation
        && !projection.plan.plan.stages.some(item => item.purpose === 'gate' && item.repair?.stage === stage.id);
      const role = projection.launch.roles.find(role => role.id === stage.role);
      if (!role) return { ok: false, kind: 'invalid', detail: 'Unknown stage role' };
      const group: {address: AttemptAddress; branch?: Invocation['branch']}[] = [];
      if (branching) {
        const batch = newId();
        const base = held ? {ok:true as const,value:held} : await captureTree(scope);
        if (!base.ok) return base;
        held = base.value;
        for (let number = 1; number <= branches; number++) {
          const branchAddress = {...address, attempt:newId(), invocation:1};
          const copied = await copyProject(writer.journal, scope.layout.project, branchScope(scope, branchAddress).layout.project);
          if (!copied.ok) return copied;
          group.push({address:branchAddress,branch:{batch,number}});
        }
      } else group.push({address});
      const scoredTiming = scoredWork ? timing()! : undefined;
      if (scoredTiming && scoredTiming.timeBoxMs <= 0) continue;
      const expired = !scoredWork && stage.purpose === 'work' && budgetEnd(projection);
      if (expired) return await finish(expired);
      const paid: Invocation[] = [];
      for (const author of group) {
        const reserved = await reserveInvocation({ address: {kind:'stage', ...author.address}, charge,
          activeInterval:interval, ...(author.branch ? {branch:author.branch} : {}) }, projection, writer);
        if (!reserved.ok) return reserved;
        const recorded = await refresh();
        if (!recorded.ok) return recorded;
        if (reserved.value.kind === 'stop') return await finish(reserved.value.conclusion);
        if (reserved.value.kind !== 'reserved') return { ok:false, kind:'invalid', detail:'Model invocation cannot reuse a command' };
        paid.push(reserved.value.invocation);
      }
      const running = await commit([{ type: 'stage_settled', stage: stage.id, state: 'running', evidence: [] }]);
      if (!running.ok) return running;
      if (abort.aborted || projection.intents.some(intent => intent.kind === 'cancel'))
        return await finish({ status: 'cancelled', reason: 'cancelled', detail: 'cancelled' });
      const evaluation = stage.purpose === 'gate' ? reviewEvaluation(projection)?.checkpoint : undefined;
      let commandReview: AttemptRequest['commandReview'];
      if (context.final) {
        const target = await commandFacts();
        if (!target.ok) return target;
        if (projection.baseline && target.value.tree !== projection.checkpoints.find(item => item.id === evaluation)?.tree)
          return {ok:false, kind:'conflict', detail:'Final review tree differs from the accepted measurement'};
        commandReview = await reviewCommandEvidence(writer.journal, projection, stage, true, target.value);
      }
      const before = held;
      const evidence = [...projection.attempts.flatMap(receipt => [...(receipt.answerRef ? [receipt.answerRef] : []), ...receipt.evidence]),
        ...projection.received.filter(raw => !projection.attempts.some(receipt => isDeepStrictEqual(receipt.address, raw.address)))
          .flatMap(raw => [raw.audit, ...raw.evidence])];
      // One rule for every group size. A member observes its own opening and calls its port; its `finally` only marks it ended.
      // Once all members settle: returned replies are settled in dispatch order (finished work is durable), then the first rejected member
      // in dispatch order is rethrown unchanged (the activation boundary owns its diagnostic; the end observation is skipped, as for a
      // single author), else a pending timer observation error, else one end-of-activity observation for all members.
      const members: {activity: ExecutionActivity}[] = [];
      const invoke = async (author: typeof group[number], index: number): Promise<Result<AttemptReceipt>> => {
        const invocation = paid[index];
        const current: {activity: ExecutionActivity} = {activity:{
          invocation,source:stage.purpose === 'gate' ? 'gate' : 'author',stage:stage.id,state:'current',lastEventAt:null,lastTool:null,
          summary:null,toolRunning:false,observation:'unknown'}};
        members[index] = current;
        active.add(current);
        try {
          await observe();
          const clock = stage.purpose === 'work' ? scoredTiming ?? timing() : undefined;
          return await ports.attempt({ ...(before ? {before} : {}), ...(commandReview ? {commandReview} : {}),
            ...(clock ? {timing:clock} : {}), ...(evaluation ? {evaluation} : {}),
            address:author.address, brief:projection.brief, plan:projection.plan, stage, role, invocation, evidence, context,
            live:{onActivity:event=>{current.activity=authorActivity(current.activity,event);}},
            ...(index === 0 && guidance.length ? { guidance: guidance.flatMap(intent => intent.kind === 'guide'
              ? [{ intent: intent.id, cursor: intent.expectedCursor, intervention: intent.intervention }] : []) } : {}) });
        } finally {
          current.activity={...current.activity,state:'ended',toolRunning:false};
        }
      };
      const replies = await Promise.allSettled(group.map(invoke));
      if (scoredTiming) evaluationStarted = Math.min(ports.now().monotonicMs, scoredTiming.runDeadline!);
      let failure: Extract<Result<never>, {ok:false}> | undefined, usable = false;
      let lastDecision: {decision: RetryDecision; receipt: AttemptReceipt} | undefined;
      try {
        if (snapshot) await snapshot;
        for (const [index, reply] of replies.entries()) {
          if (reply.status === 'rejected') continue;
          const invoked = reply.value;
          if (!invoked.ok) { failure ??= invoked; opened = false; continue; }
          const receiptAddress = group[index].address;
          returned = {address:receiptAddress,receipt:invoked.value};
          const settled = await settle(projection, invoked.value, writer, scope, budgetEnd);
          const settledSnapshot = await retain();
          if (!settledSnapshot.ok) return settledSnapshot;
          const receipt = projection.attempts.find(receipt => isDeepStrictEqual(receipt.address, receiptAddress));
          if (!receipt && settled.ok) return { ok:false, kind:'unknown', detail:'Settlement receipt unavailable' };
          const effective = receipt ?? invoked.value;
          usable ||= settled.ok && workUsable(effective);
          lastDecision = {decision:decideRetry({projection, receipt:effective, settlement:settled}), receipt:effective};
          if (branching && !settled.ok && !projection.conclusion) failure ??= settled;
          if (branching && settled.ok && settled.value.frozen.state === 'quarantined')
            failure ??= {ok:false,kind:'conflict',detail:'Frozen restoration not proven'};
        }
        retry = undefined;
        const rejected = replies.find((reply): reply is PromiseRejectedResult => reply.status === 'rejected');
        if (rejected) throw rejected.reason;
        if (observationError) throw observationError;
        await observe();
      } finally { for (const member of members) active.delete(member); }
      if (failure) return failure;
      if (projection.conclusion && nextLifecycle(projection.status, 'run') === null) return await finish(projection.conclusion);
      if (branching && usable) {
        const completed = await commit([{type:'stage_settled',stage:stage.id,state:'settled',evidence:[]}]);
        if (!completed.ok) return completed;
      } else if (lastDecision) {
        const stopped = await handleRetry(lastDecision.decision, lastDecision.receipt);
        if (stopped) return stopped;
      }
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
