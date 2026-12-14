import './fixtures/rewrite-core-sql.js'; // Register authored effects before importing production consumers.
import { mkdirSync, mkdtempSync, realpathSync, copyFileSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { parseLaunch } from '../dist-rewrite/contract/runtime.js';
import { ignoreRetired } from '../dist-rewrite/contract/retirement.mjs';
import { runWorkflow } from '../dist-rewrite/core/loop.js';
import { appendEvents, openJournal, readEvents, readProjection, statusView, withState } from '../dist-rewrite/records/state.js';
import { validStatus } from '../dist-rewrite/contract/status.mjs';
import { publishRunStatus } from '../dist-rewrite/ops/status.js';
import { stateFixture, type StateFixture } from './fixtures/rewrite-core-sql.js';
import { get } from './fixtures/rewrite-sql.js';
import { workflowFixture } from './fixtures/rewrite-workflow.js';

const OLD = 'Historical planner-written review text';
let f: StateFixture;
afterEach(async () => { await f?.close(); });
/** Emulate bytes written when the review was a `gate` that carried an instruction: appending today refuses the key, so edit the stored rows. */
function writeOldBytes(observations?: unknown) {
  const inject = (plan: any) => { if (observations !== undefined) plan.observations = observations; for (const stage of plan.stages) { stage.skills = ['RetiredSkill']; if (stage.purpose === 'review') Object.assign(stage, { purpose: 'gate', instruction: OLD }); } return plan; };
  get(withState(f.database, true, db => {
    for (const row of db.prepare("SELECT key,value FROM current_rows WHERE root=? AND kind='revision'").all(f.journal.root)) {
      const value = JSON.parse(String(row.value)); inject(value.plan);
      db.prepare("UPDATE current_rows SET value=? WHERE root=? AND kind='revision' AND key=?").run(JSON.stringify(value), f.journal.root, row.key);
    }
    const current = JSON.parse(String(db.prepare('SELECT current FROM runs WHERE root=?').get(f.journal.root)!.current));
    inject(current.plan.plan); inject(current.launch.plan);
    // The old writer copied every plan stage into the stored timeline (`projectTimeline` at 3fbac06a).
    for (const row of current.timeline.stages) inject({ stages: [row.definition] });
    db.prepare('UPDATE runs SET current=? WHERE root=?').run(JSON.stringify(current), f.journal.root);
    for (const row of db.prepare('SELECT seq,payload FROM events WHERE root=?').all(f.journal.root)) {
      const payload = JSON.parse(String(row.payload));
      if (payload.type === 'admitted') inject(payload.launch.plan);
      if (payload.type === 'plan_committed') inject(payload.plan.plan);
      db.prepare('UPDATE events SET payload=? WHERE root=? AND seq=?').run(JSON.stringify(payload), f.journal.root, row.seq);
    }
    return { ok: true, value: true };
  }));
  const raw = get(withState(f.database, false, db => ({ ok: true, value: db.prepare('SELECT payload FROM events WHERE root=?').all(f.journal.root)
    .map(row => String(row.payload)).join('') })));
  expect(raw).toContain(OLD);
}

it('loads old admitted and plan_committed payloads and projection rows with the gate instruction retired', async () => {
  f = await stateFixture({ review: true }); await f.admit();
  writeOldBytes();
  const events = get(await readEvents(f.journal, 0)).map(event => event.payload);
  const admitted = events.find(payload => payload.type === 'admitted')!, plan = events.find(payload => payload.type === 'plan_committed')!;
  expect(JSON.stringify(events)).not.toContain(OLD);
  expect(parseLaunch((admitted as any).launch).ok).toBe(true);
  const projection = get(await readProjection(f.journal));
  for (const { stages } of [projection.plan.plan, projection.launch.plan!, projection.revisions[0].plan, (plan as any).plan.plan]) {
    const reviews = stages.filter((stage: any) => stage.purpose === 'review');
    expect(reviews).toHaveLength(1); expect(Object.hasOwn(reviews[0], 'instruction')).toBe(false);
  }
  for (const row of projection.timeline!.stages.filter(row => row.definition.purpose === 'review')) expect(Object.hasOwn(row.definition, 'instruction')).toBe(false);
  expect(projection.plan.plan.stages.find(stage => stage.purpose === 'work')).toHaveProperty('instruction');
  for(const stage of projection.plan.plan.stages) expect(stage).not.toHaveProperty('skills');
  const snapshot = get(withState(f.database,false,db=>statusView(db,f.journal,'2030-01-01T00:00:00.000Z',null)));
  for(const field of ['goal','instruction']) {
    const broken=structuredClone(snapshot); delete (broken.stages!.find(stage=>stage.purpose==='work') as any)[field];
    expect(validStatus(broken),field).toBe(false);
  }
});

it('never hands an old gate instruction to model input: the stage and plan given to the attempt port carry none', async () => {
  f = await stateFixture({ review: true }); await f.admit();
  writeOldBytes();
  const { ports, seen } = workflowFixture(f);
  get(await runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal }));
  const gate = seen.find(request => request.stage.purpose === 'review')!;
  expect(gate).toBeDefined();
  expect(Object.hasOwn(gate.stage, 'instruction')).toBe(false);
  // `composeInput` serialises request.stage, request.plan and the evidence it is given; none of them may hold the old text.
  expect(JSON.stringify(seen.map(request => ({ stage: request.stage, plan: request.plan, brief: request.brief })))).not.toContain(OLD);
});

/** A journal the 3fbac06a engine wrote itself (public-CLI scenario `matrix-dead-settlement-plan`, one replaced plan revision), with the status it published. */
const OLD_JOURNAL = new URL('./fixtures/old-journal/', import.meta.url);
let scratch = '';
afterEach(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); scratch = ''; });
async function openOldJournal(landed = false) {
  const old = JSON.parse(readFileSync(new URL('old-status.json', OLD_JOURNAL), 'utf8'));
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'old-journal-')));
  const database = join(scratch, 'state.sqlite');
  copyFileSync(new URL(landed ? 'landed.sqlite' : 'state.sqlite', OLD_JOURNAL), database);
  mkdirSync(join(scratch, 'runs', old.run), { recursive: true });
  const db = new DatabaseSync(database);
  db.exec('PRAGMA foreign_keys=OFF');
  try { // The journal is keyed by its absolute root; move it to this directory.
    const from = String((db.prepare('SELECT root FROM runs').get() as { root: string }).root), to = join(scratch, 'runs', old.run);
    for (const table of ['events', 'current_rows', 'epochs', 'advisory_activity']) db.prepare(`UPDATE ${table} SET root=? WHERE root=?`).run(to, from);
    db.prepare('UPDATE runs SET root=?, store=? WHERE root=?').run(to, scratch, from);
  } finally { db.close(); }
  const location = { storeRoot: scratch, run: old.run, database };
  return { old, location, journal: { root: join(scratch, 'runs', old.run), database } };
}
it.each([false,true])('refuses the immutable old model-graph journal (landed=%s)', async landed => {
  const { location, journal } = await openOldJournal(landed);
  for (const result of [await readEvents(journal, 0), await readProjection(journal), publishRunStatus(location, '2030-01-01T00:00:00.000Z', 0)])
    expect(result).toMatchObject({ ok: false });
});

it('status refuses the decomposed graph in the immutable old journal', async () => {
  const { location } = await openOldJournal();
  expect(publishRunStatus(location, '2030-01-01T00:00:00.000Z', 0).ok).toBe(false);
});

it('retires the key only from recorded plans: the writer refuses it', async () => {
  f = await stateFixture({ review: true });
  const old = { stages: [{ id: 'g', role: 'author', purpose: 'gate', after: [], commands: [], instruction: OLD }] };
  expect(ignoreRetired({ plan: old }, 'launch').plan.stages[0]).not.toHaveProperty('instruction');
  expect(ignoreRetired({ ...old, stages: [{ ...old.stages[0], purpose: 'work', instruction: OLD }] }, 'recordedPlan').stages[0].instruction).toBe(OLD);
  await f.admit();
  const refused = await appendEvents(f.control, (await f.projection()).cursor, [{ type: 'plan_committed', plan: { revision: 'New', digest: 'e'.repeat(64),
    executed: [], plan: { stages: [f.plan.stages[0], { ...f.plan.stages[1], instruction: OLD }] } } } as never]);
  expect(refused.ok).toBe(false);
});

it.each(['purpose', 'answer', 'charge', 'ending', 'segment', 'baseCheckpoint', 'replacement', 'replacedBy', 'graph', 'criterion'])('the existing record decoder refuses unsupported %s', async element => {
  f = await stateFixture(); await f.admit();
  const raw = new DatabaseSync(f.database);
  let original = '';
  try {
    const row = raw.prepare('SELECT current FROM runs WHERE root=?').get(f.journal.root)!;
    original = String(row.current);
    const current = JSON.parse(original);
    const extra: Record<string, unknown> = {
      criterion: {kind:'gate',answer:{outcome:'accepted',reason:'Old review',criteria:{correct:{status:'not_assessed',evidence:'Old evidence'}},findings:[],remainingWork:[]}},
      purpose: { ...f.plan.stages[0], purpose: 'plan' }, answer: { kind: 'plan', answer: {} }, charge: { charge: 'plan', address: {} }, ending: { ending: 'invalid_plan', address: {} },
      segment: { kind: 'attempt', invocation: 1, ending: 'invalid_plan' },
      baseCheckpoint: { ...f.plan.stages[0], baseCheckpoint: 'Old' }, replacement: { kind: 'guide', address: null, content: f.ref, replacement: {} }, replacedBy: { definition: f.plan.stages[0], replacedBy: 'Next' },
      graph: { stages: [{ id: 'other', purpose: 'work', role: 'author', after: [], instruction: 'Old graph' }] },
    };
    const value = extra[element];
    if (['purpose', 'baseCheckpoint'].includes(element)) current.plan.plan.stages[0] = value;
    else if (element === 'graph') current.plan.plan = value;
    else if (['segment', 'replacedBy'].includes(element)) {
      if (element === 'segment') current.timeline.stages[0].segments = [value];
      else Object.assign(current.timeline.stages[0], value);
    }

    const kind = ['answer', 'criterion', 'ending'].includes(element) ? 'attempt' : element === 'charge' ? 'invocation'
      : element === 'replacement' ? 'intent' : null;
    if (kind) raw.prepare('INSERT INTO current_rows VALUES(?,?,?,?,?)').run(f.journal.root, kind, 'Unsupported',
      JSON.stringify(kind === 'attempt' && element !== 'ending' ? { answer: value }
        : kind === 'intent' ? { kind: 'guide', intervention: value } : value), 6);
    raw.prepare('UPDATE runs SET current=? WHERE root=?').run(JSON.stringify(current), f.journal.root);
  } finally { raw.close(); }
  expect(await readProjection(f.journal)).toMatchObject({ ok: false });
  const cleanup = new DatabaseSync(f.database);
  try { cleanup.prepare('UPDATE runs SET current=? WHERE root=?').run(original, f.journal.root); cleanup.prepare("DELETE FROM current_rows WHERE root=? AND key='Unsupported'").run(f.journal.root); } finally { cleanup.close(); }
});

it('the journal decoder still refuses a recorded gate transition of a decomposed run', async () => {
  f = await stateFixture(); await f.admit();
  const raw = new DatabaseSync(f.database);
  try {
    const last = raw.prepare('SELECT * FROM events WHERE root=? ORDER BY seq DESC LIMIT 1').get(f.journal.root)!;
    const row = { ...last, seq: Number(last.seq) + 1,
      payload: JSON.stringify({ type: 'gate_transition', stage: 'review', attempt: 'Old', scope: 'progress', outcome: 'accepted', next: null, evidence: [] }) };
    raw.prepare(`INSERT INTO events (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row) as never[]);
  } finally { raw.close(); }
  expect(await readEvents(f.journal, 0)).toMatchObject({ ok: false });
});

it('refuses additional stored revisions through the row decoder', async () => {
  f = await stateFixture(); await f.admit();
  const raw = new DatabaseSync(f.database);
  try {
    const row = raw.prepare("SELECT value FROM current_rows WHERE root=? AND kind='revision'").get(f.journal.root)!;
    const value = {...JSON.parse(String(row.value)),revision:'Extra'};
    raw.prepare('INSERT INTO current_rows VALUES(?,?,?,?,?)').run(f.journal.root,'revision','Extra',JSON.stringify(value),6);
  } finally { raw.close(); }
  expect(await readProjection(f.journal)).toMatchObject({ok:false});
});

it.each([
  {purpose:'plan',kind:'plan',charge:'plan',ending:'invalid_plan',replacement:'value',baseCheckpoint:'value',replacedBy:'value'},
  {kind:'plan',answer:'opaque'},
  {charge:'plan',address:'opaque'},
  {ending:'invalid_plan',address:'opaque'},
  {kind:'guide',content:'opaque',replacement:'opaque'},
  {kind:'attempt',ending:'invalid_plan',invocation:'1'},
  {definition:'opaque',replacedBy:'opaque'},
  {kind:'gate',answer:'opaque',scope:'progress',outcome:'accepted',stages:'opaque',after:'opaque',purpose:'plan',baseCheckpoint:'opaque'},
])('keeps opaque command environment values out of graph decoding: %j', async env => {
  f = await stateFixture({commands:[{id:'Opaque',argv:['inert'],env,inputs:[],required:false}]});
  await expect(f.admit()).resolves.toBeDefined();
  expect((await f.projection()).brief.declaration.commands[0].env).toEqual(env);
  expect(get(await readEvents(f.journal, 0)).find(event=>event.payload.type==='admitted')?.payload)
    .toMatchObject({launch:{brief:{declaration:{commands:[{env}]}}}});
  expect(publishRunStatus(f.location, '2030-01-01T00:00:00.000Z', 0).ok).toBe(true);
});


it.each([
  { stages: [null] },
  { stages: [{ purpose: 'plan', after: [] }], answer: { kind: 'plan', answer: {} } },
  { nested: { charge: 'plan', address: {}, replacement: {}, ending: 'invalid_plan' } },
])('discards retired opaque metadata before decoding record owners: %j', async observations => {
  f = await stateFixture({ review: true }); await f.admit();
  writeOldBytes(observations);
  expect(await readEvents(f.journal, 0)).toMatchObject({ ok: true });
  expect(await readProjection(f.journal)).toMatchObject({ ok: true });
  expect(publishRunStatus(f.location, '2030-01-01T00:00:00.000Z', 0)).toMatchObject({ ok: true });
});
