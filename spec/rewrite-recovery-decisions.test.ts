import { expect, it } from 'vitest';
import type { AttemptReceipt, RunProjection } from '../dist-rewrite/contract/runtime.js';
import { nextLifecycle, acceptsGuidance, workAdmission, pendingReceipts, attemptOpen, appendEvents } from '../dist-rewrite/records/state.js';
import { decideNext } from '../dist-rewrite/core/decisions.js';
import { sqlFixture, get } from './fixtures/rewrite-sql.js';
import { coreProjection } from './fixtures/rewrite-core-projection.js';

// Tables declare only facts read by their decision owner. Historical park labels
// and phase names are not inputs to lifecycle or graph admission.
it.each([
  ['pending', null, false, 'admit'],
  ['running', null, false, 'admit'],
  ['parked', null, false, 'retain'],
  ['pending', 'closure-unconfirmed', false, 'refuse'],
  ['pending', 'claim-unreleased', false, 'refuse'],
  ['pending', 'accounting-unsettled', false, 'admit'],
  ['running', null, true, 'refuse'],
  ['parked', 'accounting-unsettled', false, 'retain'],
  ['parked', 'closure-unconfirmed', false, 'refuse'],
  ['parked', 'claim-unreleased', false, 'refuse'],
  ...(['complete','accepted_blocked','incomplete','failed','escalated','cancelled'] as const).flatMap(status =>
    ([null,'closure-unconfirmed','claim-unreleased'] as const).map(obligation => [status,obligation,false,'retain'] as const)),
] as const)('work admission: status=%s obligation=%s cancel=%s → %s', (status, obligation, cancel, expected) => {
  const p = coreProjection();
  p.status = status;
  p.conclusion = status === 'parked' ? {status, reason:'backstop', detail:'C2 failure suffix reached 4'}
    : status === 'pending' || status === 'running' ? undefined : {status,reason:status==='complete'?'completed':status==='cancelled'?'cancelled':'attempt_failed',detail:'Retained conclusion'};
  p.obligations = obligation ? [{kind:obligation, detail:'Unresolved ownership', members:[]}] : [];
  p.intents = cancel ? [{id:'Cancel',kind:'cancel',run:p.run,unit:p.launch.unit,expectedCursor:p.cursor}] : [];
  const result = workAdmission(p);
  expect(result).toEqual(expected === 'refuse'
    ? {ok:false,kind:'conflict',detail:'Run cannot start work before lifecycle and obligations permit it'}
    : {ok:true,value:expected === 'retain' ? p.conclusion : null});
});

it('cancelled lifecycle stops scheduling', () => {
  expect(decideNext({...coreProjection(),status:'cancelled'}, null)).toMatchObject({ok:true,value:{kind:'stop',conclusion:{status:'cancelled',reason:'cancelled'}}});
});

// The reducer reads lifecycle/conclusion and open obligations. All rows share
// the same settled history; obligation park reasons are outputs, not inputs.
it.each([
  [{status:'parked',reason:'attempt_failed'}, null, 'attempt_failed', true],
  [{status:'parked',reason:'recovery_unknown'}, null, 'recovery_unknown', true],
  [null, 'closure-unconfirmed', 'closure_unconfirmed', false],
  [null, 'claim-unreleased', 'claim_unreleased', false],
] as const)('resume journal: conclusion=%j obligation=%s → reason=%s admitted=%s',
 async (conclusion, obligation, reason, allowed) => {
  const f = await sqlFixture();
  try {
    await f.admit();
    const raw={...receipt(coreProjection()),ending:'invalid_answer' as const,audit:f.ref};
    await f.append(f.execution,[
      {type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',...raw.address}}},
      {type:'attempt_settled',receipt:raw},
    ]);
    if (obligation) await f.append(f.control,[{type:'obligation',open:true,obligation:{kind:obligation,detail:'Unresolved owner',members:[]}}]);
    if (conclusion) await f.append(f.execution,[{type:'lifecycle',conclusion:{...conclusion,detail:'Retained stop'}}]);
    const beforeGuide=await f.projection();
    await f.append(f.control,[{type:'control_intent',intent:{id:'Guide',kind:'guide',run:'Run',unit:f.launch.unit,
      expectedCursor:beforeGuide.cursor,intervention:{kind:'guide',address:null,content:f.ref}}}]);
    const before=await f.projection();
    expect(before.status).toBe(beforeGuide.status);
    expect(before.attempts).toEqual(beforeGuide.attempts);
    expect(before.stageStates).toEqual(beforeGuide.stageStates);
    expect(before).toMatchObject({status:'parked',conclusion:{reason},obligations:obligation?[expect.objectContaining({kind:obligation})]:[]});
    const resume = async () => appendEvents(f.control,null,[{type:'control_intent',intent:{
      id:'Resume',kind:'resume',run:'Run',unit:f.launch.unit,expectedCursor:(await f.projection()).cursor}}]);
    expect((await resume()).ok).toBe(allowed);
    if (obligation) {
      expect(await f.projection()).toEqual(before);
      await f.append(f.control,[{type:'obligation',open:false,obligation:before.obligations[0]}]);
      get(await resume());
    }
    const after=await f.projection();
    expect(after.status).toBe('pending');
    expect(after.attempts).toEqual(before.attempts);
    expect(after.stageStates).toEqual(before.stageStates);
  } finally { await f.close(); }
});

function receipt(p: RunProjection): AttemptReceipt {
  return {address:{run:p.run,stage:'work',attempt:'Prior',invocation:1},ending:'delivered',closure:'dead',
    before:'b'.repeat(64),after:'c'.repeat(64),audit:p.brief.bytes,evidence:[],usage:{state:'unknown',raw:[]},inputChars:1};
}

// Address equality, settlement and retirement are the only raw-selection inputs.
it.each([
  [null, false, true], [1, false, false], [null, true, false], [2, false, true],
] as const)('raw settlement: settledInvocation=%s skipped=%s → pending=%s', (settledInvocation, skipped, pending) => {
  const p=coreProjection(), raw=receipt(p);
  p.received=[raw];
  p.attempts=settledInvocation === null ? [] : [{...raw,address:{...raw.address,invocation:settledInvocation}}];
  if(skipped) p.stageStates=p.stageStates.map(s=>s.stage==='work'?{...s,state:'skipped'}:s);
  expect(pendingReceipts(p)).toEqual(pending?[raw]:[]);
});
it.each([
  ['dead', false, false], ['unknown', false, true], ['unknown', true, false],
] as const)('attempt ownership: closure=%s reconciled=%s → open=%s', (closure, reconciled, open) => {
  const p=coreProjection(), raw={...receipt(p),closure};
  if(reconciled) p.closedInvocations=[{charge:'work',address:{kind:'stage',...raw.address}}];
  expect(attemptOpen(p,raw)).toBe(open);
});

it.each([
  ['pending',true,'pending','cancelled'],['running',true,'running','cancelled'],['parked',true,'pending','cancelled'],
  ['complete',false,null,'completed'],['accepted_blocked',false,null,'completed'],['incomplete',false,null,'failed'],['failed',false,null,'failed'],['escalated',false,null,'failed'],['cancelled',false,null,'cancelled'],
] as const)('control lifecycle %s → guidance=%s resume=%s cancel=%s', (status,guidance,resume,cancel) => {
  expect(acceptsGuidance(status,false)).toBe(guidance);
  expect(acceptsGuidance(status,true)).toBe(false);
  expect(nextLifecycle(status,'resume')).toBe(resume);
  expect(nextLifecycle(status,'cancel')).toBe(cancel);
});
