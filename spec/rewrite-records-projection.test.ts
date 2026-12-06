import { join } from 'node:path';
import { stateFixture, type StateFixture } from './fixtures/rewrite-core-sql.js';
import { validStatus, currentStatus, withCurrentBoot, activityNotices } from '../dist-rewrite/contract/status.mjs';
import { DatabaseSync } from 'node:sqlite';
import { reserveCommand, readAdvisoryActivity } from '../dist-rewrite/records/state.js';
import { activityRecorder } from '../dist-rewrite/ops/ports.js';
import { sqlFixture, get, type SqlFixture } from './fixtures/rewrite-sql.js';
import { afterEach, beforeEach, expect, it, describe, vi } from 'vitest';
import { appendEvents, readEvents, listProjections, openJournal, readProjection, statusView, withState } from '../dist-rewrite/records/state.js';
let f: SqlFixture;
beforeEach(async () => { f = await sqlFixture(); });
afterEach(async () => { await f.close(); });
it.each([
  ['parked','attempt_failed',false],['failed','attempt_failed',true],['cancelled','cancelled',true],
  ['escalated','recovery_unknown',true],['incomplete','outputs_unpreserved',true],['complete','completed',true]
] as const)('reducer owns the %s retention state, historical measurement and cleanup completion',async(status,reason,ended)=>{
  await f.admit();
  await f.append(f.execution,[{type:'lifecycle',conclusion:{status,reason,detail:'Recorded end'}},
    {type:'run_observed',observation:{unit:f.launch.unit,state:'inactive',owner:null,evidence:[],detail:'Same ending batch'}}]);
  const read=()=>get(withState(f.database,false,db=>({ok:true,value:JSON.parse(String(db.prepare('SELECT current FROM runs WHERE root=?').get(f.journal.root)!.current))})));
  const request=read().heldSpace;
  expect(!!request).toBe(ended);
  if(!ended)return;
  expect(request.ending).toBe((await f.projection()).statusSince);
  expect(request.ending).toBe((await f.projection()).cursor);
  const payload={type:'held_measured' as const,ending:request.ending,bytes:42};
  expect(await appendEvents(f.execution,null,[{...payload,ending:request.ending+1}])).toMatchObject({ok:false,kind:'conflict'});
  await f.append(f.execution,[payload,payload]);
  expect(read().heldSpace).toEqual({...request,bytes:42});
  expect(await appendEvents(f.execution,null,[{...payload,bytes:43}])).toMatchObject({ok:false,kind:'conflict'});
  await f.append(f.control,[{type:'delivery_preserved',at:'2030-01-01T00:00:00.000Z',delivery:'/synthetic/delivery'}]);
  expect(read().heldSpace.bytes).toBe(42);
  await f.append(f.control,[{type:'reclaim_completed'}]);
  expect(read().heldSpace).toBeUndefined();
  expect(await appendEvents(f.control,null,[payload])).toMatchObject({ok:false,kind:'conflict'});
});
it.each(['active','status-only','ended','reclaimed','ended-reclaimed','reclaimed-measured','event-reclaimed','zero','bad-boundary'] as const)('upcasts positive current facts: %s',async mode=>{
  await f.admit();
  if(mode!=='active')await f.append(f.execution,[{type:'lifecycle',conclusion:{status:'failed',reason:'attempt_failed',detail:'Historical end'}}]);
  const receipt={at:'2030-01-01T00:00:00.000Z',delivery:'/synthetic/old-delivery'};
  const row=()=>get(withState(f.database,false,db=>({ok:true,value:db.prepare('SELECT current FROM runs WHERE root=?').get(f.journal.root)!.current})));
  const value=JSON.parse(String(row())),boundary=value.statusSince;
  get(withState(f.database,true,db=>{
    delete value.heldSpace;delete value.reclaimCompleted;delete value.delivery;
    if(mode.includes('reclaimed')&&mode!=='event-reclaimed')value.reclaimed=receipt;
    if(mode==='reclaimed'||mode==='status-only')delete value.timeline.endedAt;
    if(mode==='reclaimed-measured')value.heldSpace={ending:value.statusSince,writer:'control',bytes:42};
    if(mode==='zero')value.heldSpace={ending:value.statusSince,writer:'control',bytes:0};
    if(mode==='bad-boundary')value.statusSince=Number(db.prepare('SELECT cursor FROM runs WHERE root=?').get(f.journal.root)!.cursor)+1;
    db.prepare('UPDATE runs SET current=? WHERE root=?').run(JSON.stringify(value),f.journal.root);
    return {ok:true,value:null};
  }));
  if(mode==='event-reclaimed')await f.append(f.control,[{type:'run_reclaimed',...receipt}]);
  const before=row(),view=()=>withState(f.database,false,db=>statusView(db,f.journal,'2031-01-01T00:00:00.000Z',null));
  if(mode==='bad-boundary'){
    expect(view()).toMatchObject({ok:false});value.statusSince=boundary;
    get(withState(f.database,true,db=>{db.prepare('UPDATE runs SET current=? WHERE root=?').run(JSON.stringify(value),f.journal.root);return {ok:true,value:null};}));return;
  }
  const result=get(view());expect(get(view())).toEqual(result);expect(row()).toBe(before);
  expect(result.heldSpacePending).toBe(mode==='ended'?true:undefined);
  expect(result.heldBytes).toBe(mode==='zero'?0:undefined);
  expect(result.reclaimed).toEqual(mode.includes('reclaimed')?receipt:undefined);
  await f.append(f.control,[{type:'run_observed',observation:{unit:f.launch.unit,state:'inactive',owner:null,evidence:[],detail:'Later accounting'}}]);
  const later=get(view());for(const key of ['heldSpacePending','heldBytes','reclaimed'] as const)expect(later[key]).toEqual(result[key]);
  const canonical=JSON.parse(String(row()));
  if(mode==='ended')expect(canonical.heldSpace).toEqual({ending:canonical.statusSince,at:canonical.timeline.endedAt,writer:'control'});
  if(mode.includes('reclaimed')){
    expect(canonical.heldSpace).toBeUndefined();
    expect(await appendEvents(f.control,null,[{type:'held_measured',ending:canonical.statusSince,bytes:5}])).toMatchObject({ok:false,kind:'conflict'});
  }
});
it('pre-admission state is unavailable and discovered as an explicit failure', async () => {
  expect(await readProjection(f.journal)).toMatchObject({ ok: false, kind: 'unavailable' });
  expect(get(await listProjections(f.location.storeRoot, f.database))).toHaveLength(1);
  expect(get(await listProjections(f.location.storeRoot, f.database))[0].projection).toMatchObject({ ok: false, kind: 'unavailable' });
});
it('reads admitted current rows with independent initial stage states', async () => {
  await f.admit();
  expect(await f.projection()).toMatchObject({ status: 'pending', statusSince: 5, currentStage: null, cursor: 5, restoring: null });
  expect((await f.projection()).stageStates.slice().sort((a, b) => a.stage.localeCompare(b.stage))).toEqual([{ stage: 'gate',
   state: 'pending', obligation: 'Revision:1', completed: false }, { stage: 'repair', state: 'dormant', obligation: 'Revision:2',
   completed: false }, { stage: 'work', state: 'pending', obligation: 'Revision:0', completed: false }]);
  const snapshot = get(withState(f.database,false,db=>statusView(db,f.journal,'2031-01-01T00:00:00.000Z',null)));
  expect(snapshot.stages!.find(stage=>stage.id==='repair')).toMatchObject({state:'dormant',attempts:0,startedAt:null,settledAt:null,segments:[]});
});

it('keeps statusSince at the batch that changed status through reads and irrelevant observations', async () => {
  await f.admit();
  await f.append(f.execution, [{ type: 'invocation_reserved', invocation: { charge: 'work', address: { kind: 'stage', run: 'Run',
   stage: 'work', attempt: 'Attempt', invocation: 1 } } }]);
  expect((await f.projection()).statusSince).toBe(6);
  await f.append(f.execution, [{ type: 'outputs_preserved', receipt: { preserved: false, artifacts: [], detail: '' } }]);
  expect((await f.projection()).statusSince).toBe(6);
  await f.append(f.execution, [{ type: 'lifecycle', conclusion: { status: 'parked', reason: 'attempt_failed', detail: 'pause' } }, {
   type: 'outputs_preserved', receipt: { preserved: false, artifacts: [], detail: '' } }]);
  expect((await f.projection()).statusSince).toBe(9);
  const reopened = get(await openJournal(f.location, 'read'));
  expect(get(await readProjection(reopened))).toEqual(await f.projection());
});

it.each(['failed', 'complete', 'cancelled'] as const)('obligations never reopen a %s run or admit workflow parks', async status => {
  await f.admit();
  const ending = { status, reason: status === 'failed' ? 'attempt_failed' as const : status === 'complete' ? 'completed' as const : 'cancelled' as const,
    detail: 'Finished' };
  await f.append(f.execution, [{ type: 'lifecycle', conclusion: ending }]);
  const obligation = { kind: 'closure-unconfirmed' as const, detail: 'Unreaped group', members: [{pid:123,state:'Z',parent:1}] };
  await f.append(f.control, [{ type: 'obligation', obligation, open: true }]);
  expect(await f.projection()).toMatchObject({ status, conclusion: ending, obligations: [obligation] });
  const reopened = get(await openJournal(f.location, 'read'));
  expect(get(await readProjection(reopened))).toEqual(await f.projection());
  for (const reason of ['attempt_failed', 'recovery_unknown'] as const) expect(await appendEvents(f.execution, null,
    [{ type: 'lifecycle', conclusion: { status: 'parked', reason, detail: 'Independent criterion map is unresolved' } }]))
    .toMatchObject({ ok: false, kind: 'conflict' });
  expect(await appendEvents(f.control, null, [{ type: 'control_intent', intent: { id:'Resume',kind:'resume',run:'Run',unit:f.launch.unit,
    expectedCursor:(await f.projection()).cursor } }])).toMatchObject({ok:false,kind:'conflict'});
  await f.append(f.control, [{ type: 'obligation', obligation, open: false }]);
  expect(await f.projection()).toMatchObject({ status, conclusion: ending, obligations: [] });
});

it('only a running lifecycle parks on a blocking obligation, naming it', async () => {
  await f.admit();
  const obligation = {kind:'closure-unconfirmed' as const,detail:'Group unconfirmed',members:[]};
  await f.append(f.control,[{type:'obligation',obligation,open:true}]);
  expect((await f.projection()).status).toBe('pending');
  await f.append(f.control,[{type:'obligation',obligation,open:false}]);
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',run:'Run',stage:'work',attempt:'Attempt',invocation:1}}}]);
  await f.append(f.control,[{type:'obligation',obligation,open:true}]);
  expect(await f.projection()).toMatchObject({status:'parked',conclusion:{detail:'closure-unconfirmed: Group unconfirmed'}});
});

it.each(['closure-unconfirmed','accounting-unsettled','claim-unreleased'] as const)('%s attention appears in status and only blocking obligations park', async kind => {
  await f.admit();
  await f.append(f.execution,[{type:'stage_settled',stage:'work',state:'running',evidence:[]},
    {type:'active_time_opened',interval:{id:'Open',owner:f.owner,openedAt:new Date().toISOString(),spentMs:null}}]);
  await f.append(f.control,[{type:'obligation',open:true,obligation:{kind,detail:'Interrupted activation',members:[]}}]);
  const reason = kind.replaceAll('-','_');
  const status = kind === 'accounting-unsettled' ? 'running' : 'parked';
  const stopReason = status === 'running' ? null : reason;
  expect((await f.projection()).conclusion?.reason ?? null).toBe(stopReason);
  const {statusView,withState} = await import('../dist-rewrite/records/state.js');
  expect(get(withState(f.database,false,db => statusView(db,f.journal,new Date().toISOString(),null)))).toMatchObject({status,stopReason,attention:{reason}});
});
it('a live interval remains ordinary work after an unrelated workflow park', async () => {
  await f.admit();
  await f.append(f.execution,[{type:'active_time_opened',interval:{id:'Live',owner:f.owner,openedAt:new Date().toISOString(),spentMs:null}},
    {type:'lifecycle',conclusion:{status:'parked',reason:'attempt_failed',detail:'Human decision'}}]);
  expect((await f.projection()).obligations).toEqual([]);
});
it('authenticated owner closure derives accounting attention without a caller failure', async () => {
  await f.admit();
  await f.append(f.execution,[{type:'active_time_opened',interval:{id:'Dead',owner:f.owner,openedAt:new Date().toISOString(),spentMs:null}},
    {type:'stage_settled',stage:'work',state:'running',evidence:[]}]);
  await f.append(f.control,[{type:'owner_closed',owner:f.owner}]);
  expect(await f.projection()).toMatchObject({status:'running',obligations:[{kind:'accounting-unsettled'}]});
  expect((await f.projection()).conclusion).toBeUndefined();
});

it.each(['closure-unconfirmed','claim-unreleased'] as const)('atomic reservation refuses pending %s', async kind => {
  await f.admit();
  await f.append(f.control,[{type:'obligation',open:true,obligation:{kind,detail:'Dead activation',members:[]}}]);
  const before = await f.projection();
  expect(await appendEvents(f.execution,null,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',run:'Run',stage:'work',attempt:'New',invocation:1}}}]))
    .toMatchObject({ok:false,kind:'conflict'});
  expect(await f.projection()).toEqual(before);
});

it.each(['accounting-unsettled', 'closure-unconfirmed', 'claim-unreleased'] as const)(
  'resume applies the blocking rule with an open %s obligation', async kind => {
    await f.admit();
    // Keep genuine dead-activation bookkeeping open so reduction cannot erase the obligation.
    await f.append(f.execution, [
      { type: 'active_time_opened', interval: { id: 'Interrupted', owner: f.owner,
        openedAt: new Date().toISOString(), spentMs: null } },
      { type: 'stage_settled', stage: 'work', state: 'running', evidence: [] },
      { type: 'lifecycle', conclusion: { status: 'parked', reason: 'attempt_failed', detail: 'Workflow needs a human decision' } },
    ]);
    await f.append(f.control, [{ type: 'owner_closed', owner: f.owner }]);
    if (kind !== 'accounting-unsettled') await f.append(f.control,
      [{ type: 'obligation', open: true, obligation: { kind, detail: 'Unresolved effect ownership', members: [] } }]);
    const before = await f.projection();
    expect(before).toMatchObject({ status: 'parked', obligations: expect.arrayContaining([
      expect.objectContaining({ kind: 'accounting-unsettled' }), expect.objectContaining({ kind }),
    ]) });
    const result = await appendEvents(f.control, before.cursor, [{ type: 'control_intent', intent: {
      id: 'Resume', kind: 'resume', run: 'Run', unit: f.launch.unit, expectedCursor: before.cursor,
    } }]);
    if (kind === 'accounting-unsettled') {
      get(result);
      expect(await f.projection()).toMatchObject({ status: 'pending', obligations: before.obligations,
        intervals: before.intervals, intents: [expect.objectContaining({ kind: 'resume' })] });
      await f.append(f.execution, [{ type: 'invocation_reserved', invocation: { charge: 'work',
        address: { kind: 'stage', run: 'Run', stage: 'work', attempt: 'Resumed', invocation: 1 } } }]);
      expect(await f.projection()).toMatchObject({ status: 'running', obligations: before.obligations });
    } else {
      expect(result).toMatchObject({ ok: false, kind: 'conflict' });
      expect(await f.projection()).toEqual(before);
    }
  });

it('projects the stage from a stage-start command before the first author attempt', async () => {
  await f.admit();
  await f.append(f.control,[{type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.owner,evidence:[],detail:'Authored live activation'}}]);
  const invocation = {charge:'command' as const,address:{kind:'stage' as const,run:'Run',stage:'work',attempt:'BeforeAuthor',invocation:1}};
  const reservation = {key:{tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:'c'.repeat(64)},
    identity:'Prepare',invocation,state:'reserved' as const};
  await f.append(f.execution,[{type:'invocation_reserved',invocation},{type:'command_reserved',reservation}]);
  expect(await f.projection()).toMatchObject({status:'running',currentStage:'work',attempts:[],
    stageStates:expect.arrayContaining([expect.objectContaining({stage:'work',state:'running'})])});
  const facts = get(await readEvents(f.journal,0));
  const startedAt = facts.find(event => event.payload.type === 'invocation_reserved')!.at;
  const publishedAt = new Date(Date.parse(startedAt)+10_000).toISOString();
  const snapshot = get(withState(f.database,false,db => statusView(db,f.journal,publishedAt,null)));
  expect(snapshot).toMatchObject({status:'running',currentStage:'work',step:{label:'Command Prepare',startedAt,elapsedMs:10_000}});
  const reopened = get(await openJournal(f.location,'read'));
  expect(get(await readProjection(reopened))).toEqual(await f.projection());
  const nextInvocation={...invocation,address:{...invocation.address,attempt:'SecondCommand'}};
  await f.append(f.execution,[{type:'invocation_reserved',invocation:nextInvocation},{type:'command_reserved',reservation:{
    ...reservation,key:{...reservation.key,context:'d'.repeat(64)},identity:'VerifyNext',invocation:nextInvocation}}]);
  expect(get(withState(f.database,false,db=>statusView(db,f.journal,publishedAt,null))).step.label).toBe('Command VerifyNext');

  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{...invocation.address,attempt:'Author'}}}]);
  expect(await f.projection()).toMatchObject({status:'running',currentStage:'work'});
  expect(get(withState(f.database,false,db => statusView(db,f.journal,publishedAt,null))).step.label).toBe('author · attempt 1');
  await f.append(f.execution,[{type:'lifecycle',conclusion:{status:'cancelled',reason:'cancelled',detail:'Stopped'}}]);
  expect(await f.projection()).toMatchObject({status:'cancelled',currentStage:null});
});
it('setup and final command reservations do not invent a current stage', async () => {
  await f.admit();
  for (const [index,kind] of (['setup','final'] as const).entries()) {
    const invocation = {charge:'command' as const,address:{kind,run:'Run'}};
    await f.append(f.execution,[{type:'invocation_reserved',invocation},{type:'command_reserved',reservation:{
      key:{tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:String(index).repeat(64)},
      identity:'Prepare',invocation,state:'reserved'}}]);
    expect((await f.projection()).currentStage).toBeNull();
  }
});

it('refuses a command stage absent from the admitted plan without advancing status', async () => {
  await f.admit();
  const invocation = {charge:'command' as const,address:{kind:'stage' as const,run:'Run',stage:'Undefined',attempt:'Attempt',invocation:1}};
  const before = await f.projection();
  expect(await appendEvents(f.execution,before.cursor,[{type:'invocation_reserved',invocation},{type:'command_reserved',reservation:{
    key:{tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:'c'.repeat(64)},identity:'Check',invocation,state:'reserved'}}]))
    .toMatchObject({ok:false,kind:'invalid'});
  expect(await f.projection()).toEqual(before);
});

it('labels a gate attempt from its admitted purpose', async () => {
  await f.admit();
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',run:'Run',stage:'gate',attempt:'Review',invocation:1}}}]);
  expect(get(withState(f.database,false,db=>statusView(db,f.journal,'2031-01-01T00:00:00.000Z',null))).step.label).toBe('gate · attempt 1');
});

it.each(['cgroup','marker'] as const)('status retains the %s receipt guarantee and unknown-environment detail without replay', async guarantee => {
  await f.admit();
  const containment = guarantee === 'cgroup' ? {kind:guarantee,inode:'123',path:'/scope'}
    : {kind:guarantee,marker:'11111111-1111-4111-8111-111111111111'};
  const owner = {...f.owner,containment};
  const detail = guarantee === 'marker' ? 'marker: best effort; unreadable PID 77 not signalled; owner retired' : 'cgroup: proven recursive descendant closure.';
  const ref = {path:'evidence',sha256:'a'.repeat(64)};
  await f.append(f.execution,[{type:'ownership',owner,state:'live'},
    {type:'process',receipt:{owner,state:'closed',exit:0,signal:null,stdout:ref,stderr:ref,durationMs:1,scope:'group',guarantee,detail,unknownPids:guarantee === 'marker' ? [77] : []}}]);
  expect(get(await readEvents(f.journal,0)).at(-1)?.payload).toMatchObject({type:'process',receipt:{owner:{containment},guarantee,detail}});
  const view = () => get(withState(f.database,false,db=>statusView(db,f.journal,new Date().toISOString(),null)));
  expect(view().host.interpretation).toContain(detail);
  expect(view().host.interpretation).toContain(detail);
});

it('command reservations require adjacent matching invocation facts and create no advisory rows',async()=>{
  await f.admit();
  const invocation={charge:'command' as const,address:{kind:'stage' as const,run:'Run',stage:'gate',attempt:'Attempt',invocation:1}};
  const reservation={identity:'Check',key:{tree:'a'.repeat(64),context:'b'.repeat(64),declaration:'c'.repeat(64),inputHashes:[]},
    invocation,state:'reserved' as const};
  const before=(await f.projection()).cursor;
  for(const payload of [{type:'invocation_reserved' as const,invocation},{type:'command_reserved' as const,reservation}])
    expect(await appendEvents(f.execution,before,[payload])).toMatchObject({ok:false,kind:'conflict'});
  expect(await appendEvents(f.execution,before,[{type:'invocation_reserved',invocation},
    {type:'outputs_preserved',receipt:{preserved:false,artifacts:[],detail:'Unrelated fact in the same transaction'}},
    {type:'command_reserved',reservation}])).toMatchObject({ok:false,kind:'conflict'});
  await f.append(f.execution,[{type:'invocation_reserved',invocation},{type:'command_reserved',reservation}]);
  expect((await f.projection()).reservations).toMatchObject([{identity:'Check',invocation}]);
  expect((await f.projection()).activity).toBeUndefined();
  const {readAdvisoryActivity}=await import('../dist-rewrite/records/state.js');
  expect(get(readAdvisoryActivity(f.journal))).toEqual([]);
});

function view(f: StateFixture, time: string, elapsed: number | null) {
  return withState(f.database, false, db => statusView(db, f.journal, time, elapsed));
}
describe('committed status fields', () => {
  let f: StateFixture;
  const at = '2030-01-01T00:00:00.000Z';
  const publish = (time = at, elapsed: number | null = 0) => view(f, time, elapsed);
  beforeEach(async () => { f = await stateFixture(); await f.admit(); });
  afterEach(async () => { await f.close(); });
it.each([
  ['parked','backstop',3,0],['parked','backstop',1,4],['parked','attempt_failed',0,0],['parked','recovery_unknown',0,0],
  ['complete','completed',0,0],['accepted_blocked','accepted_blocked',0,0],
  ['incomplete','command_missing',0,0],['incomplete','command_nonzero',0,0],['incomplete','command_unfinished',0,0],
  ['incomplete','outputs_unpreserved',0,0],['failed','gate_irreparable',0,0],['failed','attempt_failed',0,0],
  ['failed','contract_refused',0,0],['failed','isolation_refused',0,0],['escalated','recovery_unknown',0,0],['cancelled','cancelled',0,0]
] as const)('emits notification-ready %s/%s without interpreting the detail prose',async(status,reason,gateSuffix,failureSuffix)=>{
  const {initialBackstop}=await import('../dist-rewrite/contract/runtime.js');
  // Reconstruct is deliberately not used to invent an outcome: canonical suffixes enter through the real settlement batch.
  if(reason==='backstop') {
    const tree=await f.tree();
    const receipt:any={address:{run:'Run',stage:'gate',attempt:'Attempt',invocation:1},ending:'technical_failure',
      before:tree,after:tree,audit:f.ref,closure:'dead',usage:{state:'unknown',raw:[]},evidence:[],inputChars:0};
    await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'technical',address:{kind:'stage',...receipt.address}}},
      {type:'attempt_settled',receipt},{type:'outcome_settled',address:receipt.address,obligation:'Revision:1',completed:false,
        backstop:{...initialBackstop(),gateSuffix,failureSuffix}}]);
  }
  await f.append(f.execution,[{type:'lifecycle',conclusion:{status,reason,detail:'Opaque raw provider/context diagnostic'}}]);
  const recordedAt=(await f.projection()).timeline!.lastActivityAt;
  const emitted=get(publish());expect(validStatus(emitted)).toBe(true);
  expect(emitted.backstop.pausedAt).toBe(reason==='backstop'?recordedAt:undefined);
  expect(get(publish('2031-01-01T00:00:00.000Z')).backstop.pausedAt).toBe(emitted.backstop.pausedAt);
  expect(emitted.attention).toMatchObject({reason,detail:'Opaque raw provider/context diagnostic'});
  expect(emitted.backstop.condition).toBe(reason==='backstop'?gateSuffix>=3?'gate':'failure':null);

});

it.each(['accepted','accepted_blocked','rejected_repairable','rejected_irreparable'] as const)('emits authenticated delivery %s, with no declared result labels, from current settlement rows',async outcome=>{
  const tree=await f.tree();
  for(const stage of ['gate']) {
    const address={run:'Run',stage,attempt:'Attempt',invocation:1};
    const receipt:any={address,ending:'delivered',answer:{kind:'gate',answer:{outcome,reason:'opaque',criteria:{correct:{status:'pass',evidence:'bytes'}},
      findings:[],remainingWork:[]}},answerRef:f.ref,before:tree,after:tree,
      audit:f.ref,closure:'dead',usage:{state:'known',raw:[],input:1,costUsd:0.1},evidence:[],inputChars:10};
    await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',...address}}},{type:'attempt_settled',receipt}]);
  }
  const emitted=get(publish());expect(emitted.gates).toMatchObject([{stage:'gate',scope:'delivery',outcome}]);expect(emitted.usage).toMatchObject({state:'known',input:1,costUsd:0.1});
  expect(validStatus(emitted)).toBe(true);
});

it('reads a stored rejection whose failing criterion and blocking finding carry the retired brief quote',async()=>{
  const tree=await f.tree(), address={run:'Run',stage:'gate',attempt:'Attempt',invocation:1};
  const receipt:any={address,ending:'delivered',answer:{kind:'gate',answer:{outcome:'rejected_repairable',reason:'opaque',
    criteria:{correct:{status:'fail',evidence:'bytes',briefQuote:'Deliver reviewed work'}},
    findings:[{id:'unmet',class:'criterion_unmet',paths:[],reason:'bytes',criterionIds:['correct'],briefQuote:'Deliver reviewed work'}],remainingWork:[]}},
    answerRef:f.ref,before:tree,after:tree,audit:f.ref,closure:'dead',usage:{state:'known',raw:[],input:1},evidence:[],inputChars:10};
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',...address}}},{type:'attempt_settled',receipt}]);
  expect(get(publish()).gates).toMatchObject([{stage:'gate',outcome:'rejected_repairable'}]);
});

it.each(['claim-unreleased','closure-unconfirmed'] as const)('keeps the %s park reason while status lists every current obligation in recording order', async firstKind => {
  const secondKind = firstKind === 'claim-unreleased' ? 'closure-unconfirmed' : 'claim-unreleased';
  const first = {kind:firstKind,detail:'Parking obligation',members:[]};
  const second = {kind:secondKind,detail:'Later blocking obligation',members:[]};
  const accounting = {kind:'accounting-unsettled' as const,detail:'Dead activation bookkeeping',members:[]};
  await f.append(f.execution,[{type:'stage_settled',stage:'work',state:'running',evidence:[]},
    {type:'active_time_opened',interval:{id:'Open',owner:f.execution.owner,openedAt:at,spentMs:null}}]);
  await f.append(f.control,[{type:'obligation',open:true,obligation:first},
    {type:'obligation',open:true,obligation:second},{type:'obligation',open:true,obligation:accounting}]);
  const parkReason = firstKind === 'claim-unreleased' ? 'claim_unreleased' : 'closure_unconfirmed';
  expect(get(publish())).toMatchObject({status:'parked',stopReason:parkReason,
    attention:{reason:parkReason,obligations:[first,second,accounting]}});
  await f.append(f.control,[{type:'obligation',open:false,obligation:first}]);
  const laterReason = secondKind === 'claim-unreleased' ? 'claim_unreleased' : 'closure_unconfirmed';
  expect(get(publish())).toMatchObject({status:'parked',stopReason:parkReason,
    attention:{reason:laterReason,obligations:[second,accounting]}});
  await f.append(f.control,[{type:'obligation',open:true,obligation:first}]);
  expect(get(publish())).toMatchObject({status:'parked',stopReason:parkReason,
    attention:{reason:laterReason,obligations:[second,accounting,first]}});
  expect((await f.projection()).conclusion?.reason).toBe(parkReason);
});

it('decodes additive stage/plan metadata and historical files without it at the canonical boundary',()=>{
  const emitted=get(publish());
  expect(emitted.stages?.length).toBe(3);
  expect(validStatus({...emitted,stages:[{...emitted.stages![0],state:'unrecognized'}]})).toBe(false);
  expect(validStatus({...emitted,stages:[{...emitted.stages![0],state:'dormant'}]})).toBe(true);
  const segment={kind:'attempt' as const,attempt:'A',invocation:1,startedAt:null,endedAt:null};
  expect(validStatus({...emitted,stages:[{...emitted.stages![0],segments:[{...segment,ending:'invalid_answer'}]}]})).toBe(true);
  expect(validStatus({...emitted,stages:[{...emitted.stages![0],segments:[{...segment,ending:'unrecognized'}]}]})).toBe(false);
  expect(validStatus({...emitted,plan:{...emitted.plan,pending:{stages:[{id:'MissingDefinition'}]}}})).toBe(false);
  const {stages,plan,...legacy}=emitted;
  expect(validStatus(legacy)).toBe(true);
  const {title,checkpoints,activity,guidance,briefDigest,sourceProject,...historical}=legacy;
  expect(validStatus({...historical,version:2,host:{...historical.host,readiness:'applied'}})).toBe(false);
});

it('publishes definition-local segments, refused continuations, pause, guide/resume and verbatim summaries from projection only',async()=>{
  const tree=await f.tree();
  const receipt=(invocation:number,ending:string):any=>({address:{run:'Run',stage:'work',attempt:'OneAttempt',invocation},ending,
    answer:{kind:'work',answer:{status:'delivered',summary:'Exact stage summary <verbatim>',caveats:[],remainingWork:[],blocks:null}},
    answerRef:f.ref,before:tree,after:tree,audit:f.ref,closure:'dead',usage:{state:'known',raw:[],input:100,cached:80,output:7},evidence:[],inputChars:1});
  const one=receipt(1,'invalid_answer');
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',...one.address}}},
    {type:'attempt_settled',receipt:one},{type:'stage_settled',stage:'work',state:'pending',evidence:[]},
    {type:'lifecycle',conclusion:{status:'parked',reason:'attempt_failed',detail:'Engine message, untouched.'}}]);
  const parkedRaw=get(publish()),paused=currentStatus(parkedRaw),row=paused.stages!.find(s=>s.id==='work')!;
  expect(paused.currentStage).toBeNull();expect(paused.focus).toBe('work');
  expect(parkedRaw.stages![0].state).toBe('pending');
  expect(withCurrentBoot({...parkedRaw,host:{...parkedRaw.host,boot:'previous-boot'}},'current-boot').stages![0].state).toBe('parked');
  expect(row).toMatchObject({state:'parked',attempts:1,summary:'Exact stage summary <verbatim>',segments:[
    {kind:'attempt',attempt:'OneAttempt',invocation:1,ending:'invalid_answer',startedAt:expect.any(String),endedAt:expect.any(String)},
    {kind:'pause',startedAt:expect.any(String),endedAt:null}]});
  const base={run:'Run',unit:f.launch.unit,expectedCursor:(await f.projection()).cursor};
  await f.append(f.control,[{type:'control_intent',intent:{...base,id:'Guide',kind:'guide',intervention:{kind:'guide',address:null,content:f.ref}}},
    {type:'control_intent',intent:{...base,id:'Resume',kind:'resume'}}]);
  const two=receipt(2,'delivered');
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'continuation',address:{kind:'stage',...two.address}}},
    {type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.execution.owner,evidence:[],detail:'Live continuation'}}]);
  const continued=get(publish());
  expect(continued).toMatchObject({currentStage:'work',step:{label:'author · attempt 1 · continuation 2'}});
  expect(continued.stages!.find(s=>s.id==='work')).toMatchObject({state:'running',attempts:1});
  await f.append(f.execution,[{type:'attempt_settled',receipt:two},{type:'stage_settled',stage:'work',state:'settled',evidence:[]}]);
  const settled=get(publish());
  expect(settled.currentStage).toBeNull();
  expect(settled.stages!.find(s=>s.id==='work')!.segments!.map(part=>part.kind)).toEqual(['attempt','pause','attempt']);
  const emitted=get(publish());
  expect(emitted.stages!.find(s=>s.id==='work')).toMatchObject({revision:'Revision',state:'settled',attempts:1,lastEnding:'delivered',summary:'Exact stage summary <verbatim>'});
  expect(emitted.stages![0].segments).toHaveLength(3);
  expect(emitted.stages![0].segments![1]).toMatchObject({kind:'pause',endedAt:expect.any(String)});
  expect(emitted.usage).toMatchObject({input:200,cached:160,output:14});
  expect(emitted).toMatchObject({startedAt:expect.any(String),lastActivityAt:expect.any(String)});
  expect((await f.projection()).timeline?.stages).toHaveLength(3);
  const {parseRunStatusFile}=await import('../dist-rewrite/contract/runtime.js');
  const {valid}=await import('../dist-rewrite/flowcrew-session.mjs');
  const {startedAt,lastActivityAt,endedAt,stages,...legacy}=emitted;
  for(const value of [emitted,{...legacy,stages:stages?.map(({segments,summary,commandProgress,...stage})=>stage)}]) {
    expect(parseRunStatusFile(value).ok).toBe(true);expect(valid(currentStatus(value))).toBe(true);
  }
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',
    run:'Run',stage:'work',attempt:'SecondAttempt',invocation:1}}}]);
  const replacement=get(publish());
  expect(replacement.step.label).toBe('author · attempt 2');
  expect(replacement.stages!.find(s=>s.id==='work')!.attempts).toBe(2);
});

it('publishes old projection outcomes and measured pauses without replay or fabricated try times',async()=>{
  const tree=await f.tree(),address={run:'Run',stage:'work',attempt:'One',invocation:1};
  const interval={id:'First',owner:f.execution.owner,openedAt:'2026-11-18T10:00:00Z',spentMs:null};
  await f.append(f.execution,[{type:'active_time_opened',interval},
    {type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',...address}}},
    {type:'attempt_settled',receipt:{address,ending:'invalid_answer',
      before:tree,after:tree,audit:f.ref,closure:'dead',usage:{state:'unknown',raw:[]},evidence:[],inputChars:0}},
    {type:'active_time_closed',interval:'First',spentMs:60_000},
    {type:'active_time_opened',interval:{...interval,id:'Second',openedAt:'2026-11-18T10:18:00Z'}},
    {type:'lifecycle',conclusion:{status:'parked',reason:'attempt_failed',detail:'Recorded refusal'}}]);
  // Reproduce the persisted pre-D1 format, leaving every existing projection fact untouched.
  get(withState(f.database,true,db=>{
    db.prepare("UPDATE runs SET current=json_remove(current,'$.timeline') WHERE root=?").run(f.journal.root);
    return {ok:true,value:true};
  }));
  const queries:string[]=[],prepare=DatabaseSync.prototype.prepare;
  const spy=vi.spyOn(DatabaseSync.prototype,'prepare').mockImplementation(function(sql:string){queries.push(sql);return prepare.call(this,sql);});
  let snapshot:ReturnType<typeof publish>;
  try {snapshot=publish();} finally {spy.mockRestore();}
  expect(queries.filter(q=>/\bevents\b/i.test(q))).toEqual([]);
  const emitted=get(snapshot!);
  expect(emitted.stages!.find(s=>s.id==='work')).toMatchObject({attempts:1,lastEnding:'invalid_answer',segments:[
    {kind:'attempt',attempt:'One',invocation:1,ending:'invalid_answer',startedAt:null,endedAt:null},
    {kind:'pause',startedAt:'2026-11-18T10:01:00.000Z',endedAt:'2026-11-18T10:18:00Z'}]});
  expect(emitted.startedAt).toBeUndefined();expect(validStatus(emitted)).toBe(true);
  // A normal append begins retaining new times; it must not erase older projected outcomes or gaps.
  await f.append(f.control,[{type:'run_observed',observation:{unit:f.launch.unit,state:'inactive',owner:null,evidence:[],detail:'Recorded observation'}}]);
  expect((await f.projection()).timeline).toBeDefined();
  expect(get(publish()).stages!.find(s=>s.id==='work')!.segments).toEqual(emitted.stages!.find(s=>s.id==='work')!.segments);
});

it('publishes a running gate command ledger from its addressed reservations and receipts',async()=>{
  await f.close();
  f=await stateFixture({commands:['Pass','Now','Later'].map(id=>({id,argv:['inert'],env:{},inputs:[],required:true}))});
  await f.admit();
  const address={kind:'stage' as const,run:'Run',stage:'gate',attempt:'GateAttempt',invocation:1};
  const pass={tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:'c'.repeat(64)};
  const now={...pass,context:'d'.repeat(64)};
  const invocation={charge:'command' as const,address};
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address}},
    {type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.execution.owner,evidence:[],detail:'Live fixture controller'}},
    {type:'invocation_reserved',invocation},{type:'command_reserved',reservation:{key:pass,identity:'Pass',invocation,state:'reserved'}},
    {type:'command',receipt:{key:pass,command:'Pass',execution:{state:'complete',exit:0},stdout:f.ref,stderr:f.ref,
      before:pass.tree,after:pass.tree,observed:{before:[],after:[]},delta:f.ref,spent:{durationMs:1}}},
    {type:'invocation_reserved',invocation},{type:'command_reserved',reservation:{key:now,identity:'Now',invocation,state:'reserved'}}]);
  expect(get(publish()).stages!.find(stage=>stage.id==='gate')).toMatchObject({state:'running',attempts:1,commandProgress:[
    {command:'Pass',state:'passed'},{command:'Now',state:'running'},{command:'Later',state:'not_started'}]});
});

it('shows the running gate command and the gate\'s own command progress while the gate has no invocation of its own yet',async()=>{
  await f.close();
  f=await stateFixture({commands:['Pass','Now','Later'].map(id=>({id,argv:['inert'],env:{},inputs:[],required:true}))});
  await f.admit();
  const authored={kind:'stage' as const,run:'Run',stage:'work',attempt:'WorkAttempt',invocation:1};
  const address={kind:'stage' as const,run:'Run',stage:'gate',attempt:'GateAttempt',invocation:1};
  const pass={tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:'c'.repeat(64)};
  const now={...pass,context:'d'.repeat(64)};
  const invocation={charge:'command' as const,address};
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:authored}},
    {type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.execution.owner,evidence:[],detail:'Live fixture controller'}},
    {type:'stage_settled',stage:'gate',state:'running',evidence:[]},
    {type:'invocation_reserved',invocation},{type:'command_reserved',reservation:{key:pass,identity:'Pass',invocation,state:'reserved'}},
    {type:'command',receipt:{key:pass,command:'Pass',execution:{state:'complete',exit:0},stdout:f.ref,stderr:f.ref,
      before:pass.tree,after:pass.tree,delta:f.ref,spent:{durationMs:1}}},
    {type:'invocation_reserved',invocation},{type:'command_reserved',reservation:{key:now,identity:'Now',invocation,state:'reserved'}}]);
  const published=get(publish());
  expect(published.step.label).toBe('Command Now');
  expect(published.stages!.find(stage=>stage.id==='gate')!.commandProgress).toEqual([
    {command:'Pass',state:'passed'},{command:'Now',state:'running'},{command:'Later',state:'not_started'}]);
});

it('publishes how each failed required command stands against the base tree',async()=>{
  await f.close();
  f=await stateFixture({commands:['Old','New','Quiet','Failed'].map(id=>({id,argv:['inert'],env:{},inputs:[],required:true}))});
  await f.admit();
  const address={kind:'stage' as const,run:'Run',stage:'gate',attempt:'GateAttempt',invocation:1};
  const invocation={charge:'command' as const,address};
  const key=(context:string)=>({tree:'a'.repeat(64),declaration:'b'.repeat(64),inputHashes:[],context:context.repeat(64)});
  const receipt=(command:string,context:string,exit:number,base?:number|{kind:string;detail:string})=>({key:key(context),command,execution:{state:'complete' as const,exit},
    stdout:f.ref,stderr:f.ref,before:'a'.repeat(64),after:'a'.repeat(64),delta:f.ref,spent:{durationMs:1},
    ...(base===undefined?{}:{base:typeof base==='number'?{tree:'0'.repeat(64),ok:true as const,execution:{state:'complete' as const,exit:base},stdout:f.ref,stderr:f.ref,spent:{durationMs:1}}
      :{tree:'0'.repeat(64),ok:false as const,...base}})});
  const records=[receipt('Old','c',3,3),receipt('New','d',3,0),receipt('Quiet','e',3),receipt('Failed','f',3,{kind:'not_placed',detail:'unavailable: copy refused'})];
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address}},
    {type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.execution.owner,evidence:[],detail:'Live fixture controller'}},
    ...records.flatMap(item=>[{type:'invocation_reserved' as const,invocation},
      {type:'command_reserved' as const,reservation:{key:item.key,identity:item.command,invocation,state:'reserved' as const}},
      {type:'command' as const,receipt:(({base,...receipt})=>receipt)(item)}])]);
  get(withState(f.database,true,db=>{
    for (const row of db.prepare("SELECT kind,key,value FROM current_rows WHERE root=? AND kind IN ('command','reservation')").all(f.journal.root)) {
      const value=JSON.parse(String(row.value)), receipt=row.kind==='command'?value:value.receipt;
      receipt.base=records.find(item=>item.command===receipt.command)?.base;
      db.prepare('UPDATE current_rows SET value=? WHERE root=? AND kind=? AND key=?').run(JSON.stringify(value),f.journal.root,row.kind,row.key);
    }
    return {ok:true,value:true};
  }));
  const published=get(publish());
  expect(validStatus(published)).toBe(true);
  expect(published.stages!.find(stage=>stage.id==='gate')!.commandProgress).toEqual([
    {command:'Old',state:'failed',basis:'pre-existing'},{command:'New',state:'failed',basis:'introduced'},{command:'Quiet',state:'failed'},{command:'Failed',state:'failed',basis:'introduced'}]);
});

it.each([
  [{title:'Declared run',body:'# Heading\n'},'Declared run'],
  [{body:'Intro prose.\n## A subsection\n# First heading\n# Second heading\n'},'First heading'],
  [{body:'A prose name is not a title.\n## Subheading'},undefined],
] as const)('publishes the brief title from its declared source (%j)',async(patch,title)=>{
  await f.close();f=await stateFixture(patch);await f.admit();
  const snapshot=get(publish());
  if(title===undefined)expect(snapshot).not.toHaveProperty('title');
  else expect(snapshot.title).toBe(title);
});

it('publishes safe checkpoint records and their save time independently of publication or later activity',async()=>{
  const {captureCheckpoint,settleFrozenInputs}=await import('../dist-rewrite/records/content.js');
  const checkpoint=get(await captureCheckpoint(f.scope,{run:'Run',stage:'work',attempt:'Checkpoint',invocation:1},null,'safe',[],get(await settleFrozenInputs(f.scope)).inputs));
  const empty=get(publish()).checkpoints;
  expect(empty).toEqual({count:0,latestAt:null});
  await f.append(f.execution,[{type:'checkpoint',checkpoint}]);
  const savedAt=(await f.projection()).timeline!.lastActivityAt;
  await f.append(f.control,[{type:'run_observed',observation:{unit:f.launch.unit,state:'inactive',owner:null,evidence:[],detail:'Later observation'}}]);
  expect(get(publish('2031-01-01T00:00:00.000Z')).checkpoints).toEqual({count:1,latestAt:savedAt});
  const quarantined=get(await captureCheckpoint(f.scope,{run:'Run',stage:'work',attempt:'Checkpoint',invocation:2},checkpoint.id,'quarantined',[],get(await settleFrozenInputs(f.scope)).inputs));
  await f.append(f.execution,[{type:'checkpoint',checkpoint:quarantined}]);
  expect(get(publish()).checkpoints).toEqual({count:1,latestAt:savedAt});
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(f.location.database);
  try { db.prepare("UPDATE runs SET current=json_remove(current,'$.timeline.checkpoints') WHERE root=?").run(f.journal.root); }
  finally { db.close(); }
  expect(get(publish()).checkpoints).toBeUndefined();
});

it('an old journal command_activity record still appears in status', async()=>{
  const command={id:'Legacy',argv:['legacy'],env:{},inputs:[],required:false};
  const f=await stateFixture({commands:[command]});
  try {
    await f.admit();
    const key={tree:'a'.repeat(64),declaration:'b'.repeat(64),context:'c'.repeat(64),inputHashes:[]};
    const reservation=get(await reserveCommand(f.execution,(await f.projection()).cursor,command.id,key,
      {charge:'command',address:{kind:'stage',run:'Run',stage:'work',attempt:'Legacy',invocation:1}}));
    const owner={...f.owner,streams:{stdout:join(f.root,'legacy.out'),stderr:join(f.root,'legacy.err')}};
    await f.append(f.execution,[{type:'ownership',owner,state:'live'},
      {type:'command_activity',owner,key,state:'quiet',notice:'no observed progress for 10 min'}]);
    const old=new DatabaseSync(f.database);old.exec('DROP TABLE advisory_activity');old.close();
    const hasActivityTable=()=>{const db=new DatabaseSync(f.database);try {
      return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='advisory_activity'").get();
    } finally {db.close();}};
    const status=get(view(f,new Date().toISOString(),0));
    expect(status.commandActivity).toEqual([{command:'Legacy',stage:'work',state:'quiet',notice:{
      cursor:(await f.projection()).cursor,message:'no observed progress for 10 min'}}]);
    expect(activityNotices(status)).toEqual(status.commandActivity);
    expect(get(readAdvisoryActivity(f.journal))).toEqual([]);
    expect(hasActivityTable()).toBe(false);
    const cursor=(await f.projection()).cursor;
    activityRecorder(f.journal)({invocation:reservation.invocation,source:'command',command:'Legacy',stage:'work',state:'current',
      lastEventAt:null,lastTool:'legacy',summary:'command Legacy',toolRunning:true,observation:'observing'});
    expect(hasActivityTable()).toBe(true);
    expect(get(readAdvisoryActivity(f.journal))).toHaveLength(1);
    expect((await f.projection()).cursor).toBe(cursor);
    expect(get(await readEvents(f.journal,0)).at(-1)?.payload.type).toBe('command_activity');
  } finally {await f.close();}
});

it('changes statusSince only at the committed transition and exposes current step start/elapsed without a timeout',async()=>{
  await f.append(f.control,[{type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.execution.owner,evidence:[],detail:'Native live controller'}}]);
  await f.append(f.execution,[{type:'stage_settled',stage:'work',state:'running',evidence:[]}]);
  const running=get(publish(new Date(Date.now()+1000).toISOString()));
  expect(running).toMatchObject({status:'running',journalStatus:'running',statusSince:7,currentStage:'work'});expect(running.step.startedAt).not.toBeNull();
  expect(typeof running.step.elapsedMs).toBe('number');
  expect(running.stages?.find(stage=>stage.id==='work')).toMatchObject({state:'running',attempts:0,startedAt:running.step.startedAt,settledAt:null});
  await f.append(f.execution,[{type:'stage_settled',stage:'work',state:'running',evidence:[]}]);
  expect(get(publish()).statusSince).toBe(7);
  await f.append(f.execution,[{type:'lifecycle',conclusion:{status:'parked',reason:'attempt_failed',detail:'quota'}}]);
  expect(get(publish())).toMatchObject({status:'parked',statusSince:9,attention:{reason:'attempt_failed',detail:'quota'}});
});
});
