import type { SettledFacts } from './settlement.js';
import { isDeepStrictEqual } from 'node:util';
import { appendEvents, intervalOpen, reservationOpen, nextLifecycle, attemptOpen } from '../records/state.js';
import { readCommand, reserveCommand } from '../records/state.js';
import type { Id, Result } from '../contract/brief.js';
import { type InvocationSite, type AttemptReceipt, type CommandKey, type CommandReceipt, type Conclusion, type Invocation, type Reservation, type RunProjection, type Writer, type Backstop, type JournalPayload, type StageState } from '../contract/runtime.js';

/** Invocation ownership read from committed state; no numeric prepayment or allowance. */
export type InvocationAccount = Pick<RunProjection, 'run' | 'cursor' | 'status' | 'reservations' | 'intervals'>;

/** One identified invocation request; elapsed time is observation only. Value only; uncertain prior intervals block reservation. */
export type InvocationRequest = {
  readonly activeInterval: Id;
} & (
  | { readonly charge: Exclude<Invocation['charge'], 'command'>; readonly address: Extract<InvocationSite, { kind: 'stage' }>;
      readonly branch?: Invocation['branch']; readonly command?: never }
  | { readonly charge: 'command'; readonly address: InvocationSite; readonly command: { readonly id: Id; readonly key: CommandKey } }
);

/** Invocation reservation outcome, including committed reuse of an already committed command; never treats reservation uncertainty as absence. Value only. */
export type InvocationDecision =
  | { readonly kind: 'reserved'; readonly invocation: Invocation; readonly reservation: Reservation | null }
  | { readonly kind: 'reused'; readonly receipt: CommandReceipt }
  | { readonly kind: 'stop'; readonly conclusion: Conclusion };

/** Current typed ending for a possible new invocation; unknown append outcomes must be reconciled before retry. Never consumes reason/diagnostic prose. Value only. */
export interface RetryRequest {
  readonly projection: RunProjection;
  readonly receipt: AttemptReceipt;
  readonly settlement?: Result<SettledFacts>;
}

/** Retry/park/stop from typed outcomes; never alters model/effort. Unknowns stay parked until explicit continuation; historical resetAt remains evidence. Value only. */
export type RetryDecision =
  | { readonly kind: 'settled' }
  | { readonly kind: 'retry'; readonly charge: Invocation['charge'] }
  | { readonly kind: 'park'; readonly conclusion: Conclusion }
  | { readonly kind: 'stop'; readonly conclusion: Conclusion };

/** Atomically identify one model invocation or command reservation; committed reuse never reexecutes. Retired numeric provenance is not enforced. Returns typed stop, or invalid/conflict/unavailable/unknown. */
export async function reserveInvocation(request: InvocationRequest, projection: InvocationAccount, writer: Writer): Promise<Result<InvocationDecision>> {
  if (request.address.run !== projection.run) return { ok: false, kind: 'invalid', detail: 'Invocation address mismatch' };
  if (projection.status === 'cancelled') return { ok: true, value: { kind: 'stop', conclusion: conclusion('cancelled', 'cancelled') } };
  if (nextLifecycle(projection.status, 'run') === null) return { ok: false, kind: 'conflict', detail: 'Inactive invocation' };
  const interval = projection.intervals.find(item => item.id === request.activeInterval);
  if (!interval || !intervalOpen(interval) || !isDeepStrictEqual(interval.owner, writer.owner))
    return { ok: false, kind: 'conflict', detail: 'No current owned execution interval' };
  const cursor = projection.cursor;
  if (request.charge === 'command') {
    const existing = await readCommand(writer.journal, request.command.key);
    if (!existing.ok) return existing;
    if (existing.value) return existing.value.state === 'committed'
      ? { ok: true, value: { kind: 'reused', receipt: existing.value.receipt } }
      : { ok: false, kind: 'unknown', detail: 'Command reservation unresolved' };
  }
  if (projection.reservations.some(reservationOpen))
    return { ok: false, kind: 'unknown', detail: 'Unsettled command reservation' };
  const invocation: Invocation = request.charge === 'command'
    ? { charge: 'command', address: request.address }
    : { charge: request.charge, address: request.address, ...(request.branch ? {branch: request.branch} : {}) };
  if (request.charge === 'command') {
    const reserved = await reserveCommand(writer, cursor, request.command.id, request.command.key, invocation);
    if (!reserved.ok) return reserved;
    return reserved.value.state === 'committed'
      ? { ok: true, value: { kind: 'reused', receipt: reserved.value.receipt } }
      : reserved.value.state === 'uncertain' ? { ok: false, kind: 'unknown', detail: 'Uncertain command reservation' }
        : { ok: true, value: { kind: 'reserved', invocation: reserved.value.invocation, reservation: reserved.value } };
  }
  const committed = await appendEvents(writer, cursor, [{ type: 'invocation_reserved', invocation }]);
  return committed.ok ? { ok: true, value: { kind: 'reserved', invocation, reservation: null } } : committed;
}

/** Typed native/settlement endings own retry policy. Unknowns retain evidence until
 * explicit, closure-reconciled continuation; admission already normalizes refusals
 * into invalid_answer before this boundary. */
export function decideRetry(request: RetryRequest): RetryDecision {
  const { projection, receipt } = request;
  if (projection.status === 'cancelled' || projection.intents.some(intent => intent.kind === 'cancel'))
    return { kind: 'stop', conclusion: conclusion('cancelled', 'cancelled') };
  if (request.settlement && !request.settlement.ok)
    return { kind: 'park', conclusion: {status:'parked',reason:'recovery_unknown',detail:`${request.settlement.kind}: ${request.settlement.detail}`} };
  if (request.settlement?.ok && request.settlement.value.frozen.state === 'quarantined')
    return { kind: 'stop', conclusion: {status:'failed',reason:'isolation_refused',detail:'Frozen restoration not proven'} };
  if (receipt.ending === 'cancelled') return { kind: 'stop', conclusion: conclusion('cancelled', 'cancelled') };
  if (attemptOpen(projection, receipt)) return { kind: 'park', conclusion: conclusion('parked', 'recovery_unknown') };
  if (projection.baseline && receipt.evaluation && receipt.ending !== 'delivered') return {kind:'stop', conclusion:{
    status:'failed', reason:'attempt_failed', detail:'Final review ended without a verdict. Delivery is the starting tree.',
  }};
  // Only native/settlement-produced endings select a live retry policy. Retired
  // provider categories still decode, but have no verified native classification.
  const policy: Partial<Record<AttemptReceipt['ending'], 'settled' | 'correction' | 'isolation'>> = {
    delivered: 'settled', time_box: 'settled', invalid_answer: 'correction', isolation_failure: 'isolation',
  };
  const action = policy[receipt.ending];
  if (action === 'settled') return { kind: 'settled' };
  if (action === 'isolation' && !projection.checkpoints.some(checkpoint => checkpoint.state === 'safe'
    && isDeepStrictEqual(checkpoint.address, receipt.address)))
    return { kind: 'stop', conclusion: conclusion('failed', 'isolation_refused') };
  if (action === undefined) return { kind: 'park', conclusion: conclusion('parked', 'recovery_unknown') };
  return { kind: 'retry', charge: action === 'isolation' ? 'technical' : 'correction' };
}

function conclusion(status: Conclusion['status'], reason: Conclusion['reason']): Conclusion {
  return { status, reason, detail: reason };
}

/** The sole C2 reducer; admission supplies effective outcomes and engine obligation identity. */
export function reduceOutcome(previous: Backstop, event: { settlement: string; obligation: string;
  failed: boolean; firstCompletion: boolean; gate?: { accepted: boolean; passCount: number } }): Backstop {
  let { gateSuffix, failureSuffix, bestPassCount } = previous;
  if (event.failed) failureSuffix++;
  if (event.firstCompletion) failureSuffix = 0;
  if (event.gate?.accepted) { gateSuffix = 0; failureSuffix = 0; bestPassCount = null; }
  else if (event.gate) {
    const count = event.gate.passCount;
    gateSuffix = bestPassCount === null || count > bestPassCount ? 1 : gateSuffix + 1;
    bestPassCount = bestPassCount === null ? count : Math.max(bestPassCount, count);
  }
  return { ...previous, gateSuffix, failureSuffix, bestPassCount, settlement: event.settlement, obligation: event.obligation };
}

/** Contextual settlement, completion and park are committed in the caller's same state transaction. */
export function outcomeFacts(projection: RunProjection, receipt: AttemptReceipt, stage: StageState, usable: boolean, rejected = false,
  budgetEnd?: Conclusion): JournalPayload[] {
  const gate = usable || rejected ? effectiveGate(receipt) : undefined;
  const completed = usable && !stage.completed && (!gate || gate.outcome === 'accepted' || gate.outcome === 'accepted_blocked');
  const backstop = reduceOutcome(projection.backstop, describeOutcome(receipt, stage.obligation, completed, gate));
  const outcome: JournalPayload = { type: 'outcome_settled', address: receipt.address, obligation: stage.obligation, completed, backstop };
  if (projection.baseline && gate && gate.outcome.startsWith('rejected_')) return [outcome, {type:'lifecycle', conclusion:{
    status:'failed', reason:'gate_irreparable', authoredGate:receipt.answerRef,
    detail:[`Final review rejected the best candidate from round ${projection.accepted?.round}. Delivery is the starting tree.`,
      gate.reason, ...gate.findings.map(item => item.reason)].join('\n'),
  }}];
  const park = backstop.gateSuffix >= 3 || backstop.failureSuffix >= 4;
  const fatal = gate?.outcome === 'rejected_irreparable';
  return [outcome,
    ...(gate && budgetEnd && (fatal || park) ? [{type:'lifecycle' as const,conclusion:budgetEnd}]
      : fatal ? [{type:'lifecycle' as const,conclusion:{status:'failed' as const,reason:'gate_irreparable' as const,detail:'Independent gate refused delivery',...(receipt.answerRef?{authoredGate:receipt.answerRef}:{})}}] : park ? [{ type: 'lifecycle' as const, conclusion: { status: 'parked' as const, reason: 'backstop' as const,
      detail: backstop.gateSuffix >= 3 ? 'C2 gate suffix reached 3' : 'C2 failure suffix reached 4' } }] : [])];
}

const failedEndings: readonly AttemptReceipt['ending'][] = ['technical_failure', 'invalid_answer', 'work_failed', 'isolation_failure'];

// A partial answer in an unknown/quota/context ending remains evidence, not an effective verdict.
function effectiveGate(receipt: AttemptReceipt) {
  const gate = receipt.answer?.kind === 'gate' ? receipt.answer.answer : undefined;
  return gate && (receipt.ending === 'delivered' || failedEndings.includes(receipt.ending)
    && (gate.outcome === 'rejected_repairable' || gate.outcome === 'rejected_irreparable')) ? gate : undefined;
}

function describeOutcome(receipt: AttemptReceipt, obligation: string, firstCompletion: boolean, gate?: import('../contract/answers.js').GateAnswer): Parameters<typeof reduceOutcome>[1] {
  const failed = failedEndings.includes(receipt.ending);
  return { settlement: JSON.stringify(receipt.address), obligation, failed, firstCompletion,
    ...(gate && (firstCompletion || gate.outcome==='rejected_repairable' || gate.outcome==='rejected_irreparable') ? {gate:{accepted:gate.outcome==='accepted'||gate.outcome==='accepted_blocked',
      passCount:Object.values(gate.criteria).filter(item=>item.status==='pass').length}} : {}) };
}
