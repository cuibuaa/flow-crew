import './fixtures/rewrite-core-sql.js'; // Register authored effects before importing production consumers.
// Register authored effects before loading the real workflow/settlement modules.
import { afterEach,beforeEach,expect,it } from 'vitest';
import type { AttemptReceipt } from '../dist-rewrite/contract/runtime.js';
import { runWorkflow } from '../dist-rewrite/core/loop.js';
import { settle } from '../dist-rewrite/core/settlement.js';
import { answerSchema } from '../dist-rewrite/contract/answers.js';
import { decideNext } from '../dist-rewrite/core/decisions.js';
import { putEvidence,readProjection,withState } from '../dist-rewrite/records/state.js';
import { stateFixture,type StateFixture } from './fixtures/rewrite-core-sql.js';
import { get } from './fixtures/rewrite-sql.js';
import { workflowFixture } from './fixtures/rewrite-workflow.js';
let f: StateFixture;
beforeEach(async () => { f = await stateFixture(); await f.admit(); });
afterEach(async () => { await f.close(); });
const run = (ports: ReturnType<typeof workflowFixture>['ports']) =>
  runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal });
/** Authored content has one tree. An author that edited is one whose session started from another. */
const edited = <T extends AttemptReceipt>(receipt: T): T => ({ ...receipt, before: 'a'.repeat(64) });
async function resetFixture(patch: Parameters<typeof stateFixture>[0] = {}) { await f.close(); f = await stateFixture(patch); await f.admit(); }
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
it('refuses a stored backstop it cannot read', async () => {
  get(withState(f.database,true,db => {
    db.prepare("UPDATE runs SET current=json_set(current,'$.backstop',json(?)) WHERE root=?")
      .run(JSON.stringify({gateSuffix:0,failureSuffix:0}),f.journal.root);
    return {ok:true,value:null};
  }));
  expect(await readProjection(f.journal)).toMatchObject({ok:false,kind:'unknown',detail:'Unsupported stored backstop'});
});

it('leaves the author stage running until the check, which is the next step and settles it', async () => {
  await resetFixture({ commands: [{ id: 'Check', argv: ['synthetic-check'], env: {}, inputs: [], required: true }] });
  const address = { run: 'Run', stage: 'work', attempt: 'WorkAttempt', invocation: 1 };
  await f.append(f.execution, [{ type: 'invocation_reserved', invocation: { charge: 'work', address: { kind: 'stage', ...address } } },
    { type: 'stage_settled', stage: 'work', state: 'running', evidence: [] }]);
  const tree = await f.tree();
  const answer = { kind: 'work' as const, answer: { status: 'delivered' as const, summary: 'Written', caveats: [], remainingWork: [], blocks: null } };
  const receipt: AttemptReceipt = { address, before: tree, after: tree, ending: 'delivered', closure: 'dead', audit: f.ref,
    evidence: [], usage: { state: 'unknown', raw: [] }, inputChars: 1, answer, answerRef: get(await putEvidence(f.journal, Buffer.from(JSON.stringify(answer)))) };
  const result = get(await settle(await f.projection(), receipt, f.execution, f.scope));
  expect(result.receipt.ending).toBe('delivered');
  expect(result.projection.stageStates.find(state => state.stage === 'work')).toMatchObject({ state: 'running' });
  expect(get(decideNext(result.projection, null))).toMatchObject({ kind: 'check', receipt: { address } });
  expect(await settle(await f.projection(), receipt, f.execution, f.scope)).toMatchObject({ ok: false, kind: 'conflict' });
  const { ports, seen } = workflowFixture(f);
  expect(get(await run(ports))).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'none' } });
  expect(seen).toEqual([]);
  expect((await f.projection()).stageStates.find(state => state.stage === 'work')).toMatchObject({ state: 'settled' });
});

it.each(['provider_unknown','closure_unknown'] as const)('explicit continuation consumes %s while its raw answer stays history', async ending => {
  await resetFixture({ review: true });
  const {ports,seen}=workflowFixture(f),native=ports.attempt;
  let first=true;
  // The first session changes nothing; the one after the resume edits.
  ports.attempt=async request=>{
    const result=get(await native(request));
    if(!first)return {ok:true,value:request.stage.purpose==='work'?edited(result):result};
    first=false;
    // As an attempt records it: a session that did not end with a final answer carries none.
    return {ok:true,value:{...result,ending,answer:undefined}};
  };
  expect(get(await run(ports))).toMatchObject({status:'parked',reason:'attempt_failed'});
  const before=await f.projection(),old=before.attempts[0];
  expect(before.rounds).toMatchObject([{check:'none'}]);
  expect(before.stageStates.find(s=>s.stage==='work')?.state).toBe('pending');
  await f.append(f.control,[{type:'control_intent',intent:{id:'Continue',kind:'resume',run:'Run',unit:f.launch.unit,expectedCursor:before.cursor}}]);
  expect(get(await run(ports))).toMatchObject({status:'complete'});
  const after=await f.projection();
  expect(after.attempts[0]).toEqual(old);
  expect(after.received[0].ending).toBe(ending);
  expect(seen.map(request=>request.stage.id)).toEqual(['work','work','review']);
});

it('keeps a review whose finding details are malformed readable and flags the delivery', async () => {
  await resetFixture({ review: true });
  const {ports,seen} = workflowFixture(f), native = ports.attempt;
  ports.attempt = async request => {
    const receipt = get(await native(request));
    if (request.stage.purpose !== 'review') return {ok:true,value:edited(receipt)};
    // As an attempt does it: the provider's bytes are the evidence, and the receipt carries what receiving them yields.
    const sent = JSON.stringify({kind:'review',answer:{summary:'Observed.',findings:[{reason:'DEEP',command:7,output:'o'}]}})
      .replace('"DEEP"','['.repeat(7500)+']'.repeat(7500));
    return {ok:true,value:{...receipt,answer:get(answerSchema(request.context).parse(JSON.parse(sent))),
      answerRef:get(await putEvidence(f.journal,Buffer.from(sent)))}};
  };
  expect(get(await run(ports))).toMatchObject({status:'complete',reason:'completed',delivery:{check:'none',review:'no_failure'}});
  expect(seen.map(request=>request.stage.id)).toEqual(['work','review']);
  // The stored-answer reader must admit what the receiving grammar admitted.
  expect((await f.projection()).attempts.at(-1)).toMatchObject({ending:'delivered',answer:{kind:'review',
    answer:{findings:[{reason:'(not sent as text)',command:'',output:'o'}]}}});
});

it('runs the required commands only; an optional command stays declared and unrun', async () => {
  const commands = ['Verify','Optional'].map(id => ({id,argv:['inert'],env:{},inputs:[],required:id === 'Verify'}));
  await resetFixture({commands});
  const {ports,seen} = workflowFixture(f);
  expect(get(await run(ports))).toMatchObject({status:'complete',delivery:{check:'passed',review:'none'}});
  expect(seen[0].brief.declaration.commands.map(command=>[command.id,command.required])).toEqual([['Verify',true],['Optional',false]]);
  expect((await f.projection()).commands.map(receipt=>receipt.command)).toEqual(['Verify']);
});
