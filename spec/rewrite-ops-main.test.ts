import * as host from '../dist-rewrite/host/process.js';
import { access,mkdir,readFile,symlink,writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { pinRuntime } from '../dist-rewrite/records/pin.js';
import { runAttempt } from '../dist-rewrite/exec/attempt.js';
import { createClaudeAdapter } from '../dist-rewrite/exec/claude.js';
import { createCodexAdapter } from '../dist-rewrite/exec/codex.js';
import { runDeclaredCommand } from '../dist-rewrite/exec/command.js';
import { land } from '../dist-rewrite/ops/land.js';
import { execute as main, main as humanMain, HELP, preparationFailure, exitOf, decodePinnedResult, type MainContext } from '../dist-rewrite/ops/main.js';
import { admitRun,operateRun,runUnitEntry } from '../dist-rewrite/ops/run.js';
import { setup } from '../dist-rewrite/ops/setup.js';
import { publishRunStatus,refreshRunStatus } from '../dist-rewrite/ops/status.js';
import { verifyRuntime } from '../dist-rewrite/records/content.js';
import { readEvidence } from '../dist-rewrite/records/evidence.js';
import { claim,release,openWriter,listRuns,createPreparation,readPreparation,endPreparation,appendEvents,openJournal,putEvidence,readEvents,readProjection,readIntent } from '../dist-rewrite/records/state.js';
import { fixture,hash,no,ok,ref,type Fixture } from './rewrite-ops-fixture.js';
vi.mock('../dist-rewrite/records/evidence.js', async () => ({ ...await vi.importActual('../dist-rewrite/records/evidence.js'),
 putEvidence: vi.fn(), readEvidence: vi.fn(), initializeEvidence: vi.fn(async () => undefined) }));
vi.mock('../dist-rewrite/records/pin.js', () => ({ pinRuntime: vi.fn() }));
vi.mock('../dist-rewrite/ops/run.js', async original => ({ ...await original<typeof import('../dist-rewrite/ops/run.js')>(),
 admitRun: vi.fn(), operateRun: vi.fn(), runUnitEntry: vi.fn() }));
vi.mock('../dist-rewrite/ops/setup.js', async original => ({ ...await original<typeof import('../dist-rewrite/ops/setup.js')>(), setup: vi.fn() }));
vi.mock('../dist-rewrite/ops/land.js', async original => ({ ...await original<typeof import('../dist-rewrite/ops/land.js')>(), land: vi.fn(), controlPreparation: vi.fn() }));
vi.mock('../dist-rewrite/ops/status.js', () => ({ publishRunStatus: vi.fn(), refreshRunStatus: vi.fn() }));
vi.mock('../dist-rewrite/records/content.js', async () => ({ ...await vi.importActual('../dist-rewrite/records/content.js'),
 verifyRuntime: vi.fn() }));
vi.mock('../dist-rewrite/records/state.js', async (original) => ({ ...await original<typeof import('../dist-rewrite/records/state.js')>(),
 claim: vi.fn(), release: vi.fn(), openWriter: vi.fn(), listRuns: vi.fn(), createPreparation: vi.fn(), readPreparation: vi.fn(), endPreparation: vi.fn(), openJournal: vi.fn(), appendEvents: vi.fn(), readEvents: vi.fn(), readIntent: vi.fn(), readProjection: vi.fn(), putEvidence: vi.fn() }));
vi.mock('../dist-rewrite/exec/attempt.js', () => ({ runAttempt: vi.fn() }));
vi.mock('../dist-rewrite/exec/command.js', () => ({ runDeclaredCommand: vi.fn() }));
vi.mock('../dist-rewrite/exec/codex.js', () => ({ createCodexAdapter: vi.fn() }));
vi.mock('../dist-rewrite/exec/claude.js', () => ({ createClaudeAdapter: vi.fn() }));
let f: Fixture;
let ctx: MainContext;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
function addressed(kind: 'start' | 'cancel' | 'resume' | 'status' | 'guide') {
  return { kind, id: 'intent_a', run: f.location.run, unit: f.unit, ...(kind === 'start' ? {} : { expectedCursor: 0 }),
    ...(kind === 'guide' ? { intervention: { kind: 'guide', address: { run: f.location.run, stage: 'work', attempt: 'attempt_a',
     invocation: 1 } } } : {}) };
}
function argv(kind: 'start' | 'cancel' | 'resume' | 'status' | 'guide') { if (kind === 'status')
  return ['status', '--run', f.location.run]; return [kind, '--run', f.location.run, '--intent', JSON.stringify(addressed(kind)),
   ...(kind === 'guide' ? ['--guidance', '-'] : [])]; }
/** Pinned setup receives the request, config-derived graph and original bytes. Admission waits for the copy. */
const setupInput = (request: object = f.request) => encode({ ...request, plan: f.plan,
  bytes: Buffer.from(f.briefBytes).toString('base64') });
/** Setup now admits the run, so a selected config must name the roles the fixed graph binds. */
const graphRoles = () => ['plan', 'work', 'review'].map(id => ({ ...f.configuration.roles[0], id }));
describe('operation composition', () => {
beforeEach(async () => {
  f = await fixture();
  await mkdir(f.configRoot, { recursive: true });
  await writeFile(join(f.configRoot, 'runtime.json'), JSON.stringify(f.configuration));
  await writeFile(join(f.root, 'brief.md'), f.briefBytes);
  const { requester: _requester, ...launch } = f.launch;
  ctx = { home: f.root, cwd: f.root, storeRoot: f.root, runtimeRoot: join(f.root, 'pins', 'run_a'), environment: {
   ONLY_DECLARED: 'opaque' }, stdin: encode(launch), abort: new AbortController().signal,
    stdout: vi.fn(async () => undefined), stderr: vi.fn(async () => undefined) };
  vi.mocked(verifyRuntime).mockResolvedValue(ok(f.runtime));
  vi.mocked(pinRuntime).mockResolvedValue({ ok: false, kind: 'unavailable', detail: 'synthetic runtime pin boundary' });
  vi.mocked(operateRun).mockImplementation(async (request) => ok({ intent: request.intent, state: 'acknowledged', cursor: 1,
   observation: null, evidence: [], detail: 'committed control only' }));
  vi.mocked(admitRun).mockResolvedValue(ok(f.projection));
  vi.mocked(runUnitEntry).mockResolvedValue(ok({ status: 'complete', reason: 'completed', detail: 'from core' }));
  vi.mocked(setup).mockResolvedValue(ok(f.setup));
  vi.mocked(land).mockResolvedValue(ok({ location: f.location, state: 'reclaimed', unconfinedCommands: [], outputs: { preserved: true, artifacts: [],
   detail: '' }, evidence: [] }));
  vi.mocked(listRuns).mockReturnValue(ok([]));
  vi.mocked(createPreparation).mockResolvedValue({...ok(f.journal),creation:{state:'confirmed',location:f.location}});
  vi.mocked(readPreparation).mockReturnValue(ok(null));
  vi.mocked(endPreparation).mockResolvedValue(ok(0));
  vi.mocked(claim).mockImplementation(async (_path,unit)=>ok({...f.claim,unit}));
  vi.mocked(openWriter).mockResolvedValue(ok(f.writer));
  vi.mocked(release).mockResolvedValue(ok('dead'));
  vi.mocked(publishRunStatus).mockReturnValue(ok({} as never));
  vi.mocked(openJournal).mockResolvedValue(ok(f.journal));
  vi.mocked(readEvidence).mockResolvedValue(no('invalid'));
  vi.mocked(readEvents).mockImplementation(async (_journal, after) => ok(f.events.filter(event => event.seq > after)));
  vi.mocked(readIntent).mockImplementation((_journal, id) => { const event = f.events.find(event => event.payload.type === 'control_intent' && event.payload.intent.id === id);
    return ok({ cursor: f.events.length, ...(event?.payload.type === 'control_intent' ? {intent:event.payload.intent,seq:event.seq} : {}) }); });
  vi.mocked(appendEvents).mockImplementation(async (_writer, cursor,
   payloads) => (cursor === null || cursor === f.events.length) ? ok(f.append(payloads)) : no('conflict'));
  vi.mocked(readProjection).mockResolvedValue(no('unavailable'));
  vi.mocked(putEvidence).mockResolvedValue(ok(ref()));
  vi.mocked(refreshRunStatus).mockResolvedValue(ok({} as never));
  vi.mocked(createCodexAdapter).mockReturnValue({ invoke: async () => no() });
  vi.mocked(createClaudeAdapter).mockReturnValue({ invoke: async () => no() });
  vi.mocked(runAttempt).mockResolvedValue(no('unavailable'));
  vi.mocked(runDeclaredCommand).mockResolvedValue(no('unavailable'));
});
afterEach(async () => { await f.clean(); });
it('refuses unsupported decomposition at setup before creating a preparation or pin', async () => {
  await writeFile(join(f.configRoot, 'runtime.json'), JSON.stringify({...f.configuration,roles:graphRoles()}));
  await writeFile(join(f.root, 'brief.md'), Buffer.from(f.briefBytes).toString().replace('"allowBlocked":false', '"allowBlocked":false,"decompose":true'));
  const exit = await humanMain(['setup','brief.md','--project',f.source,'--config',join(f.configRoot,'runtime.json')], ctx);
  expect(exit).toBe(2);
  expect(Buffer.concat(vi.mocked(ctx.stderr).mock.calls.map(([bytes]) => Buffer.from(bytes))).toString()).toContain('Unsupported brief workflow: only the author and an optional review are supported');
  expect(createPreparation).not.toHaveBeenCalled();
  expect(pinRuntime).not.toHaveBeenCalled();
  expect(runUnitEntry).not.toHaveBeenCalled();
});
it('help has no config, store, journal, service or dispatch side effects', async () => {
  expect(await humanMain(['--help'], { ...ctx, runtimeRoot: join(f.root, 'absent') })).toBe(0);
  const help = Buffer.from(vi.mocked(ctx.stdout).mock.calls.at(-1)![0]).toString();
  expect(help).toContain('monitor [--port N] [--host H] [--store-root DIR ...]');
  expect(help).toContain('127.0.0.1:8795');
  for (const retired of ['unit-entry', 'release', '--intent', 'doctor', '--reclaim']) expect(help).not.toContain(retired);
  expect(verifyRuntime).not.toHaveBeenCalled();
  expect(operateRun).not.toHaveBeenCalled();
  expect(readEvents).not.toHaveBeenCalled();
});
it('every listed command answers --help and -h with its own usage, whatever else is given, and does nothing', async () => {
  const listed = [...HELP.matchAll(/^ {2}([a-z]+)/gm)].map(match => match[1]);
  expect(listed).toEqual(['setup', 'start', 'monitor', 'status', 'guide', 'cancel', 'resume', 'land']);
  for (const command of listed) for (const rest of [['--help'], ['-h'], [f.location.run, '--unknown', '-h'], ['--help', f.location.run, 'text']]) {
    vi.mocked(ctx.stdout).mockClear();
    expect(await humanMain([command, ...rest], ctx)).toBe(0);
    expect(Buffer.from(vi.mocked(ctx.stdout).mock.calls[0][0]).toString()).toMatch(new RegExp(`^Usage: flowcrew ${command}\\b`));
  }
  for (const effect of [openJournal, listRuns, createPreparation, readPreparation, operateRun, land, verifyRuntime, refreshRunStatus]) expect(effect).not.toHaveBeenCalled();
  expect(ctx.stderr).not.toHaveBeenCalled();
  // After `--` the same text is an operand.
  expect(await humanMain(['status', '--', '--help'], ctx)).toBe(2);
});
it('--version prints the package version', async () => {
  expect(await humanMain(['--version'], ctx)).toBe(0);
  expect(Buffer.from(vi.mocked(ctx.stdout).mock.calls[0][0]).toString())
    .toBe(JSON.parse(await readFile(resolve(import.meta.dirname, '../package.json'), 'utf8')).version + '\n');
});
it('--brief of a run still being prepared says so from the recorded state, without looking for the bytes', async () => {
  vi.mocked(readPreparation).mockReturnValue(ok({ admitted: false, status: 'preparing', preparation: { brief: f.brief } } as never));
  expect(await humanMain(['status', f.location.run, '--brief'], ctx)).toBe(1);
  expect(stderrText()).toContain(`Run ${f.location.run} is still being prepared`);
  expect(readEvidence).not.toHaveBeenCalled();
});
it.each(['unknown'])('refuses removed/unknown command %s', async (command) => {
  expect(await main([command], ctx)).toBe(2);
  expect(verifyRuntime).not.toHaveBeenCalled();
});
it.each([[], ['status'], ['setup'], ['start'], ['cancel'], ['resume'], ['guide'], ['unit-entry'], ['land'], ['release'], ['release',
 'unknown'], ['status', '--bogus', 'x'], ['--help', '--run', 'x']].map(args => ({
 args })))('refuses missing/unknown grammar $args before I/O', async ({ args }) => {
  expect(await main(args, ctx)).toBe(2);
  expect(verifyRuntime).not.toHaveBeenCalled();
  expect(operateRun).not.toHaveBeenCalled();
});
it.each(['start', 'cancel', 'resume',
 'guide'] as const)('dispatches explicit %s exactly once without interpreting acknowledgement as completion', async (command) => {
  expect(await main(argv(command), ctx)).toBe(0);
  expect(operateRun).toHaveBeenCalledTimes(1);
  expect(operateRun).toHaveBeenCalledWith(expect.objectContaining({ location: f.location, intent: { ...addressed(command),
   expectedCursor: 0, ...(command === 'guide' ? { intervention: { ...addressed('guide').intervention, content: ref() } } : {}) } }),
   expect.objectContaining({ privateEnvironment: ctx.environment, configRoot: f.configRoot, process: expect.any(Function) }));
  expect(runUnitEntry).not.toHaveBeenCalled();
});
it('setup admits what it prepared: the requester flows verbatim into the launch record, start has no requester option', async () => {
  const setupArgs = (requester: string) => ({ command: 'setup', options: { run: f.location.run, unit: JSON.stringify(f.unit), requester } });
  expect(await main(setupArgs('frontend:session_123'), { ...ctx, stdin: setupInput() })).toBe(0);
  expect(admitRun).toHaveBeenCalledExactlyOnceWith(f.location, expect.objectContaining({ run: f.location.run, unit: f.unit,
   requester: 'frontend:session_123', roles: f.configuration.roles, setup: f.setup }), f.plan, expect.any(Object));
  expect(await main(['start', '--run', f.location.run, '--intent', JSON.stringify(addressed('start')), '--requester', 'frontend:x'], ctx)).toBe(2);
});
it('setup carries original bytes/environment without a workload recorder; unit-entry and land use their sole ports', async () => {
  expect(await main({ command: 'setup', options: { run: f.location.run, unit: JSON.stringify(f.unit) } }, {
   ...ctx, stdin: setupInput() })).toBe(0);
  // Pinned setup receives the original bytes and explicit config/environment to decide admission on its copy.
  expect(setup).toHaveBeenCalledWith(f.request, expect.objectContaining({ briefBytes: Buffer.from(f.briefBytes),
   configuration: expect.any(Object), environment: ctx.environment, configRoot: f.configRoot }));
  expect(admitRun).toHaveBeenCalledTimes(1);
  expect(appendEvents).not.toHaveBeenCalled();
  expect(await main(['unit-entry', '--run', f.location.run, '--unit', JSON.stringify(f.unit)], ctx)).toBe(0);
  expect(runUnitEntry).toHaveBeenCalledTimes(1);
  expect(await main(['land', '--run', f.location.run], ctx)).toBe(0);
  expect(land).toHaveBeenCalledWith(f.location, expect.any(Function), expect.objectContaining({ database: join(f.root,
   'state.sqlite'), storeRoot: f.root, environment: ctx.environment }));
});


it.each([
  [{state:'acknowledged'},0], [{state:'refused'},1], [{state:'unknown'},3], [{state:'not_confirmed_closed'},3],
  [{status:'complete'},0], [{status:'accepted_blocked'},0], [{status:'failed'},1], [{status:'cancelled'},1],
  [{status:'incomplete'},1], [{status:'escalated'},1], [{status:'parked'},3],
] as const)('maps operation %j to exit %s', async (value, exit) => {
  if ('status' in value) vi.mocked(runUnitEntry).mockResolvedValue(ok(value as never));
  else vi.mocked(operateRun).mockResolvedValue(ok({ ...value, intent: addressed('cancel'), cursor: 1, evidence: [], observation: null, detail: '' }));
  expect(await main('status' in value ? ['unit-entry','--run',f.location.run,'--unit',JSON.stringify(f.unit)] : argv('cancel'), ctx)).toBe(exit);
});
it('rejects malformed JSON/schema, repeated options, mismatched addresses and runtime root', async () => {
  const setupArgs = { command: 'setup', options: { run: f.location.run, unit: JSON.stringify(f.unit) } };
  expect(await main(setupArgs, { ...ctx, stdin: encode({ invalid: true }) })).toBe(2);
  expect(await main(setupArgs, { ...ctx, stdin: new TextEncoder().encode('{') })).toBe(2);
  expect(await main([...argv('status'), '--run', f.location.run], ctx)).toBe(2);
  expect(await main([...argv('status'), '--bogus', 'x'], ctx)).toBe(2);
  expect(await main(['cancel', '--run', f.location.run, '--intent', JSON.stringify(addressed('status'))], ctx)).toBe(2);
  expect(await main(argv('cancel'), { ...ctx, runtimeRoot: f.source })).toBe(2);
  expect(operateRun).not.toHaveBeenCalled();
});
it('an untyped output callback exception is an unknown outcome (exit 3); a refusal keeps its class when the report cannot be written', async () => {
  const broken = vi.fn(async () => { throw new TypeError('broken output'); });
  expect(await main(argv('cancel'), { ...ctx, stdout: broken })).toBe(3);
  expect(JSON.parse(stderrText())).toEqual({ ok: false, kind: 'unknown', detail: 'TypeError: broken output' });
  // The exit class belongs to the failure, not to whether anyone could be told: an unknown command is invalid input.
  expect(await main(['unknown'], { ...ctx, stderr: broken })).toBe(2);
});
it('workflow closures pass the owner-bound recorder, exact adapter environment, scope and abort without fallback', async () => {
  await main(argv('cancel'), ctx);
  const services = vi.mocked(operateRun).mock.calls[0][1];
  const process = services.process(f.writer);
  const scope = { journal: f.journal, layout: { location: f.location, project: f.target, protectedRoots: [], sharedCaches: [] },
   brief: f.brief, inputBaseline: [], outputBaseline: [], projectClaim: f.claim };
  const ports = services.workflowPorts(scope, f.writer, process, ctx.abort);
  const request = { role: f.configuration.roles[0], invocation:{charge:'work',
    address:{kind:'stage',run:f.location.run,stage:'work',attempt:'Author',invocation:1}} } as never;
  await ports.attempt(request);
  expect(createCodexAdapter).toHaveBeenCalledWith({ journal: f.journal, process, privateEnvironment: ctx.environment });
  expect(runAttempt).toHaveBeenCalledWith(request, expect.objectContaining({ scope, process, configRoot: f.configRoot, abort: ctx.abort }));
  await ports.command({ command: f.brief.declaration.commands[0], key: {}, reservation: {} } as never);
  expect(runDeclaredCommand).toHaveBeenCalledWith(expect.any(Object), { scope, writer: f.writer, process, abort: ctx.abort });
  await ports.publishStatus({ at: '2026-01-01T00:00:00.000Z', monotonicMs: 0 }, null);
  expect(publishRunStatus).toHaveBeenCalledWith(f.location, '2026-01-01T00:00:00.000Z', null);
});
it('resolves explicitly supplied relative store/runtime/setup locators against MainContext.cwd', async () => {
  const relative = { ...ctx, storeRoot: '.', runtimeRoot: 'pins/run_a' };
  expect(await main(argv('cancel'), relative)).toBe(0);
  expect(operateRun).toHaveBeenCalledWith(expect.objectContaining({ location: f.location }), expect.any(Object));
  expect(await main({ command: 'setup', options: { run: f.location.run, unit: JSON.stringify(f.unit) } }, {
   ...relative, stdin: setupInput({ ...f.request, project: 'source', target: 'project' }) })).toBe(0);
  expect(setup).toHaveBeenCalledWith(f.request, expect.any(Object));
});
it('start builds its pre-admission cursor from journal facts and refuses an operator cursor', async () => {
  f.append([{ type: 'ownership', owner: f.owner, state: 'dead' }]);
  expect(await main(argv('start'), ctx)).toBe(0);
  expect(openJournal).toHaveBeenCalledWith(f.location, 'read');
  expect(readIntent).toHaveBeenCalledWith(f.journal, 'intent_a');
  expect(operateRun).toHaveBeenCalledWith(expect.objectContaining({ intent: { ...addressed('start'), expectedCursor: 1 } }), expect.any(Object));
  vi.mocked(operateRun).mockClear();
  expect(await main(['start', '--run', f.location.run, '--intent', JSON.stringify({ ...addressed('start'), expectedCursor: 99 }),
   ], ctx)).toBe(2);
  expect(operateRun).not.toHaveBeenCalled();
});
it('start retry retains the committed intent boundary after a lost response', async () => {
  f.append([{ type: 'control_intent', intent: { ...addressed('start'), kind: 'start', expectedCursor: 0 } }]);
  expect(await main(argv('start'), ctx)).toBe(0);
  expect(vi.mocked(operateRun).mock.calls[0][0].intent.expectedCursor).toBe(0);
});
it.each(['unknown', 'unavailable'] as const)('start journal %s refuses without fabricating a zero cursor', async (kind) => {
  vi.mocked(openJournal).mockResolvedValue(no(kind));
  expect(await main(argv('start'), ctx)).toBe(3);
  expect(operateRun).not.toHaveBeenCalled();
});
it('status CLI regenerates the disposable snapshot without runtime or control effects', async () => {
  expect(await main(argv('status'), { ...ctx, runtimeRoot: 'absent', stdin: new Uint8Array([255]) })).toBe(0);
  expect(refreshRunStatus).toHaveBeenCalledWith(f.location,expect.any(String),undefined);
  expect(openJournal).not.toHaveBeenCalled();
  expect(readEvents).not.toHaveBeenCalled();
  expect(appendEvents).not.toHaveBeenCalled();
  expect(operateRun).not.toHaveBeenCalled();
  expect(verifyRuntime).not.toHaveBeenCalled();
  expect(await main([...argv('status'), '--intent', '{}'], ctx)).toBe(2);
});
it('status list on a fresh store is an empty JSON array without run or pin effects', async () => {
  const context = { ...ctx, storeRoot: join(f.root, 'empty-store'), boot: 'fixture-boot' };
  expect(await humanMain(['status'], context)).toBe(0);
  expect(JSON.parse(Buffer.from(vi.mocked(ctx.stdout).mock.calls.at(-1)![0]).toString())).toEqual([]);
  expect(refreshRunStatus).not.toHaveBeenCalled();
  expect(openJournal).not.toHaveBeenCalled();
  expect(pinRuntime).not.toHaveBeenCalled();
  expect(operateRun).not.toHaveBeenCalled();
});

it.each(['file', 'stdin'] as const)('guide CLI stores exact %s bytes through the run journal before dispatch', async (source) => {
  const bytes = new Uint8Array([0, 255, 10, 13, 42]);
  await writeFile(join(f.root, 'guidance.bin'), bytes);
  const args = argv('guide');
  args[args.length - 1] = source === 'file' ? 'guidance.bin' : '-';
  vi.mocked(putEvidence).mockResolvedValue(ok(ref('operator-guide')));
  expect(await main(args, { ...ctx, stdin: bytes })).toBe(0);
  expect(putEvidence).toHaveBeenCalledWith(f.journal, source === 'file' ? Buffer.from(bytes) : bytes);
  expect(operateRun).toHaveBeenCalledWith(expect.objectContaining({ intent: expect.objectContaining({ intervention: {
   ...addressed('guide').intervention, content: ref('operator-guide') } }) }), expect.any(Object));
  expect(vi.mocked(putEvidence).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(operateRun).mock.invocationCallOrder[0]);
});
it('guide evidence failure refuses dispatch and pre-stored content is not a second CLI source', async () => {
  vi.mocked(putEvidence).mockResolvedValue(no('invalid'));
  expect(await main(argv('guide'), ctx)).toBe(2);
  expect(operateRun).not.toHaveBeenCalled();
  const args = argv('guide');
  args[4] = JSON.stringify({ ...addressed('guide'), intervention: { ...addressed('guide').intervention, content: ref() } });
  expect(await main(args, ctx)).toBe(2);
});
it('host context comes from explicit roots/environment and is shared with run and land', async () => {
  await main(argv('cancel'), ctx);
  const services = vi.mocked(operateRun).mock.calls[0][1];
  expect(services.unitContext).toMatchObject({ database: join(f.root, 'state.sqlite'), storeRoot: f.root, environment: ctx.environment,
   pending: expect.any(Function), observation: expect.any(Function) });
  expect(services.unitContext.environment).toBe(ctx.environment);
  await main(['land', '--run', f.location.run], ctx);
  expect(land).toHaveBeenCalledWith(f.location, expect.any(Function), expect.objectContaining({
   database: services.unitContext.database, storeRoot: f.root, environment: ctx.environment }));

});





/** The pinned runtime is the test's boundary: the public adapter's own effects (store, state, pin call) are real, the operation it
 * dispatches is captured. */
function dispatched(code: 0 | 1 | 2 | 3 = 0, emit?: (context: MainContext) => Promise<void>) {
  vi.mocked(pinRuntime).mockResolvedValue(ok(f.runtime));
  return vi.spyOn(host, 'performOperation').mockImplementation(async request => {
    const context = request.args[1] as MainContext;
    if ((request.args[0] as { command?: string }).command === 'setup') {
      vi.mocked(readPreparation).mockReturnValue(ok({ admitted: code === 0, status: code === 0 ? 'pending' : 'preparing' } as never));
      vi.mocked(readProjection).mockResolvedValue(ok({ ...f.projection, brief: JSON.parse(Buffer.from(context.stdin).toString()).brief, launch: { ...f.launch,
        setup: { ...f.setup, interpretation: ['Role r: backend=codex'] } } }));
    }
    await emit?.(context);
    if (Array.isArray(request.args[0])) return code as never;
    return (code === 0 ? ok({state:'acknowledged'}) : no(code === 1 ? 'conflict' : code === 2 ? 'invalid' : 'unknown')) as never;
  });
}
const stderrText = () => vi.mocked(ctx.stderr).mock.calls.map(([bytes]) => Buffer.from(bytes).toString()).join('');
const published = () => JSON.parse(Buffer.from(vi.mocked(ctx.stdout).mock.calls.at(-1)![0]).toString());
it('public setup accepts retired keys, emits an advisory, records the original digest and starts nothing', async () => {
  const config = join(f.root, 'selected.json');
  const metadata = { criteria: [{ id: 'correct', text: 'Synthetic admission' }], inputs: [], outputs: [], results: [], allowBlocked: false,
    commands: [{ id: 'npm_ci', argv: ['/synthetic/npm', 'ci'], env: { TMPDIR: join(f.root, 'arbitrary-tmp') }, inputs: [], required: false, unconfined: false }] };
  const brief = join(f.root, 'admission.md'), bytes = '---\n' + JSON.stringify(metadata) + '\n---\nSynthetic.';
  await writeFile(brief, bytes);
  await writeFile(config, JSON.stringify({ ...f.configuration, roles: graphRoles(), sharedCaches: ['missing'], devices: ['missing'], providerHomes: { ignored: true } }));
  const context = { ...ctx, storeRoot: join(f.root, 'admission-store'), home: join(f.root, 'admission-state') };
  const call = dispatched(0, async inner => { await inner.stdout(Buffer.from(JSON.stringify({ interpretation: ['Role r: backend=codex'] }))); });
  try {
    expect(await humanMain(['setup', brief, '--project', f.source, '--config', config], context)).toBe(0);
    const prepared = published();
    expect(prepared).toMatchObject({ run: expect.stringMatching(/^run_/), briefDigest: hash(bytes), commands: ['npm_ci'], interpretation: ['Role r: backend=codex'] });
    expect(prepared.executionBoundary).toContain('All authors/providers/commands run with host-account rights.');
    expect(prepared.detail).toContain('flowcrew start ' + prepared.run);
    expect(stderrText()).toContain('these keys constrain nothing');
    // Setup is the one dispatch; it records the run, a second dispatch (a start) never happens here.
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].args[0]).toMatchObject({ command: 'setup', options: { run: prepared.run } });
    expect(pinRuntime).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pinRuntime).mock.calls[0][0], 'setup pins the installation that decoded its options').toBe(resolve(import.meta.dirname, '..'));
    expect(await readFile(brief, 'utf8')).toBe(bytes);
  } finally { call.mockRestore(); }
});
it('setup records the options that shape the run; start takes none and reads no brief or config file', async () => {
  const config = join(f.root, 'recorded.json');
  const metadata = { criteria: [{ id: 'correct', text: 'Synthetic admission' }], inputs: [], outputs: [], results: [], allowBlocked: false, commands: [] };
  const brief = join(f.root, 'recorded.md');
  await writeFile(brief, '---\n' + JSON.stringify(metadata) + '\n---\nSynthetic.');
  const kept = graphRoles()[0].backend, flipped = kept === 'claude' ? 'codex' : 'claude';
  const mixed = graphRoles().map((role, i) => ({ ...role, backend: i === 1 ? flipped : kept }));
  await writeFile(config, JSON.stringify({ ...f.configuration, roles: mixed }));
  const context = { ...ctx, storeRoot: join(f.root, 'recorded-store'), home: join(f.root, 'recorded-state') };
  const call = dispatched();
  try {
    for (const [extra, backends] of [[[], mixed.map(r => r.backend)], [['--backend', flipped], mixed.map(() => flipped)],
      [['--backend', kept], mixed.map(() => kept)]] as const) {
      vi.mocked(pinRuntime).mockClear(); call.mockClear();
      expect(await humanMain(['setup', brief, '--project', f.source, '--config', config, '--requester', 's', ...extra], context)).toBe(0);
      // The pin is where the selected config lives: its roles carry the chosen backend.
      expect(vi.mocked(pinRuntime).mock.calls[0][3]).toMatchObject({ roles: backends.map(backend => ({ backend })) });
      expect(call.mock.calls[0][0].args[0]).toMatchObject({ command: 'setup', options: { requester: 's' } });
    }
    for (const option of [['--config', config], ['--project', f.source], ['--backend', 'codex'], ['--template', 'research'], ['--requester', 's']])
      expect(await humanMain(['start', 'run_a', ...option], context)).toBe(2);
  } finally { call.mockRestore(); }
});
it.each([
  ['absent', 'Unknown template "absent"'],
  ['engineering', 'Template engineering needs review.md'],
  ['engineering', 'rename gate.md to review.md', 'gate.md'],
])('refuses template %s before creating a preparation: %s', async (name, diagnostic, old?: string) => {
  const config = join(f.configRoot, 'runtime.json');
  await writeFile(config, JSON.stringify({ roles: graphRoles() }));
  const userTemplate = join(f.root, 'xdg', 'flowcrew', 'templates', 'engineering');
  await mkdir(userTemplate, { recursive: true });
  await writeFile(join(userTemplate, 'work.md'), '');
  if (old) await writeFile(join(userTemplate, old), '');
  const context = { ...ctx, environment: { XDG_CONFIG_HOME: join(f.root, 'xdg') } };
  expect(await humanMain(['setup', 'brief.md', '--project', f.source, '--config', config, '--template', name], context)).toBe(2);
  expect(JSON.parse(stderrText()).detail).toContain(diagnostic);
  expect(createPreparation).not.toHaveBeenCalled();
  expect(pinRuntime).not.toHaveBeenCalled();
});
it.each([
  ['missing operand file', (root: string) => ['setup', join(root, 'missing.md')]],
  ['malformed config', (root: string) => ['setup', join(root, 'brief.md'), '--config', join(root, 'brief.md')]],
  ['unknown option', (root: string) => ['setup', join(root, 'brief.md'), '--nonsense', 'x']],
])('public %s is exit 2 with no store created', async (_what, build) => {
  await writeFile(join(f.root, 'brief.md'), f.briefBytes);
  const context = { ...ctx, storeRoot: join(f.root, 'absent-store'), home: join(f.root, 'absent-state') };
  expect(await humanMain(build(f.root), context), stderrText()).toBe(2);
  expect(JSON.parse(stderrText().trim().split('\n').at(-1)!)).toMatchObject({ ok: false, kind: 'invalid' });
  await expect(access(context.storeRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(context.home)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(pinRuntime).not.toHaveBeenCalled();
});
it('public start launches the journal record only: one dispatch, no operator cursor, digest from the record, a second start is refused', async () => {
  vi.mocked(openJournal).mockResolvedValue(ok(f.journal));
  vi.mocked(readProjection).mockResolvedValue(ok(f.projection));
  const call = dispatched(0, async inner => { await inner.stdout(Buffer.from(JSON.stringify({ state: 'acknowledged' }))); });
  try {
    expect(await humanMain(['start', f.location.run], ctx), stderrText()).toBe(0);
    const [args] = call.mock.calls[0][0].args as [string[], MainContext];
    expect(args.slice(0, 3)).toEqual(['start', '--run', f.location.run]);
    expect(args).not.toContain('--brief'); expect(args).not.toContain('--config'); expect(args).not.toContain('--planner-role');
    expect(JSON.parse(args[args.indexOf('--intent') + 1])).toEqual({ id: expect.stringMatching(/^start_/), kind: 'start', run: f.location.run, unit: f.unit });
    expect(published()).toMatchObject({ run: f.location.run, briefDigest: f.brief.digest, operation: { state: 'acknowledged' } });
  } finally { call.mockRestore(); }
});
it('the public adapter forwards byte-identical repeated stderr chunks without output deduplication',async()=>{
  await writeFile(join(f.root, 'brief.md'), f.briefBytes); await writeFile(join(f.root, 'chunks.json'), JSON.stringify({ ...f.configuration, roles: graphRoles() }));
  const call=dispatched(3, async inner => { await inner.stderr(Buffer.from('same chunk\n'));await inner.stderr(Buffer.from('same chunk\n')); });
  try {
    expect(await humanMain(['setup',join(f.root,'brief.md'),'--project',f.source,'--config',join(f.root,'chunks.json')],ctx)).toBe(3);
    expect(stderrText().split('same chunk\n').length - 1).toBe(2);
  } finally {call.mockRestore();}
});
it('status --brief prints the stored brief bytes verbatim, and says so once land has removed them', async () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 45, 45, 45, 13, 10, 255]);
  vi.mocked(readEvidence).mockResolvedValue(ok(bytes));
  vi.mocked(readProjection).mockResolvedValue(ok(f.projection));
  expect(await humanMain(['status', f.location.run, '--brief'], ctx)).toBe(0);
  expect(readEvidence).toHaveBeenCalledWith(f.journal, f.projection.brief.bytes);
  expect(Buffer.from(vi.mocked(ctx.stdout).mock.calls.at(-1)![0])).toEqual(Buffer.from(bytes));
  // "Reclaimed" is the projection's fact, read there: the journal's events are not consulted for it.
  vi.mocked(readEvents).mockClear();
  vi.mocked(readProjection).mockResolvedValue(ok({ ...f.projection, reclaimed: { at: '2026-01-01T00:00:00.000Z', delivery: f.root } }));
  expect(await humanMain(['status', f.location.run, '--brief'], ctx)).toBe(1);
  expect(JSON.parse(stderrText().trim().split('\n').at(-1)!)).toMatchObject({ kind: 'conflict', detail: expect.stringContaining('removed by land') });
  expect(readEvents).not.toHaveBeenCalled();
  expect(await humanMain(['status', '--brief'], ctx)).toBe(2);
});
it('land refuses the retired --reclaim option and an internal --mode before any I/O', async () => {
  expect(await humanMain(['land', f.location.run, '--reclaim'], ctx)).toBe(2);
  expect(await main(['land', '--run', f.location.run, '--mode', 'preserve'], ctx)).toBe(2);
  expect(land).not.toHaveBeenCalled();
  expect(openJournal).not.toHaveBeenCalled();
});

it('land parses repeated acceptance declarations, keeps equals in reasons and prints the record', async () => {
  vi.mocked(readProjection).mockResolvedValue(ok(f.projection));
  const acceptedUnmet = [{ criterionId: 'C3', status: 'fail' as const, evidence: 'Score 0.842 < 0.87',
    reason: 'score=0.842; accept plateau', at: '2026-11-23T12:00:00.000Z' }];
  vi.mocked(land).mockResolvedValue(ok({ location: f.location, state: 'reclaimed', executionBoundary: '',
    outputs: { preserved: true, artifacts: [], detail: '' }, evidence: [], acceptedUnmet }));
  expect(await humanMain(['land', f.location.run, '--accept-unmet', 'C3=score=0.842; accept plateau',
    '--accept-unmet', 'C4=Accept unmeasured criterion'], ctx)).toBe(0);
  expect(land).toHaveBeenCalledWith(f.location, expect.any(Function), expect.any(Object), [
    { criterionId: 'C3', reason: 'score=0.842; accept plateau' },
    { criterionId: 'C4', reason: 'Accept unmeasured criterion' }
  ]);
  expect(JSON.parse(Buffer.from(vi.mocked(ctx.stdout).mock.calls.at(-1)![0]).toString()).acceptedUnmet).toEqual(acceptedUnmet);
});

it.each(['C3', '=reason'])('land refuses malformed acceptance %s before I/O', async value => {
  expect(await humanMain(['land', f.location.run, '--accept-unmet', value], ctx)).toBe(2);
  expect(openJournal).not.toHaveBeenCalled();
  expect(land).not.toHaveBeenCalled();
});

it.each(['', '   '])('land delegates blank reason %j to the operation validator', async reason => {
  vi.mocked(readProjection).mockResolvedValue(ok(f.projection));
  vi.mocked(land).mockResolvedValue({ ok: false, kind: 'invalid', detail: 'Acceptance needs a reason' });
  expect(await humanMain(['land', f.location.run, '--accept-unmet', 'C3=' + reason], ctx)).toBe(2);
  expect(land).toHaveBeenCalledWith(f.location, expect.any(Function), expect.any(Object), [{ criterionId: 'C3', reason }]);
});

it.each(['Unknown frozen criterion: C9', 'The latest recorded review passed criterion: C3'])('land preserves invalid acceptance exit 2: %s', async detail => {
  vi.mocked(readProjection).mockResolvedValue(ok(f.projection));
  vi.mocked(land).mockResolvedValue({ ok: false, kind: 'invalid', detail });
  expect(await humanMain(['land', f.location.run, '--accept-unmet', 'C3=Human decision'], ctx)).toBe(2);
});






it.each([0, 1, 2, 3] as const)('public controls retain the pinned numeric-exit contract %s', async code => {
  vi.mocked(readProjection).mockResolvedValue(ok(f.projection));
  const actual = await vi.importActual<typeof host>('../dist-rewrite/host/process.js');
  const module = join(f.root, 'numeric-operation.mjs');
  await writeFile(module, 'export const executeOperation = code => code;');
  const load = actual.performOperation;
  const call = vi.spyOn(host, 'performOperation').mockImplementation(() => load({ module, method: 'executeOperation', args: [code] }));
  try {
    expect(await humanMain(['start', f.location.run], ctx)).toBe(code);
    expect(ctx.stdout).not.toHaveBeenCalled();
  } finally { call.mockRestore(); }
});

it('public controls preserve invalid stored bytes and runtime failures as exit 2', async () => {
  vi.mocked(readProjection).mockResolvedValue(ok(f.projection));
  vi.mocked(readEvidence).mockResolvedValue(no('invalid'));
  expect(await humanMain(['status', f.location.run, '--brief'], ctx)).toBe(2);
  vi.mocked(verifyRuntime).mockResolvedValue(no('invalid'));
  expect(await humanMain(['resume', f.location.run], ctx)).toBe(2);
});

it('pinned setup records one refusal through a held writer', async () => {
  vi.mocked(setup).mockResolvedValue({ ok: false, kind: 'conflict', detail: 'Recorded refusal' });
  expect(await main({ command: 'setup', options: { run: f.location.run, unit: JSON.stringify(f.unit) } },
    { ...ctx, stdin: setupInput() })).toBe(1);
  expect(endPreparation).toHaveBeenCalledExactlyOnceWith(f.writer, 'refused', 'Recorded refusal');
  expect(openWriter).toHaveBeenCalledExactlyOnceWith(f.journal, {...f.claim,unit:null}, 'control');
  expect(release).toHaveBeenCalledExactlyOnceWith({...f.claim,unit:null});
});

it.each((['pin','pinned','projection'] as const).map(stage=>({stage,kind:'unknown' as const})))('public setup keeps its confirmed receipt after $stage / $kind',async({stage,kind})=>{
  const config=join(f.root,'recorded-roles.json');
  await writeFile(config,JSON.stringify({...f.configuration,roles:graphRoles()}));
  const call=dispatched();
  if(stage==='pin')vi.mocked(pinRuntime).mockResolvedValue(no(kind));
  else call.mockImplementation(async()=>{
    vi.mocked(readProjection).mockResolvedValue(stage==='projection'?no(kind):ok(f.projection));
    return stage==='pinned'?no(kind):ok({});
  });
  try {
    expect(await humanMain(['setup',join(f.root,'brief.md'),'--project',f.source,'--config',config],ctx)).toBe(kind==='invalid'?2:kind==='conflict'?1:3);
    expect(published()).toMatchObject({kind,effects:'setup',run:f.location.run});
  } finally {call.mockRestore();}
});

it('raw argv cannot dispatch pinned setup', async () => {
  expect(await main(['setup', '--run', f.location.run, '--unit', JSON.stringify(f.unit), '--backend', 'codex'],
    { ...ctx, stdin: setupInput() })).toBe(2);
  expect(setup).not.toHaveBeenCalled();
});





it.each(['unavailable', 'conflict', 'unknown', 'invalid'] as const)('public addressed database failure keeps %s', async kind => {
  vi.mocked(openJournal).mockResolvedValue(no(kind));
  expect(await humanMain(['status', f.location.run], ctx)).toBe(exitOf(kind));
  expect(JSON.parse(stderrText())).toMatchObject({ kind });
});
it('guide refuses the unsupported plan option before opening or storing anything', async () => {
  expect(await humanMain(['guide', f.location.run, 'adjust', '--plan', 'missing-plan.json'], ctx)).toBe(2);
  expect(JSON.parse(stderrText())).toMatchObject({ kind: 'invalid', detail: expect.stringContaining("Unknown option '--plan'") });
  for (const effect of [openJournal, readProjection, putEvidence, appendEvents, verifyRuntime])
    expect(effect).not.toHaveBeenCalled();
});

it('a rejected public creation reports only this attempt and never adopts the existing run', async () => {
  const config = join(f.root, 'conflict-config.json');
  await writeFile(config, JSON.stringify({ ...f.configuration, roles: graphRoles() }));
  vi.mocked(createPreparation).mockResolvedValue({ ok: false, kind: 'conflict', detail: 'Run already exists',
    creation: { state: 'rejected_or_aborted' } });
  expect(await humanMain(['setup', join(f.root, 'brief.md'), '--project', f.source, '--config', config], ctx)).toBe(1);
  expect(JSON.parse(stderrText())).toEqual({ ok: false, kind: 'conflict', detail: 'Run already exists', effects: 'none' });
  expect(ctx.stdout).not.toHaveBeenCalled();
  expect(pinRuntime).not.toHaveBeenCalled();
  expect(endPreparation).not.toHaveBeenCalled();
});

it('invalid receiver address has no scratch effects before refusal', async () => {
  const storeRoot = join(f.root, 'nested', 'store');
  const invalid = ['..', '..', 'escaped'].join('/');
  expect(await main(['unit-entry', '--run', invalid, '--unit', JSON.stringify(f.unit)], { ...ctx, storeRoot })).toBe(2);
  await expect(access(join(f.root, 'nested', 'escaped', 'tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
});

});

it('the failure contract maps typed causes, creation receipts, exceptions and historical numeric results', () => {
  const location={database:'/synthetic/state.sqlite',storeRoot:'/synthetic/store',run:'Run'};
  const rows = [
    ['missing operand file', 'invalid', 'not_attempted', 2, 'none'],
    ['malformed config', 'invalid', 'not_attempted', 2, 'none'],
    ['unknown option', 'invalid', 'not_attempted', 2, 'none'],
    ['Run already exists', 'conflict', 'rejected_or_aborted', 1, 'none'],
    ['lost COMMIT ack', 'unknown', 'indeterminate', 3, 'maybe'],
    ['readback failure', 'unknown', 'indeterminate', 3, 'maybe'],
    ['failure after confirmed creation', 'invalid', 'confirmed', 2, 'setup'],
    ['late conflict', 'conflict', 'confirmed', 1, 'setup'],
    ['late access failure', 'unavailable', 'confirmed', 3, 'setup'],
    ['late unknown', 'unknown', 'confirmed', 3, 'setup'],
    ['prerequisite conflict', 'conflict', 'not_attempted', 1, 'none'],
    ['prerequisite unavailable', 'unavailable', 'not_attempted', 3, 'none'],
    ['prerequisite unknown', 'unknown', 'not_attempted', 3, 'none'],
    ['aborted invalid', 'invalid', 'rejected_or_aborted', 2, 'none'],
    ['aborted unavailable', 'unavailable', 'rejected_or_aborted', 3, 'none'],
    ['aborted unknown', 'unknown', 'rejected_or_aborted', 3, 'none'],
    ['changed output', 'output_changed', 'not_attempted', 1, 'none'],
  ] as const;
  for (const [label, kind, state, exit, effects] of rows) {
    const creation = state === 'confirmed' || state === 'indeterminate' ? { state, location } : { state };
    const failure = preparationFailure(no(kind), creation);
    expect(failure, label).toMatchObject({ kind, effects });
    expect(exitOf(failure.kind), label).toBe(exit);
    const addressed = effects !== 'none';
    expect('run' in failure ? failure.run : undefined, label).toBe(addressed ? location.run : undefined);
    for (const command of ['status', 'cancel', 'land']) expect(failure.detail.includes('flowcrew ' + command), label).toBe(addressed);
    if (effects === 'maybe') expect(failure, label).toMatchObject({ confirmed: false, storeRoot: location.storeRoot,
      detail: expect.stringContaining('run directory retained') });
  }
  for (const kind of ['invalid', 'conflict', 'unavailable', 'unknown'] as const)
    expect(decodePinnedResult(no(kind)), 'typed pinned result').toEqual(no(kind));
  expect(decodePinnedResult(ok({ state: 'acknowledged' }))).toEqual(ok({ state: 'acknowledged' }));
  expect(decodePinnedResult(4)).toMatchObject({ ok: false, kind: 'unknown' });
});
