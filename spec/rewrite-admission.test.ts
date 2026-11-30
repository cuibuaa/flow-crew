import './fixtures/rewrite-core-sql.js'; // Register authored effects before importing production consumers.
import { afterEach, expect, it } from 'vitest';
import {coreProjection} from './fixtures/rewrite-core-projection.js';
import { admitLaunch, initialPlan } from '../dist-rewrite/core/admission.js';
import { readEvents } from '../dist-rewrite/records/state.js';
import { stateFixture, type StateFixture } from './fixtures/rewrite-core-sql.js';
import { get } from './fixtures/rewrite-sql.js';
import { evidenceBytes } from './fixtures/rewrite-bytes.js';

let f: StateFixture;
afterEach(async () => { await f?.close(); });
const commands = ['Verify', 'Optional'].map(id => ({ id, argv: [process.execPath, '-e', ''], env: {}, inputs: [], required: id === 'Verify' }));
/** A prepared, not yet admitted run: the launch carries no plan, so admission alone chooses the initial graph. */
async function prepared() {
  f = await stateFixture({ commands });
  // The fixture's brief locator is a fixed name; publish the authored bytes there so admission can read and authenticate them.
  evidenceBytes().set(f.launch.brief.bytes.path, evidenceBytes().get('authored/' + f.launch.brief.bytes.sha256)!);
  const request = { project: f.launch.setup.project, target: f.project, brief: f.brief, runtime: f.runtime };
  const baselines = { inputs: [], outputs: [] };
  get(await import('../dist-rewrite/records/state.js').then(state => state.appendEvents(f.control, 0, [
    { type: 'run_authority', authority: f.scope.authority } as never,
    { type: 'setup_prepared', request, unit: f.launch.unit, baselines, measured: null },
    { type: 'setup_prepared', request, unit: f.launch.unit, baselines, measured: f.launch.setup }])));
  const [author] = f.launch.roles, launch = { ...f.launch, plan: undefined, roles: [author, { ...author, id: 'work' }, { ...author, id: 'gate' }] };
  // The two halves of admission: the graph is decided once, before any effect, then recorded.
  const decide = (given = launch) => initialPlan(given.brief.declaration, given.roles);
  const record = (given: typeof launch, plan: Parameters<typeof admitLaunch>[1]) => admitLaunch(given, plan, f.control,
    { ...f.scope, inputBaseline: [], outputBaseline: [] } as never);
  return { launch, decide, record };
}
const p = coreProjection();
const roles = ['author','work','gate'].map(id => ({...p.launch.roles[0],id}));
it('decides the fixed graph with no planner, required commands only, and no gate instruction', () => {
  const decided = get(initialPlan({...p.brief.declaration,commands},roles));
  expect(decided.plan.stages).toEqual([
    {id:'work',role:'work',purpose:'work',after:[],instruction:expect.any(String)},
    {id:'gate',role:'gate',purpose:'gate',after:['work'],commands:['Verify'],repair:{stage:'repair',returnsTo:'gate'}},
    {id:'repair',role:'work',purpose:'work',after:[],instruction:expect.any(String)}]);
});
it('refuses the fixed graph naming the missing role id before admission', () => {
  for (const missing of ['work','gate']) expect(initialPlan(p.brief.declaration,roles.filter(role=>role.id !== missing)))
    .toMatchObject({ok:false,kind:'invalid',detail:expect.stringContaining(`Unknown role id ${missing};`)});
});

it('records the graph it is given and decides nothing about it: the revision decided before the effect is the one committed', async () => {
  const { decide, record, launch } = await prepared();
  const plan = get(decide());
  get(await record(launch, plan));
  expect(get(await readEvents(f.journal, 0)).flatMap(event => event.payload.type === 'plan_committed' ? [event.payload.plan] : [])).toEqual([plan]);
});
