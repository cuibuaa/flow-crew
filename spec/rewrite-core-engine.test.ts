import { putAuthored } from './fixtures/rewrite-bytes.js';
import { commandDeclarationIdentity } from '../dist-rewrite/exec/command.js';
import { expect,it,vi } from 'vitest';
import type { AttemptReceipt } from '../dist-rewrite/contract/runtime.js';
import { decideNext,decidePublication as publication, rankCandidates, receiptScore } from '../dist-rewrite/core/decisions.js';
import { decideRetry } from '../dist-rewrite/core/retry.js';
import { commandInterrupted,readCommandEvents } from '../dist-rewrite/records/state.js';
import { coreProjection } from './fixtures/rewrite-core-projection.js';
vi.mock('../dist-rewrite/records/state.js', async original => ({
  ...await original<typeof import('../dist-rewrite/records/state.js')>(),readCommandEvents:vi.fn(),
}));
// These pure fixtures supply the journal facts corresponding to their authored lineage.
const decidePublication: typeof publication = (journal, projection, checkpoint, outputs) => {
  vi.mocked(readCommandEvents).mockResolvedValue({ok:true,value:projection.lineage.map((item,index) => ({
    seq:index+1,at:'2030-01-01T00:00:00Z',run:projection.run,payload:item.kind === 'command'
      ? {type:'command' as const,receipt:item.receipt} : {type:'checkpoint' as const,checkpoint:item.checkpoint},
  }))});
  return publication(journal,projection,checkpoint,outputs);
};
const journal = { root: '/synthetic', database: '/synthetic/state.sqlite' };
const f = { brief: coreProjection().brief, ref: {path:'authored/ref',sha256:'a'.repeat(64)}, plan: coreProjection().plan.plan,
  projection: async () => coreProjection() };
const stage = (id: string, purpose: 'work' | 'gate' = 'work', after: string[] = []) => ({ id, role:'author', purpose, after,
 ...(purpose === 'gate' ? {commands:[]} : {instruction:'Finite declared obligation'}) });
function completedDecisionFixture() { return coreProjection(true); }
const endings: Array<[
  AttemptReceipt['ending'],
  string,
  string?
]> = [
  ['delivered', 'settled'], ['invalid_answer', 'retry', 'correction'], ['work_failed', 'park', 'recovery_unknown'],
  ['technical_failure', 'park', 'recovery_unknown'], ['auth', 'park', 'recovery_unknown'], ['refused', 'park', 'recovery_unknown'],
  ['input_too_large', 'park', 'recovery_unknown'], ['quota', 'park', 'recovery_unknown'], ['duration', 'park', 'recovery_unknown'],
  ['cancelled', 'stop', 'cancelled'], ['isolation_failure', 'stop', 'isolation_refused'], ['closure_unknown', 'park', 'recovery_unknown'],
   ['provider_unknown', 'park', 'recovery_unknown'],
];
it.each([['max', [3, 2, 1, 4]], ['min', [2, 3, 1, 4]]] as const)('ranks %s scores ahead of unscored and failed candidates', (direction, order) => {
  const address = {run:'Run', stage:'work', attempt:'Attempt', invocation:1};
  const outcomes = [[null,'measured'],[-2,'measured'],[0.5,'measured'],[1000,'command_failed']] as const;
  expect(rankCandidates(outcomes.map(([score,outcome], index) => ({address,branch:index+1,score,outcome})), direction)
    .map(item => item.branch)).toEqual(order);
});
it.each([['details\r\n +1.25e-2 \r\n \t\r\n',0.0125], [' -0 \n\n',0], ['4\nscore is 5',null], ['Infinity',null], ['  \n',null]])(
  'reads a finite number from the receipt’s last non-empty stdout line %j', async (stdout, score) => {
    const ref = putAuthored(Buffer.from(stdout!));
    const receipt = {stdout:ref} as Parameters<typeof receiptScore>[1];
    expect(await receiptScore(journal, receipt)).toBe(score);
  });
it.each(endings)('preserves the pure retry decision for %s', async (ending, kind, detail) => {
  const p = await f.projection();
  const receipt: AttemptReceipt = { address: { run: 'Run', stage: 'work', attempt: 'Attempt', invocation: 1 }, ending,
   before: 'a'.repeat(64), after: 'a'.repeat(64), audit: f.ref, closure: 'dead', usage: { state: 'unknown', raw: [] }, evidence: [],
   inputChars: 1, resetAt: '2030-01-01T00:00:00Z' };
  const result = decideRetry({ projection: p, receipt });
  expect(result.kind).toBe(kind);
  if (result.kind === 'retry')
    expect(result.charge).toBe(detail);
  if (result.kind === 'park' || result.kind === 'stop')
    expect(result.conclusion.reason).toBe(detail);
});
it('retains duplicate gate-transition and undeclared-blocked refusal', async () => {
  const p = await completedDecisionFixture(), checkpoint = p.checkpoints.at(-1)!;
  expect(decideNext({ ...p, transitions: [...p.transitions, p.transitions[0]] })).toMatchObject({ ok: false, kind: 'invalid' });
  const changed = { ...p, attempts: p.attempts.map(r => r.answer?.kind === 'gate' ? { ...r, answer: { kind: 'gate' as const, answer: {
   ...r.answer.answer, outcome: 'accepted_blocked' as const } } } : r) };
  expect((await decidePublication(journal, changed, checkpoint, { preserved: true, artifacts: [], detail: '' })).ok).toBe(false);
});


it('blocks open reservations but admits author repair after command reconciliation', () => {
  const p = coreProjection();
  const reservation = {key:{tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:'c'.repeat(64)},
    identity:'Check',invocation:{charge:'command' as const,address:{kind:'stage' as const,run:p.run,stage:'work',attempt:'Interrupted',invocation:1}},state:'uncertain' as const};
  const plan = {...p.plan,plan:{...p.plan.plan,stages:p.plan.plan.stages.map(stage=>stage.id==='work'?{...stage,commands:['Check']}:stage)}};
  const brief={...p.brief,declaration:{...p.brief.declaration,commands:[{id:'Check',argv:['synthetic-check'],env:{},inputs:[],required:false}]}};
  const current = {...p,brief,launch:{...p.launch,brief},plan,reservations:[reservation]};
  expect(decideNext(current)).toMatchObject({ok:false,kind:'unknown',detail:expect.stringContaining('flowcrew resume')});
  const closed = {...current,reservations:[{...reservation,state:'closed-unmeasured' as const}]};
  expect(decideNext(closed)).toMatchObject({ok:true,value:{kind:'stage',stage:{id:'work'}}});
  const replaced = {...closed,plan:p.plan};
  expect(decideNext(replaced)).toMatchObject({ok:true,value:{kind:'stage',stage:{id:'work'}}});
  expect(replaced.reservations[0].state).toBe('closed-unmeasured');
});

it('admits an engine-required final command after reconciliation even when the authored command list is empty', () => {
  const p = coreProjection();
  const reservation = {key:{tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:'c'.repeat(64)},
    identity:'Check',invocation:{charge:'command' as const,address:{kind:'stage' as const,run:p.run,stage:'gate',attempt:'Interrupted',invocation:1}},state:'closed-unmeasured' as const};
  const final = {...p,plan:p.plan,brief:{...p.brief,declaration:{...p.brief.declaration,commands:[
    {id:'Check',argv:['check'],env:{},inputs:[],required:true}]}},
    stageStates:p.stageStates.map(state=>state.stage==='work'?{...state,state:'settled' as const,completed:true}:state),
    reservations:[{...reservation,state:'closed-unmeasured' as const,invocation:{...reservation.invocation,
      address:{...reservation.invocation.address,stage:'gate'}}}]};
  expect(decideNext(final)).toMatchObject({ok:true,value:{kind:'stage',stage:{id:'gate'},context:{final:true}}});
  expect(final.plan.plan.stages.find(stage=>stage.id==='gate')?.commands).toEqual([]);
});




it('marks an interrupted required request incomplete instead of substituting an older success at delivery', async () => {
  const p=coreProjection(true),checkpoint=p.checkpoints.at(-1)!,ref=checkpoint.manifest;
  const [gate]=p.attempts;
  if (gate.answer?.kind !== 'gate') throw Error('Fixture needs a review');
  const resultLabel={id:'again',text:'Continue after acceptance',continue:true};
  const command={id:'Check',argv:['synthetic-check'],env:{},inputs:[],required:true};
  const key={tree:checkpoint.tree,declaration:commandDeclarationIdentity(command),inputHashes:[],context:'d'.repeat(64),
    generation:{...ref,sha256:checkpoint.tree}};
  const receipt={key,command:'Check',execution:{state:'complete' as const,exit:0},stdout:ref,stderr:ref,before:checkpoint.tree,
    after:checkpoint.tree,delta:ref,spent:{durationMs:1}};
  const invocation={charge:'command' as const,address:{kind:'stage' as const,...checkpoint.address}};
  const measured={key,identity:'Check',state:'committed' as const,invocation,receipt};
  const current={...p,brief:{...p.brief,declaration:{...p.brief.declaration,commands:[command],results:[resultLabel]}},
    attempts:[{...gate,answer:{kind:'gate' as const,answer:{...gate.answer.answer,result:resultLabel.id}}}],
    reservations:[measured],commands:[receipt],lineage:[{kind:'command' as const,receipt},{kind:'checkpoint' as const,checkpoint}]};
  expect(await decidePublication(journal,current,checkpoint,{preserved:true,artifacts:[],detail:''}))
    .toMatchObject({ok:true,value:{status:'complete',continuedFrom:checkpoint.id}});
  const unknown={key:{...key,context:'f'.repeat(64)},identity:'Check',
    invocation:{...invocation,address:{...invocation.address,attempt:'Interrupted'}},state:'closed-unmeasured' as const};
  for (const address of [unknown.invocation.address, invocation.address]) {
    const previous = address === invocation.address ? measured
      : {...measured,invocation:{...invocation,address:{...invocation.address,attempt:'Older'}}};
    const result = await decidePublication(journal,{...current,reservations:[previous,
      {...unknown,invocation:{...invocation,address}}]},checkpoint,{preserved:true,artifacts:[],detail:''});
    expect(result).toMatchObject({ok:true,value:{status:'incomplete',reason:'command_unfinished',
      detail:expect.not.stringContaining('flowcrew resume')}});
    if (result.ok) {
      expect(result.value.detail).toContain(JSON.stringify(address));
      expect(result.value.continuedFrom).toBeUndefined();
    }
  }
});


it('spent requests belong to the reserving attempt across corrections and resumes', () => {
  const p=coreProjection(), address={run:'Run',stage:'gate',attempt:'Interrupted',invocation:1};
  const invocation={charge:'command' as const,address:{kind:'stage' as const,...address}};
  const reservation={identity:'Check',key:{tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:'c'.repeat(64)},
    invocation,state:'closed-unmeasured' as const};
  const projection={...p,reservations:[reservation],attempts:[],checkpoints:[],invocations:[invocation]};
  const resume={seq:2,payload:{type:'control_intent',intent:{id:'Resume',kind:'resume',run:'Run',unit:p.launch.unit,expectedCursor:1}}};
  const spent = (candidate: typeof address) => commandInterrupted(projection,candidate,'Check');
  expect(spent(address)).toBe(true);
  expect(spent({...address,invocation:2})).toBe(true);
  for(const candidate of [{...address,attempt:'Next'}, {...address,stage:'other'}, {...address,run:'Other'}])
    expect(spent(candidate)).toBe(false);
  projection.intents.push(resume.payload.intent as never);
  expect(spent(address)).toBe(true);
  expect(spent({...address,attempt:'Next'})).toBe(false);
  projection.reservations.push({...reservation,invocation:{...invocation,address:{...invocation.address,attempt:'Next'}}});
  expect(spent({...address,attempt:'Next'})).toBe(true);
});

it.each([false,true])('required failure disposition considers the whole set: reverse=%s', async reverse => {
  const p=coreProjection(true),checkpoint=p.checkpoints.at(-1)!,ref=checkpoint.manifest;
  const commands=['Measured','Interrupted'].map(id=>({id,argv:['synthetic-check'],env:{},inputs:[],required:true}));
  const key={tree:checkpoint.tree,declaration:commandDeclarationIdentity(commands[0]),inputHashes:[],context:'d'.repeat(64),generation:{...ref,sha256:checkpoint.tree}};
  const receipt={key,command:'Measured',execution:{state:'complete' as const,exit:7},stdout:ref,stderr:ref,before:checkpoint.tree,
    after:checkpoint.tree,delta:ref,spent:{durationMs:1}};
  const invocation={charge:'command' as const,address:{kind:'stage' as const,...checkpoint.address}};
  const measured={key,identity:'Measured',state:'committed' as const,invocation,receipt};
  const unknown={key:{...key,context:'f'.repeat(64)},identity:'Interrupted',state:'closed-unmeasured' as const,invocation};
  const current={...p,brief:{...p.brief,declaration:{...p.brief.declaration,commands:reverse?[...commands].reverse():commands}},
    reservations:[measured,unknown],commands:[receipt],lineage:[{kind:'command' as const,receipt},{kind:'checkpoint' as const,checkpoint}]};
  const result=await decidePublication(journal,current,checkpoint,{preserved:true,artifacts:[],detail:''});
  expect(result).toMatchObject({ok:true,value:{status:'incomplete',reason:'command_nonzero'}});
  if(result.ok){expect(result.value.detail).toContain('Measured: exit 7');expect(result.value.detail).toContain('Interrupted: interrupted request');
    expect(result.value.detail).not.toContain('flowcrew resume');}
  const interrupted=await decidePublication(journal,{...current,reservations:[unknown,{...unknown,identity:'Measured'}],commands:[],lineage:[]},
    checkpoint,{preserved:true,artifacts:[],detail:''});
  expect(interrupted).toMatchObject({ok:true,value:{status:'incomplete',reason:'command_unfinished',detail:expect.not.stringContaining('flowcrew resume')}});
});

it.each([false,true])('publication reason is canonical across terminal failures: reverse=%s', async reverse => {
  const p=coreProjection(true),checkpoint=p.checkpoints.at(-1)!,ref=checkpoint.manifest;
  const commands=['Measured','Missing'].map(id=>({id,argv:['synthetic-check'],env:{},inputs:[],required:true}));
  const key={tree:checkpoint.tree,declaration:commandDeclarationIdentity(commands[0]),inputHashes:[],context:'d'.repeat(64),generation:{...ref,sha256:checkpoint.tree}};
  const receipt={key,command:'Measured',execution:{state:'complete' as const,exit:7},stdout:ref,stderr:ref,before:checkpoint.tree,
    after:checkpoint.tree,delta:ref,spent:{durationMs:1}};
  const invocation={charge:'command' as const,address:{kind:'stage' as const,...checkpoint.address}};
  const current={...p,brief:{...p.brief,declaration:{...p.brief.declaration,commands:reverse?[...commands].reverse():commands}},
    reservations:[{key,identity:'Measured',state:'committed' as const,invocation,receipt}],commands:[receipt],
    lineage:[{kind:'command' as const,receipt},{kind:'checkpoint' as const,checkpoint}]};
  const result=await decidePublication(journal,current,checkpoint,{preserved:true,artifacts:[],detail:''});
  expect(result).toMatchObject({ok:true,value:{status:'incomplete',reason:'command_missing'}});
  if(result.ok)expect(result.value.detail).toBe('Missing: missing applicable committed receipt for delivery tree; Measured: exit 7');
});

it.each(['closed-unmeasured','signalled'] as const)('failed output preservation precedes unfinished command evidence: %s', async kind => {
  const p=coreProjection(true),checkpoint=p.checkpoints.at(-1)!;
  const command={id:'Check',argv:['synthetic-check'],env:{},inputs:[],required:true};
  const invocation={charge:'command' as const,address:{kind:'stage' as const,...checkpoint.address}};
  const ref=checkpoint.manifest;
  const key={tree:checkpoint.tree,declaration:commandDeclarationIdentity(command),inputHashes:[],context:'d'.repeat(64),generation:{...ref,sha256:checkpoint.tree}};
  const receipt={key,command:'Check',execution:{state:'unfinished' as const,reason:'signalled' as const,signal:'SIGTERM'},
    stdout:ref,stderr:ref,before:checkpoint.tree,after:checkpoint.tree,delta:ref,spent:{durationMs:1}};
  const current={...p,brief:{...p.brief,declaration:{...p.brief.declaration,commands:[command]}},
    reservations:[kind==='signalled'?{key,identity:'Check',state:'committed' as const,invocation,receipt}
      :{key,identity:'Check',state:'closed-unmeasured' as const,invocation}],
    commands:kind==='signalled'?[receipt]:[],
    lineage:kind==='signalled'?[{kind:'command' as const,receipt},{kind:'checkpoint' as const,checkpoint}]:[]};
  const result=await decidePublication(journal,current,checkpoint,{preserved:false,artifacts:[],detail:'Output bytes not preserved'});
  expect(result).toMatchObject({ok:true,value:{status:'incomplete',reason:'outputs_unpreserved'}});
  if(result.ok){expect(result.value.detail).toContain(kind==='signalled'?`Check: ${JSON.stringify(receipt.execution)}`:'Check: interrupted request');
    expect(result.value.detail).toContain('Output bytes not preserved');
    expect(result.value.detail).not.toContain('flowcrew resume');}

});

it.each(['accepted','unapplied','rejected_repairable'] as const)('a pending gate retires applicability of its %s review and repair return',outcome=>{
  const p=completedDecisionFixture();
  const receipt=p.attempts[0];
  const answer=receipt.answer!;
  const changed={...p,stageStates:p.stageStates.map(state=>state.stage === 'gate' ? {...state,state:'pending' as const} : state),
    attempts:[{...receipt,answer:answer.kind === 'gate' ? {...answer,answer:{...answer.answer,outcome:outcome === 'rejected_repairable' ? outcome : 'accepted' as const}} : answer}],
    transitions:outcome === 'unapplied' ? [] : p.transitions.map(transition=>({...transition,outcome:outcome === 'rejected_repairable' ? outcome : 'accepted' as const,next:outcome === 'rejected_repairable' ? 'repair' : null}))};
  expect(decideNext(changed)).toMatchObject({ok:true,value:{kind:'stage',stage:{id:'gate'}}});
});
it('pending guidance chooses an author before delivery; the addressed native delivery releases it',()=>{
  const p=completedDecisionFixture(),address=p.attempts[0].address;
  const guide={id:'Guide',kind:'guide' as const,run:p.run,unit:p.launch.unit,expectedCursor:p.cursor,
    intervention:{kind:'guide' as const,address,content:p.brief.bytes}};
  expect(decideNext({...p,intents:[guide]})).toMatchObject({ok:true,value:{kind:'stage',stage:{id:'work'},context:{purpose:'work',final:false}}});
  expect(decideNext({...p,intents:[guide],guideDeliveries:[{guide:'Guide',invocation:{...address,stage:'work'}}]})).toMatchObject({ok:true,value:{kind:'publication'}});
});
