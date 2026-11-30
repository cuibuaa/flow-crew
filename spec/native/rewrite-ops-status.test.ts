import { readStatusFile } from '../fixtures/rewrite-status.js';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {Worker} from 'node:worker_threads';
import {join} from 'node:path';
import {stateFixture,get,type StateFixture} from '../fixtures/rewrite-state.js';
import {publishRunStatus,refreshRunStatus} from '../../dist-rewrite/ops/status.js';
import {withState,readEvents} from '../../dist-rewrite/records/state.js';
import {main} from '../../dist-rewrite/ops/main.js';
import * as host from '../../dist-rewrite/host/process.js';
import {validStatus} from '../../rewrite-src/contract/status.mjs';
import {currentStatus,withCurrentBoot} from '../../dist-rewrite/contract/status.mjs';
let f:StateFixture;
const at = '2030-01-01T00:00:00.000Z';
const publish = (time=at, elapsed:number|null=0) => publishRunStatus(f.location,time,elapsed);
beforeEach(async () => {f=await stateFixture();await f.admit();});
afterEach(async () => {vi.restoreAllMocks();vi.resetAllMocks();await f.close();});
it('cancel leaves ended fixed-graph retention unmeasured',async()=>{
  await f.append(f.execution,[{type:'lifecycle',conclusion:{status:'failed',reason:'attempt_failed',detail:'Ended without retention measurement'}}]);
  expect((await f.projection()).timeline?.endedAt).toBeDefined();
  fs.writeFileSync(join(f.project,'retained'),'retained work');
  const {root,location}=f,{storeRoot,database,run}=location,home=join(root,'state');
  const pending=get(await refreshRunStatus(location,at));
  expect(pending.heldSpacePending).toBe(true);expect(pending.heldBytes).toBeUndefined();
  await f.releaseClaims();
  let stdout='',stderr='';
  const exit=await main(['cancel',run],{cwd:root,storeRoot,home,runtimeRoot:root,environment:{PATH:process.env.PATH!},
    stdin:new Uint8Array(),abort:new AbortController().signal,stdout:async b=>{stdout+=Buffer.from(b);},stderr:async b=>{stderr+=Buffer.from(b);}});
  expect(exit,stderr+stdout).toBe(0);
  const published=get(readStatusFile(location));expect(published.heldSpacePending).toBe(true);expect(published.heldBytes).toBeUndefined();
  expect(published.retainedPaths).toMatchObject({run:join(storeRoot,'runs',run),work:join(storeRoot,'work',run)});
  const stored=new DatabaseSync(database);
  try {const value=JSON.parse(String(stored.prepare('SELECT current FROM runs').get()!.current));
    expect(value.heldSpace).toMatchObject({ending:pending.statusSince});
    expect(value.heldSpace.bytes).toBeUndefined();}
  finally {stored.close();}
});



it('DI17 a simulated boot change says interrupted by restart and supplies the exact resume command without changing domain facts', async () => {
  const f = await stateFixture();
  try {
    await f.admit();
    const owner = f.execution.owner;
    await f.append(f.control, [{ type: 'run_observed', observation: { unit: f.launch.unit, state: 'active', owner,
      evidence: [], detail: 'Recorded prior supervisor boot' } }]);
    const before = await f.projection();
    const interrupted = get(await refreshRunStatus(f.location, new Date().toISOString(), 'current-boot'));
    expect(interrupted.status).toBe('interrupted');expect(interrupted.journalStatus).toBe(before.status);
    expect(interrupted.attention?.detail).toContain('interrupted by restart');
    expect(interrupted.interruption).toEqual({ detail: 'interrupted by restart', resume: 'flowcrew resume Run' });
    expect((await f.projection()).cursor).toBe(before.cursor);
    expect(get(await refreshRunStatus(f.location, new Date().toISOString(), owner.boot)).interruption).toBeUndefined();
  } finally { await f.close(); }
});




it('observes the published activation after publication instead of persisting an earlier native observation',async()=>{
  await f.append(f.execution,[{type:'stage_settled',stage:'work',state:'running',evidence:[]},
    {type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.execution.owner,evidence:[],detail:'First activation'}}]);
  const first=get(publish());
  await f.append(f.control,[{type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner:f.control.owner,evidence:[],detail:'New activation'}}]);
  const next=get(publish());
  expect(first.host.activation?.owner).toEqual(f.execution.owner);
  expect(next.host.activation).toMatchObject({owner:f.control.owner,state:'active',checkedAt:null});
  const {observeStatus}=await import('../../dist-rewrite/host/process.js');
  const live=await observeStatus(next,f.control.owner.boot);
  expect(live).toMatchObject({status:'running',journalStatus:'running',currentStage:'work',focus:'work'});
  expect(live.stages?.find(stage=>stage.id==='work')?.state).toBe('running');
  expect(get(readStatusFile(f.location))).toEqual(next);
});




it.each(['active','inactive','unknown','failed'] as const)('keeps correction focus with %s controller/lifecycle facts',async mode=>{
  const tree=await f.tree(),address={run:'Run',stage:'work',attempt:'Correction',invocation:1};
  await f.append(f.execution,[{type:'invocation_reserved',invocation:{charge:'work',address:{kind:'stage',...address}}},
    {type:'attempt_settled',receipt:{address,ending:'invalid_answer',before:tree,after:tree,audit:f.ref,
      closure:'dead',usage:{state:'unknown',raw:[]},evidence:[],inputChars:0}},
    {type:'stage_settled',stage:'work',state:'pending',evidence:[]}]);
  if(mode==='failed') await f.append(f.execution,[{type:'lifecycle',conclusion:{status:'failed',reason:'attempt_failed',detail:'Retained correction'}}]);
  else await f.append(f.control,[{type:'run_observed',observation:{unit:f.launch.unit,state:mode,
    owner:mode==='active'?f.execution.owner:null,evidence:[],detail:'Controller fixture'}}]);
  const raw=get(publish()),snapshot=currentStatus(raw);
  expect(snapshot).toMatchObject({status:mode==='active'?'running':mode==='inactive'?'interrupted':mode,
    currentStage:null,focus:'work',step:{label:null}});
  expect(snapshot.stages!.find(stage=>stage.id==='work')).toMatchObject({state:'needs-correction',attempts:1});
  expect(validStatus(raw)).toBe(true);
  expect(get(readStatusFile(f.location))).toEqual(raw);
});








it('a dead controller is read as interrupted for both run and stage without a current marker',async()=>{
  const owner={...f.execution.owner,pid:2147483647,group:2147483647};
  await f.append(f.execution,[{type:'stage_settled',stage:'work',state:'running',evidence:[]},
    {type:'run_observed',observation:{unit:f.launch.unit,state:'active',owner,evidence:[],detail:'Dead controller fixture'}}]);
  get(publish()); // The producer publishes; observation below is read-only.
  const {refreshRunStatus}=await import('../../dist-rewrite/ops/status.js');
  const snapshot=get(await refreshRunStatus(f.location,new Date().toISOString(),owner.boot));
  expect(snapshot).toMatchObject({status:'interrupted',currentStage:null,step:{label:null,startedAt:null}});
  expect(snapshot.stages!.find(s=>s.id==='work')!.state).toBe('interrupted');
  expect(snapshot.stages!.some(s=>s.state==='running')).toBe(false);
  expect(get(readStatusFile(f.location))).toMatchObject({status:'running',currentStage:'work',focus:'work',stages:[expect.objectContaining({id:'work',state:'running'}),expect.anything(),expect.anything()]});
});



// The gate's commands run before its own invocation exists, so the previous stage's attempt is the last model invocation, and all
// commands of one attempt share one invocation address: status names the open reservation, and the gate's own attempt.










it('two concurrent status readers share WAL snapshots while a writer commits', async () => {
  const writer = new DatabaseSync(f.location.database);
  const before = get(await refreshRunStatus(f.location, at));
  const workers: Worker[] = [], barriers: Int32Array[] = [];
  try {
    writer.exec('BEGIN IMMEDIATE');
    const reads = [0, 1].map(() => {
      const barrier = new Int32Array(new SharedArrayBuffer(4)); barriers.push(barrier);
      const worker = new Worker(`
        const {parentPort, workerData} = require('node:worker_threads');
        const {DatabaseSync} = require('node:sqlite');
        const execute = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function(sql) {
          execute.call(this, sql);
          if (sql === 'BEGIN') {
            this.prepare('SELECT current FROM runs').all();
            parentPort.postMessage({reading:true});
            Atomics.wait(new Int32Array(workerData.barrier), 0, 0);
          }
        };
        import(workerData.module).then(async ({refreshRunStatus}) => {
          parentPort.postMessage({result:await refreshRunStatus(workerData.location, workerData.at)});
        }).catch(error => {throw error;});
      `, { eval: true, workerData: { barrier: barrier.buffer, location: f.location, at,
        module: new URL('../../dist-rewrite/ops/status.js', import.meta.url).href } });
      workers.push(worker);
      let ready = false;
      const reading = new Promise<void>((resolve, reject) => {
        worker.on('message', message => {
          if (message.reading) { ready = true; resolve(); }
          else if (!ready) {
            try { expect(ready, 'status must read while the writer holds BEGIN IMMEDIATE: ' + JSON.stringify(message)).toBe(true); }
            catch (error) { reject(error); }
          }
        });
        worker.on('error', reject);
        worker.on('exit', () => { if (!ready) reject(Error('reader exited before its snapshot')); });
      });
      const result = new Promise<Awaited<ReturnType<typeof refreshRunStatus>>>((resolve, reject) => {
        worker.on('message', message => { if (message.result) resolve(message.result); });
        worker.on('error', reject);
      });
      return { reading, result };
    });
    // Both read transactions overlap each other and the reserved writer, with no elapsed-time heuristic.
    await Promise.all(reads.map(read => read.reading));
    writer.prepare("UPDATE runs SET current=json_set(current,'$.heldSpace',json(?)) WHERE root=?")
      .run(JSON.stringify({ending:1,bytes:4321}),f.journal.root);
    writer.exec('COMMIT'); // WAL writers can commit while both snapshots are still held.
    for (const barrier of barriers) { Atomics.store(barrier, 0, 1); Atomics.notify(barrier, 0); }
    for (const read of reads) expect(get(await read.result).heldBytes).toBe(before.heldBytes);
    expect(get(await refreshRunStatus(f.location, at)).heldBytes).toBe(4321);
  } finally {
    for (const barrier of barriers) { Atomics.store(barrier, 0, 1); Atomics.notify(barrier, 0); }
    if (writer.isTransaction) writer.exec('ROLLBACK');
    writer.close();
    await Promise.all(workers.map(worker => worker.terminate()));
  }
});

it.each(['natural','cancel'] as const)('%s ending remains unmeasured without scheduling an operation',async mode=>{
  const operations=vi.spyOn(host,'runOperation');
  if(mode==='natural')await f.append(f.execution,[{type:'lifecycle',conclusion:{status:'failed',reason:'attempt_failed',detail:'ended'}}]);
  else await f.append(f.control,[{type:'control_intent',intent:{id:'Cancel',kind:'cancel',run:'Run',unit:f.launch.unit,expectedCursor:(await f.projection()).cursor}}]);
  const before=get(await readEvents(f.journal,0));
  const readWalk=vi.spyOn(fs,'readdirSync').mockImplementation(()=>{throw Error('Status walked retained directories');});syncBuiltinESMExports();
  try {
    const saved=get(publish());
    expect(saved).toMatchObject({status:mode==='natural'?'failed':'cancelled',heldSpacePending:true,
      retainedPaths:{run:f.journal.root,project:f.project,pin:join(f.location.storeRoot,'runtime'),work:join(f.location.storeRoot,'work','Run')}});
    expect(saved.heldBytes).toBeUndefined();
    await fs.promises.unlink(join(f.journal.root,'status.json'));
    const refreshed=get(await refreshRunStatus(f.location,at));
    expect(refreshed).toMatchObject({heldSpacePending:true,retainedPaths:saved.retainedPaths});
    expect(refreshed.heldBytes).toBeUndefined();
    expect(get(publish())).toMatchObject({heldSpacePending:true,retainedPaths:saved.retainedPaths});
    expect(operations).not.toHaveBeenCalled();
    expect(get(await readEvents(f.journal,0))).toEqual(before);
  } finally {readWalk.mockRestore();syncBuiltinESMExports();}
});
