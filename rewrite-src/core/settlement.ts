import { stageContext } from './decisions.js';
import { pendingGuidance, putEvidence, nextLifecycle } from '../records/state.js';
import { isDeepStrictEqual } from 'node:util';
import { answerSchema } from '../contract/answers.js';
import { readEvidence } from '../records/evidence.js';
import { validateRecordRef } from '../records/evidence.js';
import { commitDecision } from './commit.js';
import type { Result } from '../contract/brief.js';
import type { Stage } from '../contract/plan.js';
import { roundEnded } from '../contract/delivery.js';
import { workUsable, type AttemptReceipt, type Checkpoint, type JournalPayload, type RunProjection, type Writer } from '../contract/runtime.js';
import { settleFrozenInputs, captureCheckpoint, captureTree, restoreTree, changedTreePaths, type ContentScope, type FrozenSettlement } from '../records/content.js';

/** Authenticated settled attempt/checkpoint and refreshed journal fold; never an alternative gate verdict. Value only; unsafe frozen/closure facts cannot yield executable content. */
export interface SettledFacts {
  readonly projection: RunProjection;
  readonly stage: Stage;
  readonly receipt: AttemptReceipt;
  readonly frozen: FrozenSettlement;
  readonly checkpoint?: Checkpoint;
}

/** Authenticate exact current invocation/address/schema/answer, settleFrozenInputs, capture recoverable bytes and atomically commit attempt+checkpoint+stage facts after closure. If closure/capture is unsafe or unavailable, persist the raw receipt/usage without stage release before returning refusal; never fabricate a checkpoint. Never chooses the next round or delivery. Returns invalid/conflict/unavailable/unknown. */
export async function settle(projection: RunProjection, receipt: AttemptReceipt, writer: Writer, scope: ContentScope): Promise<Result<SettledFacts>> {
  const invocationOf = (p: RunProjection) => p.invocations.findLast(item => item.charge !== 'command'
    && isDeepStrictEqual(item.address, {kind:'stage', ...receipt.address}));
  const received = await commitDecision(writer,current=> {
    if (projection.plan.revision !== current.plan.revision || receipt.address.run !== current.run
      || scope.journal.root !== writer.journal.root || !isDeepStrictEqual(scope.brief, current.brief)) return conflict('Stale attempt context');
    const invocation = invocationOf(current), latest = current.invocations.findLast(item => item.charge !== 'command');
    if (!invocation || invocation !== latest
      || current.attempts.some(item => isDeepStrictEqual(item.address, receipt.address))) return conflict('Stale or unpaid attempt address');
    if (receipt.guidance?.length) {
      const stage = current.plan.plan.stages.find(item => item.id === receipt.address.stage);
      const guides = pendingGuidance({...current,guideDeliveries:current.guideDeliveries?.filter(delivery=>!isDeepStrictEqual(delivery.invocation,receipt.address))});
      if (stage?.purpose === 'gate' || new Set(receipt.guidance).size !== receipt.guidance.length
        || receipt.guidance.some(id=>!guides.some(guide=>guide.id === id)))
        return conflict('Uncommitted or consumed guidance');
    }
    const prior=current.received.find(item=>isDeepStrictEqual(item.address,receipt.address));
    if (prior && !isDeepStrictEqual(prior,receipt)) return conflict('Raw receipt identity differs');
    return {ok:true,value:{value:null,records:prior ? [] : [{type:'attempt_received',receipt}]}};
  });
  if (!received.ok) return received;
  const current = received.value.projection;
  const original = receipt;
  const record = async (decide: (p:RunProjection)=>readonly JournalPayload[] = ()=>[]): Promise<Result<RunProjection>> => {
    // Retain the exact exec DTO as immutable evidence whenever settlement changes its typed ending.
    if (receipt !== original) {
      const raw = await putEvidence(writer.journal, new TextEncoder().encode(JSON.stringify(original)));
      if (!raw.ok) return raw;
      receipt = { ...receipt, evidence: [...receipt.evidence, raw.value] };
    }
    const recorded=await commitDecision(writer,p=> {
      if (p.attempts.some(item=>isDeepStrictEqual(item.address,receipt.address))) return conflict('Attempt already settled');
      return {ok:true,value:{value:null,records:[{type:'attempt_settled',receipt},...decide(p)]}};
    });
    return recorded.ok ? {ok:true,value:recorded.value.projection} : recorded;
  };
  const refuse = async (refusal: Extract<Result<never>, { ok: false }>): Promise<Result<true>> => {
    const saved = await putEvidence(writer.journal, Buffer.from(JSON.stringify({ refusal })));
    if (!saved.ok) return saved;
    receipt = { ...receipt, evidence: [...receipt.evidence, saved.value] };
    return { ok: true, value: true };
  };
  const raw = async (failure: Extract<Result<never>, { ok: false }>): Promise<Result<SettledFacts>> => {
    const saved = await refuse(failure);
    if (!saved.ok) return saved;
    const recorded = await record();
    return recorded.ok ? failure : recorded;
  };
  if (receipt.closure !== 'dead') return raw({ ok: false, kind: 'unknown', detail: 'Descendant closure not proven' });
  // Cancellation fences release, never raw evidence. No routing or schema acceptance is needed for this late receipt.
  if (current.status === 'cancelled' || current.intents.some(intent => intent.kind === 'cancel')) {
    const recorded = await record();
    return recorded.ok ? { ok: false, kind: 'unknown', detail: 'Late receipt retained after cancellation' } : recorded;
  }
  const stage = current.plan.plan.stages.find(item => item.id === receipt.address.stage);
  if (!stage) return conflict('Attempt names no admitted stage');
  const context = stageContext(current, stage);
  let validAnswer = true;
  const audit = await readEvidence(writer.journal, receipt.audit);
  if (!audit.ok) return raw(audit);
  // Consumed answer/audit bytes authenticate themselves; stream the other selected refs once.
  const consumesAnswer = receipt.ending === 'delivered' || receipt.answer !== undefined;
  const consumed = [receipt.audit, ...(consumesAnswer && receipt.answerRef ? [receipt.answerRef] : [])];
  const refs = [...receipt.evidence, ...receipt.usage.raw, ...(!consumesAnswer && receipt.answerRef ? [receipt.answerRef] : [])];
  for (const ref of new Map(refs.filter(ref => !consumed.some(item => isDeepStrictEqual(item, ref)))
    .map(ref => [JSON.stringify(ref), ref])).values()) {
    const checked = await validateRecordRef(writer.journal, ref);
    if (!checked.ok) {
      if (checked.kind !== 'invalid' || receipt.evidence.some(item => isDeepStrictEqual(item, ref)) || isDeepStrictEqual(ref, receipt.answerRef)) return raw(checked);
      const saved = await refuse(checked); if (!saved.ok) return raw(saved);
      validAnswer = false; break;
    }
  }
  if (receipt.ending === 'delivered' || receipt.answer !== undefined) {
    if (!receipt.answer || !receipt.answerRef) { validAnswer = false; const saved = await refuse({ ok: false, kind: 'invalid', detail: 'Delivered answer requires a parsed answer and authenticated answerRef' }); if (!saved.ok) return raw(saved); }
    else {
      const bytes = await readEvidence(writer.journal, receipt.answerRef);
      if (!bytes.ok) return raw(bytes);
      else {
        let decoded: unknown;
        try { decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.value)); }
        catch (error) { validAnswer = false; const saved = await refuse({ ok: false, kind: 'invalid', detail: `Answer must be valid JSON: ${String(error)}` }); if (!saved.ok) return raw(saved); }
        const parsed = answerSchema(context).parse(decoded);
        if (!parsed.ok || !isDeepStrictEqual(parsed.value, receipt.answer)) {
          validAnswer = false;
          const saved = await refuse(!parsed.ok ? parsed : { ok: false, kind: 'invalid', detail: 'Parsed answer differs from authenticated answerRef' });
          if (!saved.ok) return raw(saved);
        }
      }
    }
  }
  const frozen = await settleFrozenInputs(scope);
  if (!frozen.ok) return raw(frozen);
  // A restored tree can be a safe retry base; its invocation is still an isolation failure.
  const restored = frozen.value.state === 'restored';
  const observed = frozen.value.state === 'unchanged' ? { ok: true as const, value: receipt.after } : await captureTree(scope);
  if (!observed.ok) return raw(observed);
  // The review reads the work and never delivers it: whatever its tools left behind is not delivered, so the tree it
  // reviewed (`before`) is the one this settlement binds. The bytes it left stay recorded in `receipt.after`.
  const tree = stage.purpose === 'work' || observed.value === receipt.before ? observed : await restoreTree(scope, receipt.before);
  if (!tree.ok) return raw(tree);
  const safe = frozen.value.state !== 'quarantined' && (original.ending !== 'isolation_failure' || restored);
  // Decide once: isolation/frozen violation, exec failure, then delivered-answer validation.
  const ending: AttemptReceipt['ending'] = !safe ? 'isolation_failure'
    : !workUsable(original) ? original.ending
      : restored ? 'isolation_failure'
      : original.ending === 'time_box' ? 'time_box'
      : !validAnswer ? 'invalid_answer' : 'delivered';
  if (!safe || restored) {
    const paths = receipt.before !== receipt.after ? await changedTreePaths(writer.journal, receipt.before, receipt.after) : { ok: true as const, value: [] };
    if (!paths.ok) return raw(paths);
    const saved = await refuse({ ok: false, kind: 'invalid', detail: `Stage ${stage.id}: frozen inputs must retain their admitted identities. Changed paths: ${paths.value.join(', ')}; frozen state: ${frozen.value.state}; declared frozen inputs: ${current.brief.declaration.inputs.filter(input => input.frozen).map(input => `${input.id} (${input.path})`).join(', ')}` });
    if (!saved.ok) return raw(saved);
  }
  if (ending !== original.ending || !validAnswer) receipt = { ...receipt, ending,
    ...(!validAnswer ? { answer: undefined } : {}) };
  const checkpoint = await captureCheckpoint(scope, receipt.address, current.materialized?.checkpoint ?? current.checkpoints.at(-1)?.id ?? null,
    safe ? 'safe' : 'quarantined', [...receipt.evidence, receipt.audit, ...frozen.value.evidence, ...(receipt.answerRef ? [receipt.answerRef] : [])],
    frozen.value.inputs);
  if (!checkpoint.ok) return raw(checkpoint);
  if (!isDeepStrictEqual(checkpoint.value.address, receipt.address) || checkpoint.value.brief !== current.brief.digest
    || checkpoint.value.tree !== tree.value || checkpoint.value.state !== (safe ? 'safe' : 'quarantined'))
    return raw({ ok: false, kind: 'unknown', detail: 'Checkpoint identity mismatch' });
  // An author round is not over until its check: the stage keeps running and the check settles it.
  const awaitsCheck = stage.purpose === 'work' && roundEnded(receipt);
  const settled = await record(fresh=> {
    const fenced = nextLifecycle(fresh.status, 'run') === null || fresh.intents.some(intent => intent.kind === 'cancel');
    return [
      { type: 'checkpoint' as const, checkpoint: checkpoint.value },
      ...(!fenced && safe && !awaitsCheck ? [{ type: 'stage_settled' as const, stage: stage.id,
        state: stage.purpose === 'gate' && receipt.ending !== 'cancelled' ? 'settled' as const : 'pending' as const,
        evidence: [...(receipt.answerRef ? [receipt.answerRef] : []), ...receipt.evidence] }] : []),
    ];
  });
  return settled.ok ? { ok: true, value: { projection: settled.value, stage, receipt, frozen: frozen.value, checkpoint: checkpoint.value } } : settled;
}
function conflict(detail: string): Extract<Result<never>, { ok: false }> { return { ok: false, kind: 'conflict', detail }; }
