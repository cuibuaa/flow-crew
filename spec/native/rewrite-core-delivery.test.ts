import { initializeEvidence } from '../../dist-rewrite/records/evidence.js';
import { answerReceipt, f, resetFixture, stage } from './fixtures/rewrite-core.js';

import { access,mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { runWorkflow } from '../../dist-rewrite/core/loop.js';

import * as host from '../../dist-rewrite/host/process.js';
import { land } from '../../dist-rewrite/ops/land.js';

import { appendEvents, claim, openJournal, openWriter, readEvents, release } from '../../dist-rewrite/records/state.js';
import { runServices } from '../fixtures/rewrite-run-services.js';
import { get } from '../fixtures/rewrite-state.js';
import { workflowFixture } from '../fixtures/rewrite-workflow.js';

it('publishes the last verified tree when the gate accepts after the run limit', async () => {
  await resetFixture({runDurationMs:100, roundDurationMs:200});
  const {ports, seen} = workflowFixture(f), attempt = ports.attempt;
  let clock = 0;
  ports.now = () => ({at:new Date().toISOString(),monotonicMs:clock});
  ports.attempt = async request => {
    const result = get(await attempt(request));
    if (request.stage.purpose === 'gate') clock = 100;
    return {ok:true,value:result};
  };
  const outcome = get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}));
  expect(outcome).toMatchObject({status:'cancelled',reason:'run_limit',detail:expect.stringContaining('accepted round 1')});
  expect(seen.map(request=>request.stage.purpose)).toEqual(['work','gate']);
  expect((await f.projection()).accepted?.round).toBe(1);
});

/** The run limit is decided on the injected clock (`ports.now`), so no step here races a wall-clock deadline: the clock moves only when an attempt moves it. */
it('measures and reviews the tree an author left at the run limit, rejects it, and delivers the last accepted tree', async () => {
  const command = {id:'Measure',argv:['fixture'],env:{},inputs:[],required:true};
  await resetFixture({runDurationMs:1_000_000, commands:[command], results:[{id:'again',text:'Improve further.',continue:true}],
    outputs:[{path:'delivery',kind:'file',existing:'replace'}]});
  const {ports, seen} = workflowFixture(f), attempt = ports.attempt, measure = ports.command;
  let clock = 0, round = 0, incumbent: string | undefined;
  ports.now = () => ({at:new Date().toISOString(),monotonicMs:clock});
  ports.attempt = async request => {
    const receipt = get(await attempt(request));
    if (request.stage.purpose === 'work') {
      round++;
      await writeFile(join(f.project,'delivery'), round === 1 ? 'incumbent' : 'stopped');
      const after = await f.tree();
      if (round === 1) { incumbent = after; return {ok:true,value:{...receipt,after}}; }
      clock = 1_000_000; // the run limit is reached while this author works; its tree is left as it stands
      return {ok:true,value:{...receipt,after,ending:'time_box',answer:undefined,answerRef:undefined}};
    }
    const answer = round === 1 ? {outcome:'accepted' as const,reason:'Accepted.',criteria:{correct:{status:'pass' as const,evidence:'Measured.'}},
      findings:[],remainingWork:[],result:'again'}
      : {outcome:'rejected_repairable' as const,reason:'The stopped tree retains partial work.',
        criteria:{correct:{status:'fail' as const,evidence:'Partial.'}},remainingWork:['Finish.'],
        findings:[{id:'partial',paths:['delivery'],reason:'Finish.',criterionIds:['correct'],class:'criterion_unmet' as const}]};
    return {ok:true,value:await answerReceipt(receipt,{kind:'gate',answer})};
  };
  const measured: string[] = [];
  ports.command = async request => { measured.push(await readFile(join(f.project,'delivery'),'utf8')); return measure(request); };
  const outcome = get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}));
  expect(outcome).toMatchObject({status:'cancelled',reason:'run_limit',detail:expect.stringContaining('accepted round 1')});
  expect(seen.map(request=>request.stage.purpose)).toEqual(['work','gate','work','gate']);
  expect(measured).toEqual(['incumbent','stopped']);
  const p = await f.projection();
  expect(p.attempts.map(item=>item.ending)).toEqual(['delivered','delivered','time_box','delivered']);
  expect(p.commands).toHaveLength(2);
  // What is delivered is the round 1 checkpoint, not the stopped tree the later gate rejected.
  expect(p.accepted?.round).toBe(1);
  expect(p.checkpoints.find(item => item.id === p.accepted?.checkpoint)?.tree).toBe(incumbent);
  expect(p.commands.at(-1)?.key.tree).not.toBe(incumbent);
  // The engine only decides; the project is restored to the accepted checkpoint and delivered by the reconcile and land layer.
  await f.releaseClaims();
  vi.mocked(host.observeRun).mockResolvedValue({ ok: true, value: { unit: f.launch.unit, state: 'inactive', owner: null,
    evidence: [], detail: 'Model-free manager edge' } });
  const landed = get(await land(f.location, runServices(f).process, f.unitContext));
  expect(landed.state).toBe('reclaimed');
  const after = await f.projection();
  expect(after.delivery?.delivery).toBe(landed.delivery);
  expect(after.materialized?.checkpoint).toBe(after.accepted?.checkpoint);
  // The delivery directory holds the exact accepted bytes of the declared output, not the stopped tree.
  expect(await readFile(join(landed.delivery!,'project','delivery'),'utf8')).toBe('incumbent');
  const patch = await readFile(join(landed.delivery!,'changes.patch'),'utf8');
  expect(patch).toContain('+incumbent');
  expect(patch).not.toContain('stopped');
});

it('does not start a round once the run limit has passed', async () => {
  await resetFixture({runDurationMs:1_000_000, results:[{id:'again',text:'Improve further.',continue:true}]});
  const {ports, seen} = workflowFixture(f), attempt = ports.attempt;
  let clock = 0;
  ports.now = () => ({at:new Date().toISOString(),monotonicMs:clock});
  ports.attempt = async request => {
    const receipt = get(await attempt(request));
    if (request.stage.purpose === 'work') return {ok:true,value:receipt};
    clock = 1_000_000;
    return {ok:true,value:await answerReceipt(receipt,{kind:'gate',answer:{outcome:'accepted',reason:'Accepted.',
      criteria:{correct:{status:'pass',evidence:'Measured.'}},findings:[],remainingWork:[],result:'again'}})};
  };
  expect(get(await runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal})))
    .toMatchObject({status:'cancelled',reason:'run_limit'});
  expect(seen.map(request=>request.stage.purpose)).toEqual(['work','gate']);
});

/** The batch dispatch has one rule for every group size (rewrite-src/core/loop.ts). Each member observes its own opening and calls its port.
 * After all members settle: every returned reply is settled in dispatch order, then the first rejected member in dispatch order is
 * rethrown unchanged with no end-of-activity observation; otherwise a pending timer observation error is thrown; otherwise one
 * end-of-activity observation covers all members. A throwing port is reported by its own message: the activation boundary owns the diagnostic. */
const fault = (name: string) => new Error(`Synthetic ${name}: 中文 / exact\nsecond line`);

/** A batch of `branches` authors on the work stage, with hooks into the observation port and the attempt port. */
function dispatch() {
  const {ports} = workflowFixture(f), native = ports.attempt, publish = ports.publishStatus;
  const events: string[] = [], ended: string[] = [], opened: number[] = [];
  let calls = 0, onOpen: (branch: number) => void = () => undefined, onObserve: (state: string) => void = () => undefined;
  ports.publishStatus = async (...args) => { events.push('publish'); return publish(...args); };
  ports.recordActivity = activity => {
    const branch = activity.invocation.branch?.number ?? 1;
    onObserve(activity.state);
    if (activity.state === 'ended') { events.push('ended'); ended.push(`${activity.stage}:${branch}`); }
    else if (activity.stage === 'work' && !opened.includes(branch)) { opened.push(branch); onOpen(branch); }
  };
  return {ports, events, ended, native, calls: () => calls,
    /** `member` replaces the work-stage port of the member with that dispatch index (0-based). */
    member: (member: (request: Parameters<typeof native>[0], index: number) => ReturnType<typeof native>) => {
      ports.attempt = async request => {
        if (request.stage.purpose !== 'work') return native(request);
        const reply = await member(request, calls++);
        events.push('return');
        return reply;
      };
    },
    opening: (hook: (branch: number) => void) => { onOpen = hook; },
    observing: (hook: (state: string) => void) => { onObserve = hook; },
    run: () => runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}) };
}

/** Takes over the engine's 5 s observation cadence: `fire` runs one tick now and returns when its outcome is pending. */
function manualTimer() {
  const real = globalThis.setInterval;
  let tick: (() => void) | undefined;
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 5000) return (real as (...args: unknown[]) => ReturnType<typeof setInterval>)(handler, ms, ...rest);
    tick = handler;
    return real(() => undefined, 2 ** 30);
  }) as typeof setInterval);
  return {restore: () => spy.mockRestore(), fire: async () => { tick!(); await new Promise(resolve => setTimeout(resolve, 20)); }};
}

it.each([1,2])('records the end of activity once for all %i members, after every member returned and their replies are settled', async branches => {
  await resetFixture({branches});
  const d = dispatch();
  d.member(async (request, index) => { if (index === branches - 1 && branches > 1) await new Promise(resolve => setTimeout(resolve, 60)); return d.native(request); });
  get(await d.run());
  const first = d.events.indexOf('ended'), before = d.events.slice(0, first);
  expect(before.filter(event => event === 'return')).toHaveLength(branches);
  expect(before.slice(before.lastIndexOf('return') + 1)).toContain('publish');
  expect(d.events.slice(first, first + branches)).toEqual(Array(branches).fill('ended'));
  expect(d.ended.slice(0, branches).sort()).toEqual(Array.from({length:branches}, (_, index) => `work:${index + 1}`));
});

it.each([1,2])('settles the reply of every one of %i members before an end-of-activity observation fault surfaces', async branches => {
  await resetFixture({branches});
  const d = dispatch(), error = fault('end observer fault');
  d.observing(state => { if (state === 'ended') throw error; });
  expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message});
  expect((await f.projection()).attempts).toHaveLength(branches);
});

it.each([[1,0],[2,0],[2,1]])('with %i members and the port of member %i throwing, the siblings that returned are settled and the error is reported unchanged without an end observation', async (branches, thrower) => {
  await resetFixture({branches});
  const d = dispatch(), error = fault('port fault');
  d.member(async (request, index) => { if (index === thrower) throw error; return d.native(request); });
  d.observing(state => { if (state === 'ended') throw fault('end observer fault'); });
  expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message});
  expect(d.calls()).toBe(branches);
  expect(d.ended).toEqual([]);
  expect((await f.projection()).attempts).toHaveLength(branches - 1);
});

it.each([1,2])('with %i members, an opening observation fault of the last member is reported unchanged without an end observation', async branches => {
  await resetFixture({branches});
  const d = dispatch(), error = fault('opening observer fault');
  d.opening(branch => { if (branch === branches) throw error; });
  d.member((request) => d.native(request));
  d.observing(state => { if (state === 'ended') throw fault('end observer fault'); });
  expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message});
  expect(d.calls()).toBe(branches - 1);
  expect(d.ended).toEqual([]);
  expect((await f.projection()).attempts).toHaveLength(branches - 1);
});

it('with 3 members the first rejection in dispatch order wins, not the first in time, and the member that returned is still settled', async () => {
  await resetFixture({branches:3});
  const d = dispatch(), late = fault('port fault'), early = fault('opening observer fault');
  let observed: () => void = () => undefined;
  const faulted = new Promise<void>(resolve => { observed = resolve; });
  d.opening(branch => { if (branch === 3) { observed(); throw early; } });
  d.member(async (request, index) => {
    if (index !== 1) return d.native(request);
    await faulted;
    await new Promise(resolve => setTimeout(resolve, 30));
    throw late;
  });
  d.observing(state => { if (state === 'ended') throw fault('end observer fault'); });
  expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:late.message});
  expect(d.calls()).toBe(2);
  expect(d.ended).toEqual([]);
  expect((await f.projection()).attempts).toHaveLength(1);
});

describe.each([['returned replies', false], ['a failed reply', true]] as const)('a pending timer observation fault with %s', (_name, failedReply) => {
  it.each([1,2])('is reported for %i members after their returned replies are settled, without an end observation', async branches => {
    await resetFixture({branches});
    const timer = manualTimer(), d = dispatch(), error = fault('timer observer fault');
    let armed = false;
    d.observing(() => { if (armed) throw error; });
    d.member(async (request, index) => {
      const reply = await d.native(request);
      if (index < branches - 1) return reply;
      armed = true; await timer.fire(); armed = false;
      return failedReply ? {ok:false as const, kind:'unknown' as const, detail:'Synthetic failed reply'} : reply;
    });
    try { expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message}); } finally { timer.restore(); }
    expect(d.ended).toEqual([]);
    expect((await f.projection()).attempts).toHaveLength(failedReply ? branches - 1 : branches);
  });
});

it.each(['file',
 'directory'] as const)(
  'preserves an external %s output through real delivery and reclaim; terminal extents exclude a later overlapping run', async (kind) => {
  const parent = await mkdtemp(join(tmpdir(), 'fcrw-external-delivery-')), external = join(parent, 'product');
  try {
    await resetFixture({ outputs: [{ path: external, kind, existing: 'create' }] });
    const { ports } = workflowFixture(f), native = ports.attempt;
    ports.attempt = async (request) => {
      const receipt = get(await native(request));
      if (request.stage.purpose === 'work') {
        if (kind === 'directory')
          await mkdir(external);
        else
          await writeFile(external, 'Delivered external bytes');
        return { ok: true, value: { ...receipt, after: await f.tree() } };
      }
      return { ok: true, value: receipt };
    };
    expect(get(await runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal })).status).toBe('complete');
    const location = { ...f.location, run: 'Later' }, journal = get(await openJournal(location, 'create'));
  await initializeEvidence(journal);
    const held = get(await claim(join(journal.root, 'control'), null, { database: f.database, holder: journal.root }));
    try {
      const writer = get(await openWriter(journal, held, 'control')), nextProject = join(f.root, 'later-project');
      await mkdir(nextProject);
      const authority = { ...f.scope.authority, project: nextProject, resources: [{ path: nextProject,
       access: 'exclusive-write' as const }, { path: external, access: 'exclusive-write' as const }] };
      expect(await appendEvents(writer, 0, [{ type: 'run_authority', authority }])).toMatchObject({ ok: false, kind: 'conflict' });
      await f.releaseClaims();
      vi.mocked(host.observeRun).mockResolvedValue({ ok: true, value: { unit: f.launch.unit, state: 'inactive', owner: null,
       evidence: [], detail: 'Model-free manager edge' } });
      expect(get(await land(f.location, runServices(f).process, f.unitContext)).state).toBe('reclaimed');
      expect(get(await appendEvents(writer, 0, [{ type: 'run_authority', authority }]))).toBe(1);
      await expect(access(f.project)).rejects.toMatchObject({ code: 'ENOENT' });
      await access(external);
      if (kind === 'file')
        expect(await readFile(external, 'utf8')).toBe('Delivered external bytes');
      expect(get(await readEvents(journal, 0)).map(event => event.payload)).toEqual([{ type: 'run_authority', authority }]);
    }
    finally {
      get(await release(held));
    }
  }
  finally {
    await rm(parent, { recursive: true, force: true });
  }
});
