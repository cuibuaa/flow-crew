import './fixtures/rewrite-core-sql.js'; // Register authored effects before importing production consumers.
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {composeInput} from '../dist-rewrite/exec/input.js';
import type {AttemptRequest} from '../dist-rewrite/contract/runtime.js';
import {fixedPlan} from '../dist-rewrite/core/admission.js';
import * as content from '../dist-rewrite/records/content.js';
import {putAuthored,evidenceBytes} from './fixtures/rewrite-bytes.js';
// Register authored effects before loading the real workflow/settlement modules.
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import type { StageAnswer } from '../dist-rewrite/contract/answers.js';
import { gateReview, type AttemptReceipt } from '../dist-rewrite/contract/runtime.js';
import { runWorkflow } from '../dist-rewrite/core/loop.js';
import { settle } from '../dist-rewrite/core/settlement.js';
import { answerSchema } from '../dist-rewrite/contract/answers.js';
import { readEvidence } from '../dist-rewrite/records/evidence.js';
import { decideNext } from '../dist-rewrite/core/decisions.js';
import { putEvidence,readEvents,readProjection,withState } from '../dist-rewrite/records/state.js';
import { stateFixture,type StateFixture } from './fixtures/rewrite-core-sql.js';
import { get } from './fixtures/rewrite-sql.js';
import { workflowFixture } from './fixtures/rewrite-workflow.js';
let f: StateFixture;
beforeEach(async () => { f = await stateFixture(); await f.admit(); });
afterEach(async () => { await f.close(); });
it('round 12 late cancelled receipt retains exact evidence and usage without checkpoint or refusal objects', async () => {
  const address = {run:'Run',stage:'work',attempt:'Late',invocation:1};
  const invocation = {charge:'work' as const,address:{kind:'stage' as const,...address}};
  await f.append(f.execution,[{type:'invocation_reserved',invocation}]);
  const before = await f.projection();
  await f.append(f.control,[{type:'control_intent',intent:{id:'Cancel',kind:'cancel',run:'Run',unit:f.launch.unit,expectedCursor:before.cursor}}]);
  const receipt: AttemptReceipt = {address,before:'a'.repeat(64),after:'b'.repeat(64),ending:'cancelled',closure:'dead',
    audit:f.ref,evidence:[f.ref],usage:{state:'unknown',raw:[f.ref]},inputChars:123};
  const result = await settle(before,receipt,f.execution,f.scope);
  expect(result).toEqual({ok:false,kind:'unknown',detail:'Late receipt retained after cancellation'});
  const after = await f.projection();
  expect({received:after.received,attempts:after.attempts}).toEqual({received:[receipt],attempts:[receipt]});
  expect({checkpoints:after.checkpoints,revisions:after.revisions,stageStates:after.stageStates})
    .toEqual({checkpoints:before.checkpoints,revisions:before.revisions,stageStates:before.stageStates});
});
async function answerReceipt(receipt: AttemptReceipt, answer: StageAnswer) {
  return { ...receipt, answer, answerRef: get(await putEvidence(f.journal, Buffer.from(JSON.stringify(answer)))) };
}
async function resetFixture(patch: Parameters<typeof stateFixture>[0] = {}, graph?: Parameters<typeof stateFixture>[1]) {
  await f.close(); f = await stateFixture(patch, graph); await f.admit();
}
const stage = (id: string, purpose: 'work' | 'gate' = 'work', after: string[] = []) => ({ id, role: 'author', purpose, after,
 ...(purpose === 'gate' ? { commands: [] } : { instruction: 'Finite declared obligation' }) });
it('settles four native answer failures once before parking', async () => {
  const { ports, seen } = workflowFixture(f), native = ports.attempt;
  const endings = ['invalid_answer', 'invalid_answer', 'invalid_answer', 'invalid_answer'] as const;
  ports.attempt = async (request) => { const receipt = get(await native(request)); return { ok: true, value: { ...receipt,
   ending: endings[seen.length - 1], answer: undefined, answerRef: undefined } }; };
  expect(get(await runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal }))).toMatchObject({
   status: 'parked', reason: 'backstop' });
  expect(seen).toHaveLength(4);
  expect((await f.projection()).backstop.failureSuffix).toBe(4);
  const facts = get(await readEvents(f.journal, 0));
  expect(facts.flatMap(e => e.payload.type === 'outcome_settled' ? [e.payload.backstop.failureSuffix] : [])).toEqual([1, 2, 3, 4]);
  const last = (await f.projection()).attempts.at(-1)!;
  expect(await settle(await f.projection(), last, f.execution, f.scope)).toMatchObject({ ok: false, kind: 'conflict' });
  expect((await f.projection()).backstop.failureSuffix).toBe(4);
  get(withState(f.database,true,db => {
    db.prepare("UPDATE runs SET current=json_set(current,'$.backstop',json(?)) WHERE root=?")
      .run(JSON.stringify({gateSuffix:0,failureSuffix:0}),f.journal.root);
    return {ok:true,value:null};
  }));
  expect(await readProjection(f.journal)).toMatchObject({ok:false,kind:'unknown',detail:'Unsupported stored backstop'});
});
it('historical pending raw with an unresolved criterion map parks without inventing a zero score', async () => {
  const {ports} = workflowFixture(f);
  for (const id of ['work','gate']) {
    const p = await f.projection(), next = get(decideNext(p));
    if (next.kind !== 'stage') throw Error('Expected frontier');
    const address = {run:f.location.run,stage:id,attempt:'Historical_'+id,invocation:1};
    const invocation = {charge:'work' as const,address:{kind:'stage' as const,...address}};
    await f.append(f.execution,[{type:'invocation_reserved',invocation}]);
    let raw = get(await ports.attempt({address,invocation,stage:next.stage,role:f.configuration.roles[0],brief:f.brief,plan:p.plan,evidence:[],context:next.context}));
    if (id === 'gate') raw = await answerReceipt(raw,{kind:'gate',answer:{outcome:'rejected_repairable',reason:'Unresolved historical map',criteria:{},findings:[],remainingWork:[]}});
    await f.append(f.execution,[{type:'attempt_received',receipt:raw}]);
    get(await settle(await f.projection(),raw,f.execution,f.scope));
  }
  expect(await f.projection()).toMatchObject({status:'parked',conclusion:{reason:'recovery_unknown'},backstop:{gateSuffix:0,bestPassCount:null}});
});
it('safe work settles delivered before a later command gate without relations', async () => {
  await resetFixture({ commands: [{ id: 'Check', argv: ['synthetic-check'], env: {}, inputs: [], required: true }] });
  const address = { run: 'Run', stage: 'work', attempt: 'WorkAttempt', invocation: 1 };
  await f.append(f.execution, [{ type: 'invocation_reserved', invocation: { charge: 'work', address: { kind: 'stage', ...address } } }]);
  const tree = await f.tree();
  const receipt = await answerReceipt({ address, before: tree, after: tree, ending: 'delivered', closure: 'dead', audit: f.ref,
    evidence: [], usage: { state: 'unknown', raw: [] }, inputChars: 1 }, { kind: 'work', answer: { status: 'delivered',
    summary: 'Ready for review', caveats: [], remainingWork: [], blocks: null } });
  const result = get(await settle(await f.projection(), receipt, f.execution, f.scope));
  expect(result.receipt.ending).toBe('delivered');
  expect(result.projection.attempts.at(-1)?.ending).toBe('delivered');
  expect(result.projection.stageStates.find(state => state.stage === 'work')).toMatchObject({
    state: 'settled', completed: true });
  expect(get(decideNext(result.projection))).toMatchObject({ kind: 'stage', stage: { id: 'gate' } });
  expect(result.projection.commands).toEqual([]);
});

it.each([false,true])('binds an accepted gate to the supplied history even with zero commands: stale=%s',async stale=>{
  const {ports} = workflowFixture(f),native=ports.attempt;
  ports.attempt=async request=>{
    const receipt=get(await native(request));
    if(request.stage.purpose!=='gate'||!stale)return {ok:true,value:receipt};
    const review=get(await putEvidence(f.journal,Buffer.from(JSON.stringify(gateReview({commands:[],lineage:[]},[],[])))));
    const audit=get(await putEvidence(f.journal,Buffer.from(JSON.stringify({address:request.address,input:receipt.evidence[0],review}))));
    return {ok:true,value:{...receipt,audit}};
  };
  const result=get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}));
  const p=await f.projection();expect(p.commands).toEqual([]);
  expect(result.status).toBe(stale?'parked':'complete');
  expect(p.attempts.filter(a=>a.answer?.kind==='gate').map(a=>a.ending)).toEqual(stale?Array(4).fill('invalid_answer'):['delivered']);
});

it.each(['provider_unknown','closure_unknown'] as const)('explicit continuation consumes %s while its raw answer stays history', async ending => {
  const {ports,seen}=workflowFixture(f),native=ports.attempt;
  let first=true;
  ports.attempt=async request=>{
    const result=get(await native(request));
    if(!first)return {ok:true,value:result};
    first=false;
    return {ok:true,value:{...result,ending}};
  };
  expect(get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal})))
    .toMatchObject({status:'parked',reason:'recovery_unknown'});
  const before=await f.projection(),old=before.attempts[0];
  expect(before.checkpoints).toHaveLength(1);
  expect(before.stageStates.find(s=>s.stage==='work')?.state).toBe('pending');
  await f.append(f.control,[{type:'control_intent',intent:{id:'Continue',kind:'resume',run:'Run',unit:f.launch.unit,expectedCursor:before.cursor}}]);
  expect(get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}))).toMatchObject({status:'complete'});
  const after=await f.projection();
  expect(after.attempts[0]).toEqual(old);
  expect(after.received[0].ending).toBe(ending);
  expect(seen.map(request=>request.stage.id)).toEqual(['work','work','gate']);
});



// These are pre-quote-contract journal facts, not newly submitted answers.
it.each([
  ['accepted', 'criterion_unmet'], ['accepted', 'regression'], ['accepted_blocked', 'fail'],
].flatMap(([outcome, item]) => [true].flatMap(final => [false, true].map(applied => ({outcome, item, final, applied})))))
('routes historical authenticated $outcome with $item after upgrade: final=$final applied=$applied', async ({outcome, item, final, applied}) => {
  await resetFixture({allowBlocked:true});
  await f.append(f.execution,[{type:'stage_settled',stage:'work',state:'settled',evidence:[]}]);
  const id = 'gate';
  const address = {run:'Run',stage:id,attempt:'Historical',invocation:1};
  const historical = JSON.parse(JSON.stringify({kind:'gate',answer:{outcome,reason:'Valid under the previous contract',
    criteria:{correct:{status:item === 'fail' ? 'fail' : 'pass',evidence:'Historical evidence'}},
    findings:item === 'fail' ? [] : [{id:'historical',paths:[],reason:'Historical finding',criterionIds:['correct'],class:item}],
    remainingWork:[]}}));
  const frontier = get(decideNext(await f.projection()));
  if (frontier.kind !== 'stage') throw new Error('Expected historical gate frontier');
  expect(answerSchema(frontier.context).parse(historical).ok).toBe(false);
  const tree = await f.tree();
  const receipt = await answerReceipt({address,before:tree,after:tree,ending:'delivered',closure:'dead',audit:f.ref,
    evidence:[],usage:{state:'unknown',raw:[]},inputChars:1},historical);
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',...address}}},
    {type:'attempt_settled',receipt}, {type:'stage_settled',stage:id,state:'settled',evidence:[receipt.answerRef]}]);
  // Give final historical review the same safe checkpoint a settled old run retained.
  if (final) await f.append(f.execution,[{type:'checkpoint',checkpoint:{id:'HistoricalCheckpoint',address,parent:null,state:'safe',
    manifest:f.ref,tree,brief:f.brief.digest,inputHashes:[],evidence:[receipt.answerRef]}}]);
  const p = await f.projection();
  const transition = {type:'gate_transition' as const,stage:id,attempt:address.attempt,
    outcome:historical.answer.outcome,next:null,evidence:[receipt.answerRef]};
  if (applied) await f.append(f.execution,[transition]);
  else expect(get(decideNext(p))).toEqual({kind:'transition',transition});
  const {ports,seen} = workflowFixture(f);
  const result = get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}));
  expect(result.status).toBe(final && outcome === 'accepted_blocked' ? 'accepted_blocked' : 'complete');
  expect(seen.map(request=>request.stage.id)).toEqual(final ? [] : ['later','gate']);
  expect((await f.projection()).attempts.find(item=>item.address.attempt === 'Historical')?.answer).toEqual(historical);
});

it.each(['rejected_irreparable','rejected_repairable'] as const)('corrects a refused answer only after its exact reason reaches the actual next input: %s', async outcome => {
  await f.close();
  f = await stateFixture({title:'A reviewed delivery',body:'Reject trailing input.'});
  Object.assign(f.launch.setup,{tree:await f.tree()});
  await f.admit();
  evidenceBytes().set(f.brief.bytes.path,evidenceBytes().get('authored/'+f.brief.digest)!);
  const config = join(f.root,'feedback-config');
  await mkdir(join(config,'template'),{recursive:true});
  await writeFile(join(config,'template','gate.md'),'Judge the brief.');
  vi.spyOn(content,'changeSince').mockResolvedValue({ok:true,value:{patch:'change.patch',stat:'',otherRoots:[],unpatched:0,baseCommand:'true'}});
  const {ports,seen} = workflowFixture(f), native = ports.attempt;
  ports.attempt = async (request: AttemptRequest) => {
    const receipt = get(await native(request));
    if (request.stage.purpose !== 'gate' || await readFile(join(f.project,'delivery'),'utf8') === 'repair') return {ok:true,value:receipt};
    const input = get(await composeInput(request,answerSchema(request.context),f.scope,config,receipt.before));
    const text = Buffer.from(get(await readEvidence(f.journal,input.input))).toString();
    // The first answer carries a retired quote field; the schema refuses it, and only then does the refusal's reason reach the input.
    const stray = text.includes('Unrecognized key') ? {} : { briefQuote: 'Invented requirement.' };
    return {ok:true,value:await answerReceipt(receipt,{kind:'gate',answer:{outcome,reason:'Trailing input needs repair',
      criteria:{correct:{status:'fail',evidence:'Independent observation',...stray}},
      findings:outcome === 'rejected_repairable' ? [{id:'trailing',class:'criterion_unmet',paths:[],reason:'Trailing input kept',criterionIds:['correct']}] : [],remainingWork:['Reject trailing input']}})};
  };
  expect(get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal})))
    .toMatchObject(outcome === 'rejected_irreparable' ? {status:'failed',reason:'gate_irreparable'} : {status:'complete',reason:'completed'});
  expect(seen.map(request=>request.stage.id)).toEqual(outcome === 'rejected_irreparable'
    ? ['work','gate','gate'] : ['work','gate','gate','repair','gate']);
  const p = await f.projection(), invalid = p.attempts.find(receipt=>receipt.ending === 'invalid_answer')!;
  expect(invalid.answer).toBeUndefined();
  expect(seen[2].evidence).toEqual(expect.arrayContaining(invalid.evidence));
  expect(p.attempts[2]).toMatchObject({ending:'delivered',answer:{kind:'gate',answer:{
    outcome,criteria:{correct:{status:'fail',evidence:'Independent observation'}}}}});
  if (outcome === 'rejected_repairable') expect(p.transitions.map(item=>item.outcome)).toEqual(['rejected_repairable','accepted']);
});

it('completes on an accepting verdict whose advisory findings report malformed details, and keeps them readable', async () => {
  const {ports,seen} = workflowFixture(f), native = ports.attempt;
  const findings = [
    {id:'report',paths:['delivery'],reason:'The report omits one caveat.',criterionIds:['correct'],class:'advisory' as const},
    {id:'scratch',paths:['src/a.ts','src/b.ts','src/c.ts','src/d.ts','src/e.ts','src/f.ts','scorer-scratch/','../outside'],
      reason:'A scratch directory remains.',criterionIds:[],class:'advisory' as const},
    {id:'2: odd',paths:['delivery',7],reason:'DEEP',criterionIds:['the report'],class:'advisory' as const}];
  ports.attempt = async request => {
    const receipt = get(await native(request));
    if (request.stage.purpose !== 'gate') return {ok:true,value:receipt};
    // As an attempt does it: the provider's bytes are the evidence, and the receipt carries what receiving them yields.
    const sent = JSON.stringify({kind:'gate',answer:{outcome:'accepted',reason:'Every criterion passes.',
      criteria:{correct:{status:'pass',evidence:'Independent observation'}},findings,remainingWork:[]}})
      .replace('"DEEP"','['.repeat(7500)+']'.repeat(7500));
    return {ok:true,value:{...receipt,answer:get(answerSchema(request.context).parse(JSON.parse(sent))),
      answerRef:get(await putEvidence(f.journal,Buffer.from(sent)))}};
  };
  expect(get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal})))
    .toMatchObject({status:'complete',reason:'completed'});
  expect(seen.map(request=>request.stage.id)).toEqual(['work','gate']);
  // The stored-answer reader must admit what the receiving grammar admitted.
  expect((await f.projection()).attempts.at(-1)).toMatchObject({ending:'delivered',answer:{kind:'gate',answer:{outcome:'accepted',
    findings:[...findings.slice(0,2),{...findings[2],paths:['(not sent as text)'],reason:'(not sent as text)'}]}}});
});

it('reruns a command when its current mutable input changes outside the checkpoint tree', async () => {
  const old = putAuthored(Buffer.from('old input')), changed = putAuthored(Buffer.from('changed input'));
  const tree = putAuthored(Buffer.from('authored generation')).sha256;
  vi.spyOn(content,'captureTree').mockResolvedValue({ok:true,value:tree});
  await resetFixture({inputs:[{id:'Mutable',path:'mutable',kind:'file',frozen:false}],
    commands:[{id:'Check',argv:['inert'],env:{},inputs:['Mutable'],required:true}]}, {stages:[
      {...stage('work'),commands:['Check']},{...stage('gate','gate',['work']),repair:{stage:'repair',returnsTo:'gate'}},stage('repair')]});
  let current = old;
  vi.spyOn(content,'hashInputs').mockImplementation(async () => ({ok:true,value:[current]}));
  vi.spyOn(content,'settleFrozenInputs').mockResolvedValue({ok:true,value:{state:'unchanged',inputs:[old],evidence:[]}});
  const capture = content.captureCheckpoint;
  vi.spyOn(content,'captureCheckpoint').mockImplementation(async (...args) => {
    const cp = get(await capture(...args));
    return {ok:true,value:{...cp,tree,inputHashes:[old]}};
  });
  const {ports} = workflowFixture(f), publish = ports.publishStatus;
  ports.publishStatus = async (...args) => {
    if ((await f.projection()).attempts.some(receipt => receipt.address.stage === 'work')) current = changed;
    return publish(...args);
  };
  get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}));
  expect((await f.projection()).commands.map(receipt => receipt.key.inputHashes)).toEqual([[old.sha256],[changed.sha256]]);
});

it('runs required commands only and supplies the gate with the still-declared optional command', async () => {
  const commands = ['Verify','Optional'].map(id => ({id,argv:['inert'],env:{},inputs:[],required:id === 'Verify'}));
  const graph = fixedPlan({...f.brief.declaration,commands});
  await resetFixture({commands},{stages:graph.stages.map(stage=>({...stage,role:'author'}))});
  const {ports,seen} = workflowFixture(f);
  get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}));
  const gate = seen.find(request=>request.stage.purpose === 'gate')!;
  expect(gate.stage.commands).toEqual(['Verify']);
  expect(gate.brief.declaration.commands.map(command=>[command.id,command.required])).toEqual([['Verify',true],['Optional',false]]);
  expect([...new Set((await f.projection()).commands.map(receipt=>receipt.command))]).toEqual(['Verify']);
});
