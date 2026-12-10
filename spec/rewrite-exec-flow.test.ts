import { providerSettings, commandContext as policyContext } from '../dist-rewrite/exec/policy.js';
import { fixtureAuthority } from './fixtures/rewrite-authority.js';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { AdmittedBrief, Ref, Result } from '../dist-rewrite/contract/brief.js';
import { answerSchema } from '../dist-rewrite/contract/answers.js';
import { gateReview, type AttemptRequest, type BackendReply, type JournalEvent, type Reservation, type Writer, type ProcessReceipt, type CommandReceipt } from '../dist-rewrite/contract/runtime.js';
import { captureGeneration, contentDelta, captureTree, hashInputs, readCheckpoint, changeSince,
 type ContentScope } from '../dist-rewrite/records/content.js';
import { readProjection, readExecution } from '../dist-rewrite/records/state.js';
import { putEvidence, readEvidence, decodeRefusal } from '../dist-rewrite/records/evidence.js';
import { readCommand, commitCommand } from '../dist-rewrite/records/state.js';
import { validateRecordRef } from '../dist-rewrite/records/evidence.js';
import { launchInvocation, type ProcessPorts } from '../dist-rewrite/host/process.js';
import { composeInput } from '../dist-rewrite/exec/input.js';
import { runAttempt, type ExecutionContext } from '../dist-rewrite/exec/attempt.js';
import { identifyCommand, runDeclaredCommand, type CommandRequest, type CommandContext } from '../dist-rewrite/exec/command.js';
vi.mock('../dist-rewrite/records/content.js', async () => ({ ...await vi.importActual('../dist-rewrite/records/content.js'),
 captureGeneration: vi.fn(), contentDelta: vi.fn(), captureTree: vi.fn(), hashInputs: vi.fn(), readCheckpoint: vi.fn(), changeSince: vi.fn() }));
vi.mock('../dist-rewrite/records/state.js', async (original) => ({ ...await original<typeof import('../dist-rewrite/records/state.js')>(),
 putEvidence: async (journal: any, bytes: Uint8Array) => (await import('../dist-rewrite/records/evidence.js')).putEvidence(journal, bytes),
 readProjection: vi.fn(), readExecution: vi.fn(), readCommand: vi.fn(), commitCommand: vi.fn() }));
vi.mock('../dist-rewrite/host/process.js', async (original) => ({
  ...await original<typeof import('../dist-rewrite/host/process.js')>(), launchInvocation: vi.fn(),
}));
const get = <T>(result: Result<T>): T => { if (!result.ok)
  throw new Error(result.detail); return result.value; };
const encoder = new TextEncoder(), decoder = new TextDecoder();
const h = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
let root: string, scope: ContentScope, request: AttemptRequest, context: ExecutionContext, events: JournalEvent[];
let blobs: Map<string, Uint8Array>, writer: Writer, ports: ProcessPorts, tree: string, inputRefs: Ref[];
let reservation: Reservation | null, processReceipt: ProcessReceipt;
/** An attempt that began from `h('first-tree')`, which is not the run's base: the gate's base is what setup recorded, `h('base-tree')`. */
const startAttempt = () => ({ address: { run: 'run', stage: 'start', attempt: 'start-attempt', invocation: 1 }, before: h('first-tree'), ending: 'delivered', evidence: [] });
async function put(text: string) { return get(await putEvidence(scope.journal, encoder.encode(text))); }
async function read(ref: Ref) { return decoder.decode(get(await readEvidence(scope.journal, ref))); }
function event(payload: JournalEvent['payload']): void { events.push({ run: 'run', at: '2026-01-01T00:00:00Z', seq: events.length + 1, payload }); }
const workAnswer = (status = 'delivered') => ({ kind: 'work', answer: { status, summary: 'complete synthetic result', caveats: [],
 remainingWork: [], blocks: null } });
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), 'rewrite-exec-flow-'));
  blobs = new Map();
  events = [];
  tree = h('tree');
  inputRefs = [];
  reservation = null;
  vi.mocked(putEvidence).mockImplementation(async (_, bytes) => {
    const sha256 = createHash('sha256').update(bytes).digest('hex'), ref = { path: `evidence/${sha256}`, sha256 };
    blobs.set(ref.path, bytes.slice());
    return { ok: true, value: ref };
  });
  vi.mocked(readEvidence).mockImplementation(async (_, ref) => {
    const bytes = blobs.get(ref.path);
    return bytes && createHash('sha256').update(bytes).digest('hex') === ref.sha256
      ? { ok: true, value: bytes.slice() } : { ok: false, kind: 'unavailable', detail: 'Missing/corrupt fixture evidence' };
  });
  vi.mocked(validateRecordRef).mockImplementation(async (journal, ref) => {
    const result = await readEvidence(journal, ref);
    return result.ok ? { ok: true, value: ref } : result;
  });
  vi.mocked(readProjection).mockResolvedValue({ ok: true, value: { launch: { setup: { project: join(root, 'source'), tree: h('base-tree') }, roles: [] },
    commands: [], lineage: [], attempts: [startAttempt()], transitions: [] } } as any);
  vi.mocked(changeSince).mockImplementation(async (_journal, _base, _current, patch, baseDirectory) => {
    await writeFile(patch, 'diff --git a/file.txt b/file.txt\n');
    return { ok: true, value: { patch, stat: ' file.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)', otherRoots: [], unpatched: 0,
      baseCommand: `git archive BASE | tar -x -C ${baseDirectory}` } };
  });
  // Admission policy is held by the real reader in rewrite-records-journal.test.ts.
  vi.mocked(readExecution).mockImplementation(() => ({ ok: true, value: {
    launch: events.findLast(event => event.payload.type === 'admitted')?.payload.launch,
    plan: events.findLast(event => event.payload.type === 'plan_committed')?.payload.plan,
    guidance: [],
  } }));
  vi.mocked(captureTree).mockImplementation(async () => ({ ok: true, value: tree }));
  vi.mocked(captureGeneration).mockImplementation(async () => ({ ok: true, value: { path: 'evidence/' + tree, sha256: tree } }));
  vi.mocked(contentDelta).mockImplementation(async () => ({ ok: true, value: scope.brief.bytes }));
  vi.mocked(hashInputs).mockImplementation(async () => ({ ok: true, value: inputRefs }));
  vi.mocked(readCommand).mockImplementation(async () => ({ ok: true, value: reservation }));
  vi.mocked(commitCommand).mockImplementation(async (_writer, _cursor, reserved, receipt) => {
    reservation = { ...reserved, state: 'committed', receipt };
    return { ok: true, value: events.length + 1 };
  });
  const brief: AdmittedBrief = { bytes: { path: 'placeholder', sha256: h('brief') }, digest: h('brief'),
    declaration: { body: 'Exact body with {placeholders}, Unicode: 中文\n', criteria: [{ id: 'criterion', text: 'goal' }], inputs: [], outputs: [], commands: [
        { id: 'check', argv: ['explicit-program', 'literal arg'], env: { B: '2', A: '1' }, inputs: [], required: true, durationMs: 500 },
      ], results: [], allowBlocked: false } };
  const owner = { pid: 42, start: 'birth', boot: 'boot' };
  scope = { journal: { root: join(root, 'store', 'runs', 'run') }, layout: { location: { storeRoot: join(root, 'store'), run: 'run' },
      project: join(root, 'project'), protectedRoots: [join(root, 'records')] },
    brief, inputBaseline: [], outputBaseline: [], projectClaim: { resource: join(root, 'project'), owner, epoch: 'epoch', unit: null } };
  scope.authority = { ...fixtureAuthority(scope), backend: 'codex', preferences: [{ role: 'role', backend: 'codex', settings: {
   model: 'declared-model', effort: 'declared-effort', source: { model: 'role', effort: 'role' } } }] };
  const { body, ...metadata } = brief.declaration;
  const briefRef = await put('---\n' + JSON.stringify(metadata) + '\n---\n' + body);
  scope = { ...scope, brief: { ...brief, bytes: briefRef } };
  const stage = { id: 'stage', purpose: 'work' as const, role: 'role', instruction: 'current stage goal', after: [], };
  const address = { run: 'run', stage: 'stage', attempt: 'attempt', invocation: 1 };
  request = { address, brief: scope.brief, stage, plan: { revision: 'revision', digest: h('plan'), executed: [], plan: { stages: [stage] } },
    role: { id: 'role', backend: 'codex', model: 'declared-model', effort: 'declared-effort',
     description: '' },
    invocation: { charge: 'work', address: { kind: 'stage', ...address } }, evidence: [],
    context: { purpose: 'work', criterionIds: ['criterion'], resultIds: [], roleIds: ['role'], commandIds: ['check'], checkpointIds: [],
     allowBlocked: false, final: false, revision: 'revision' } };
  ports = { putEvidence: value => putEvidence(scope.journal, value), readEvidence: ref => readEvidence(scope.journal, ref),
   recordProcess: async () => ({ ok: true, value: 1 }) };
  writer = { journal: scope.journal, owner, epoch: 'epoch', kind: 'execution', cursor: 0 };
  context = { scope, process: ports, adapter: { invoke: vi.fn() }, configRoot: join(root, 'runtime', 'config'), privateEnvironment: {
   PATH: '/explicit/tools', PRIVATE_MARKER: 'synthetic' }, abort: new AbortController().signal };
  await mkdir(join(context.configRoot, 'template'), { recursive: true });
  for (const purpose of ['work', 'gate'])
    await writeFile(join(context.configRoot, 'template', `${purpose}.md`), `Exact ${purpose} purpose prompt\n`);
  await mkdir(scope.layout.project);
  event({ type: 'admitted', launch: { plan: undefined, run: 'run', project: scope.layout.project, brief: scope.brief, roles: [request.role],
      runtime: briefRef, setup: { project: 'source', target: scope.layout.project, brief: scope.brief.digest, inputs: [], outputs: [],
       commands: [] },
      unit: { run: 'run', authority: 'synthetic-run', runtime: briefRef } } });
  event({ type: 'plan_committed', plan: request.plan });
  event({ type: 'invocation_reserved', invocation: request.invocation });
  vi.mocked(context.adapter.invoke).mockImplementation(async (backend) => {
    const answerBytes = await put(JSON.stringify(workAnswer()));
    const schema = await put(JSON.stringify(backend.schema));
    return { ok: true, value: { raw: await put(JSON.stringify({ attempt: backend.attempt, role: backend.role, input: backend.input,
     schema, answerBytes })),
        answerBytes, exit: 0, signal: null, ending: 'delivered', closure: 'dead', usage: { state: 'unknown', raw: [] } } };
  });
  processReceipt = { state: 'closed', exit: 0, signal: null, stdout: await put('exact stdout'),
   stderr: await put('exact stderr'), durationMs: 7, owner };
  vi.mocked(launchInvocation).mockImplementation(async () => ({ ok: true, value: processReceipt }));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
function purpose(kind: 'work' | 'gate', backend: 'codex' | 'claude' = 'codex') {
  const stage = kind === 'gate' ? { ...request.stage, purpose: kind, commands: [] } : { ...request.stage, purpose: kind };
  request = { ...request, stage, role: { ...request.role, backend }, plan: { ...request.plan, plan: { stages: [stage] } },
    context: { ...request.context, purpose: kind, final: kind === 'gate' } };
  scope.authority = { ...scope.authority, backend, preferences: [{ role: request.role.id, backend, settings: { model: request.role.model,
   effort: request.role.effort, source: { model: 'role', effort: 'role' } } }] };
  const admitted = events[0].payload;
  if (admitted.type !== 'admitted')
    throw new Error('Fixture admission');
  events[0] = { ...events[0], payload: { type: 'admitted', launch: { ...admitted.launch, roles: [request.role] } } };
  events[1] = { ...events[1], payload: { type: 'plan_committed', plan: request.plan } };
}
function nextInvocation() {
  const address = { ...request.address, invocation: request.address.invocation + 1 };
  const invocation = { ...request.invocation, address: { kind: 'stage' as const, ...address } };
  request = { ...request, address, invocation };
  event({ type: 'invocation_reserved', invocation });
}
async function backendReply(change: Partial<BackendReply>, answer: unknown = workAnswer()) {
  vi.mocked(context.adapter.invoke).mockImplementation(async (backend) => {
    const answerBytes = await put(typeof answer === 'string' ? answer : JSON.stringify(answer));
    const schema = await put(JSON.stringify(backend.schema));
    return { ok: true, value: { raw: await put(JSON.stringify({ attempt: backend.attempt, role: backend.role, input: backend.input,
     schema, answerBytes })),
        answerBytes, exit: 0, signal: null, ending: 'delivered', closure: 'dead', usage: { state: 'partial', input: 4, raw: [] }, ...change } };
  });
}
describe('input composition', () => {
  const sourceCopy = () => join(root, 'source');
  const baseDirectory = () => join(scope.layout.location.storeRoot, 'work', 'run', 'stages', request.address.stage, request.address.attempt,
    String(request.address.invocation));
  function project(change: Record<string, unknown> = {}) {
    vi.mocked(readProjection).mockResolvedValue({ ok: true, value: { launch: { setup: { project: sourceCopy(), tree: h('base-tree') }, roles: [request.role] },
      commands: [], lineage: [], attempts: [startAttempt()], transitions: [], ...change } } as any);
  }
  const compose = async () => get(await composeInput(request, answerSchema(request.context), scope, context.configRoot, tree));
  const receipt = async (command: string, execution: CommandReceipt['execution'], out = 'stdout text', err = 'stderr text'): Promise<CommandReceipt> => ({
    command, key: { tree, declaration: h(command), inputHashes: [], context: h('context'), execution: { id: 'execution-' + command,
      scratch: 'scratch/' + command, env: { SYNTHETIC_CONFIG: 'x'.repeat(200) } } }, execution, stdout: await put(out), stderr: await put(err),
    before: tree, after: tree, delta: await put('delta'), spent: { durationMs: 1 } });
  it.each(['work', 'gate'] as const)('gives the %s role text as the instruction and the task as Markdown, not JSON', async (kind) => {
    purpose(kind);
    project();
    const schema = answerSchema(request.context);
    const result = get(await composeInput(request, schema, scope, context.configRoot, tree));
    const text = await read(result.input);
    expect(result.instruction).toBe(`Exact ${kind} purpose prompt`);
    expect(() => JSON.parse(text)).toThrow();
    expect(text).toContain(scope.brief.declaration.body);                       // verbatim: braces, newline and Unicode survive
    expect(text).not.toContain('\\n');
    expect(text).toContain('- criterion: goal');
    expect(text).toContain('current stage goal');
    expect(text).not.toContain('purpose prompt');                                      // the role text is not repeated in the message
    expect(result.chars).toBe(result.instruction.length + text.length);
    expect(result.workspace).toBe(baseDirectory());
    expect(result.schema).toBe(schema);
  });
  it.each(['work', 'gate'] as const)('does not copy the answer schema or machine records into the %s message', async (kind) => {
    purpose(kind);
    project();
    const text = await read((await compose()).input);
    for (const copied of ['"properties"', '"additionalProperties"', '"oneOf"', '"anyOf"', 'remainingWork', 'baseRevision', 'sha256', 'evidenceRoot',
      '"checkpoint"', tree, scope.journal.root]) expect(text).not.toContain(copied);
  });
  it.each(['work', 'gate'] as const)('keeps the main-branch %s message for an ordinary brief', async kind => {
    purpose(kind);
    project();
    const result = await compose();
    expect((await read(result.input)).replaceAll(root, '<fixture>')).toMatchSnapshot();
  });
  it('names the working copy and the read-only source, and maps source paths onto the copy', async () => {
    project();
    const text = await read((await compose()).input);
    expect(text).toContain(`\`${scope.layout.project}\`, a copy of the read-only source \`${sourceCopy()}\`; a source path in the task`
      + ' means the same path in the copy.');
    expect(text).toContain(`\`${baseDirectory()}\``);
  });
  it('gives the gate the change as a file with its diffstat inline, and a command that extracts the base', async () => {
    purpose('gate');
    project({ attempts: [{ address: request.address, before: h('first-tree'), ending: 'delivered', evidence: [] }] });
    const result = await compose(), text = await read(result.input);
    const patch = join(baseDirectory(), 'change.patch');
    expect(vi.mocked(changeSince).mock.calls.at(-1)!.slice(1)).toEqual([h('base-tree'), tree, patch, join(baseDirectory(), 'base')]);
    expect(await readFile(patch, 'utf8')).toContain('diff --git');
    expect(text).toContain(`\`${patch}\``);
    expect(text).toContain('1 file changed, 1 insertion(+), 1 deletion(-)');
    expect(text).toContain('git archive BASE | tar -x -C');
  });
  it.each(['work'] as const)('does not build a change file for %s', async (kind) => {
    purpose(kind);
    project();
    const text = await read((await compose()).input);
    expect(changeSince).not.toHaveBeenCalled();
    expect(text).not.toContain('change.patch');
  });
  it('measures the gate\'s change from the base setup recorded, whatever attempts began from', async () => {
    purpose('gate');
    const later = { ...startAttempt(), address: { ...startAttempt().address, attempt: 'later' }, before: h('later-tree') };
    for (const attempts of [[], [startAttempt()], [startAttempt(), later]]) {
      project({ attempts });
      await compose();
      expect(vi.mocked(changeSince).mock.calls.at(-1)![1]).toBe(h('base-tree'));
      nextInvocation();
    }
  });
  it('refuses a gate when the run recorded no base tree', async () => {
    purpose('gate');
    project({ launch: { setup: { project: sourceCopy() }, roles: [request.role] } });
    const refused = await composeInput(request, answerSchema(request.context), scope, context.configRoot, tree);
    expect(refused).toMatchObject({ ok: false, kind: 'conflict' });
    // The detail is what the operator reads when the run parks: the cause, then the remedy.
    expect((refused as { detail: string }).detail).toMatch(/recorded no base tree at setup.*Resume the run with the runtime copy it was started with/);
    expect(changeSince).not.toHaveBeenCalled();
  });
  it('tells the gate what its patch and base copy leave out, and which other roots changed', async () => {
    purpose('gate');
    project();
    const baseline = vi.mocked(changeSince).getMockImplementation()!;
    vi.mocked(changeSince).mockImplementation(async (...args) => {
      const view = get(await baseline(...args));
      return { ok: true, value: { ...view, otherRoots: ['/out/report.txt', '/out/data'], unpatched: 3 } };
    });
    const text = await read((await compose()).input);
    expect(text).toContain('The end of the patch file also lists 3 differences a patch cannot carry');
    expect(text).toContain('Declared outputs outside the working copy also changed: /out/report.txt, /out/data');
    expect(text).toMatch(/file bytes, executable bits and symlinks only.*\.fcrw-/);
  });
  it('says nothing about unpatched differences or other roots when there are none', async () => {
    purpose('gate');
    project();
    const text = await read((await compose()).input);
    expect(text).not.toContain('also lists');
    expect(text).not.toContain('outside the working copy');
  });
  it('lists the results, declared inputs, outputs and commands the task names', async () => {
    const { body, ...metadata } = scope.brief.declaration;
    const declaration = { ...scope.brief.declaration, results: [{ id: 'fixed', text: 'the bug is fixed' }],
      inputs: [{ id: 'spec', path: 'spec.md', kind: 'file', frozen: true }, { id: 'data', path: 'data', kind: 'directory', frozen: false }],
      outputs: [{ path: 'report.txt', kind: 'file', existing: 'replace' }] };
    const bytes = await put('---\n' + JSON.stringify({ ...metadata, ...declaration, body: undefined }) + '\n---\n' + body);
    scope = { ...scope, brief: { ...scope.brief, declaration, bytes } };
    request = { ...request, brief: scope.brief };
    project();
    const text = await read((await compose()).input);
    expect(text).toContain('## Results\n\n- fixed: the bug is fixed');
    expect(text).toContain('## Declared inputs\n\n- spec.md (file, frozen)\n- data (directory)');
    expect(text).toContain('## Declared outputs\n\n- report.txt (file, replace)');
    expect(text).toContain('## Declared commands\n\n- check (required): B=2 A=1 explicit-program "literal arg"');
  });
  it('sends no role text for the empty research work file', async () => {
    const bytes = await readFile(new URL('../config/templates/research/work.md', import.meta.url));
    expect(bytes).toHaveLength(0);
    await writeFile(join(context.configRoot, 'template', 'work.md'), bytes);
    expect((await compose()).instruction).toBe('');
  });
  it.each([
    ['work', '3294d9b31dcda923f1e9d994e86ccff81f34c229915ac4f1267f5ab566962e82', '33371b7d19511f001ab1e84b50a79d6eb23dd5ca0577a4856f475fc4e095ae6c'],
    ['gate', '8065efb4793ef1a3b98100bc06ffbe4f3f8d1026249e5bce7584b565cdcef8d2', '24f1eb68860cb27e3b9b87239a7bbc1f8b5f9b924c1700f41e702cdb0e31d33e'],
  ] as const)('retains the 0.12.4 engineering %s file and composed instruction byte for byte', async (kind, file, instruction) => {
    purpose(kind);
    const bytes = await readFile(new URL(`../config/templates/engineering/${kind}.md`, import.meta.url));
    expect(h(bytes)).toBe(file);
    await writeFile(join(context.configRoot, 'template', kind + '.md'), bytes);
    expect(h((await compose()).instruction)).toBe(instruction);
  });
  it('lists one line per command with its exit and a log file holding both streams', async () => {
    const check = await receipt('check', { state: 'complete', exit: 1 }, 'the stdout', 'the stderr');
    const lost = await receipt('lost', { state: 'unfinished', reason: 'closure_unknown' });
    request = { ...request, stage: { ...request.stage, commands: ['check', 'lost'] } };
    request = { ...request, plan: { ...request.plan, plan: { stages: [request.stage] } } };
    project({ commands: [check, lost] });
    const text = await read((await compose()).input);
    const logs = join(baseDirectory(), 'commands');
    expect(text).toContain(`- check: exit 1, log ${join(logs, 'check.log')}\n`);
    expect(text).toContain(`- lost: unfinished (closure_unknown), log ${join(logs, 'lost.log')}`);
    expect(await readFile(join(logs, 'check.log'), 'utf8')).toBe('exit: exit 1\n--- stdout ---\nthe stdout\n--- stderr ---\nthe stderr\n');
    expect(text).not.toContain(check.stdout.sha256);
  });
  it('marks a command result that an earlier stage produced', async () => {
    const check = await receipt('check', { state: 'complete', exit: 0 });
    request = { ...request, commandReview: { commands: [check], reusedCommands: [{ receipt: check, sourceTree: tree, source: { stage: 'earlier',
      attempt: 'other', invocation: 1 } }] } };
    project();
    expect(await read((await compose()).input)).toContain(', log ' + join(baseDirectory(), 'commands', 'check.log') + ' (result of an earlier stage, earlier)');
  });
  it('keeps command history out of the message: six stages with twelve receipts cost the same as one', async () => {
    const commands: CommandReceipt[] = [], sizes: number[] = [];
    for (let stage = 1; stage <= 6; stage++) {
      for (const command of ['historical', 'check']) commands.push(await receipt(command, { state: 'complete', exit: 0 }, `out ${commands.length}`));
      const node = { ...request.stage, id: `stage-${stage}`, after: stage > 1 ? [`stage-${stage - 1}`] : [], commands: ['check'] };
      const address = { ...request.address, stage: node.id };
      request = { ...request, address, stage: node, plan: { ...request.plan, plan: { stages: [node] } },
        invocation: { ...request.invocation, address: { kind: 'stage', ...address } } };
      project({ commands: [...commands] });
      sizes.push((await compose()).chars);
    }
    expect(new Set(sizes).size).toBe(1);
    expect(sizes[0]).toBeLessThan(1500);
  });
  function reviewing(attempt: string) {
    purpose('gate');
    const stage = { ...request.stage, id: 'review' }, address = { ...request.address, stage: 'review', attempt };
    request = { ...request, stage, address, plan: { ...request.plan, plan: { stages: [stage] } }, invocation: { ...request.invocation, address: { kind: 'stage', ...address } } };
  }
  const review = (outcome: string, findings: unknown[], criteria: Record<string, unknown>, reason = 'Overall reason.') =>
    ({ kind: 'gate', answer: { outcome, reason, criteria, findings, remainingWork: [] } });
  const regression = { id: 'f1', paths: ['src/parse.py'], reason: 'Trailing input is dropped.', criterionIds: ['criterion'], class: 'regression' };
  const advisory = { id: 'f2', paths: [], reason: 'Naming is odd.', criterionIds: [], class: 'advisory' };
  const gateReceipt = (attempt: string, invocation: number, outcome: string, findings: unknown[], extra: Record<string, unknown> = {}) => ({
    address: { run: 'run', stage: 'review', attempt, invocation }, before: h(`tree-${attempt}-${invocation}`), ending: 'delivered', closure: 'dead', evidence: [],
    answer: review(outcome, findings, { criterion: { status: 'fail', evidence: 'Ran parse("1 MB x"): returned 1048576' },
      other: { status: 'pass', evidence: 'Ran pytest tests/test_units.py: 41 passed' } }), ...extra });
  const rejection = (attempt: string) => ({ type: 'gate_transition', stage: 'review', attempt, outcome: 'rejected_repairable', next: 'stage', evidence: [] });
  it('gives a repair author the blocking findings and every criterion\'s account, from the delivered invocation', async () => {
    const invalid = { ...gateReceipt('gate-attempt', 1, 'rejected_repairable', []), ending: 'invalid_answer', answer: undefined };
    project({ attempts: [startAttempt(), invalid, gateReceipt('gate-attempt', 2, 'rejected_repairable', [regression, advisory])],
      transitions: [rejection('gate-attempt')] });
    const text = await read((await compose()).input);
    expect(text).toContain('- regression in src/parse.py: Trailing input is dropped. (criteria: criterion)');
    expect(text).toContain('- criterion (fail): Ran parse("1 MB x"): returned 1048576');
    expect(text).toContain('- other (pass): Ran pytest tests/test_units.py: 41 passed');
    expect(text).toContain(join(scope.layout.location.storeRoot, 'work', 'run', 'stages', 'review', 'gate-attempt', '2'));
    expect(text).not.toContain('Naming is odd');
    expect(text).not.toContain('Overall reason');
    expect(text).not.toContain('Fix every finding');
    expect(text).toContain('## Findings to address');
  });
  it('shows a re-reviewing gate the change since its last review and the earlier blockers as claims, and a first review neither', async () => {
    reviewing('second');
    project();
    expect(await read((await compose()).input)).not.toContain('Since the previous review');
    nextInvocation();
    const first = gateReceipt('first', 1, 'rejected_repairable', [regression, advisory]);
    project({ attempts: [startAttempt(), first] });
    const text = await read((await compose()).input);
    const call = vi.mocked(changeSince).mock.calls.at(-1)!;
    expect(call[1]).toBe(h('base-tree'));
    expect(call[5]).toBe(first.before);
    expect(call[3]).toBe(join(baseDirectory(), 'since-review.patch'));
    expect(text).toContain('## Since the previous review');
    expect(text).toContain('blocking findings are claims, not facts');
    expect(text).toContain('- regression in src/parse.py: Trailing input is dropped.');
    for (const hidden of ['Naming is odd', 'Overall reason', 'rejected_repairable', 'Ran pytest']) expect(text).not.toContain(hidden);
  });
  it('starts the delta at the latest review of the stage whatever it decided, and omits claims when it had no blockers', async () => {
    reviewing('third');
    const rejected = gateReceipt('first', 1, 'rejected_repairable', [regression]);
    const accepted = { ...gateReceipt('second', 1, 'accepted', [advisory]), answer: review('accepted', [advisory], { criterion: { status: 'pass', evidence: 'ok' } }) };
    project({ attempts: [startAttempt(), rejected, accepted] });
    const text = await read((await compose()).input);
    expect(vi.mocked(changeSince).mock.calls.at(-1)![5]).toBe(accepted.before);
    expect(text).toContain('## Since the previous review');
    expect(text).not.toContain('blocking findings follow');
  });
  it('names an external output the repair returned to its setup bytes in the delta, though the change from the base shows nothing', async () => {
    reviewing('second');
    project({ attempts: [startAttempt(), gateReceipt('first', 1, 'rejected_repairable', [regression])] });
    const baseline = vi.mocked(changeSince).getMockImplementation()!;
    vi.mocked(changeSince).mockImplementation(async (...args) => {
      const view = get(await baseline(...args));
      return { ok: true, value: args[5] ? { ...view, otherRoots: ['/out/report.txt'] } : view };
    });
    const text = await read((await compose()).input);
    const [change, delta] = text.split('## Since the previous review');
    expect(change).not.toContain('outside the working copy');
    expect(delta).toContain('Elsewhere, these declared outputs changed too: /out/report.txt');
  });
  it('gives guidance verbatim, never to a gate', async () => {
    const content = await put('Exact guidance {unchanged}');
    const originalAddress = request.address;
    nextInvocation();
    request = { ...request, invocation: { ...request.invocation, charge: 'continuation', address: { kind: 'stage',
     ...request.address } }, guidance: [{ intent: 'intent', cursor: 0, intervention: { kind: 'guide', address: originalAddress, content } }] };
    project();
    expect(await read((await compose()).input)).toContain('## Operator guidance\n\nExact guidance {unchanged}');
    purpose('gate');
    expect(await composeInput(request, answerSchema(request.context), scope, context.configRoot, tree)).toMatchObject({ ok: false, kind: 'conflict' });
  });
  it.each(['work', 'gate'] as const)('records what a %s was supplied for settlement to bind, in the audit and never in the message', async (kind) => {
    purpose(kind);
    const check = await receipt('check', { state: 'complete', exit: 0 });
    request = { ...request, commandReview: { commands: [check], reusedCommands: [] } };
    const result = get(await runAttempt(request, context));
    const audit = JSON.parse(await read(result.audit));
    if (kind === 'work') { expect(audit.review).toBeUndefined(); return; }
    const projection = get(await readProjection(scope.journal));
    expect(JSON.parse(await read(audit.review))).toEqual(JSON.parse(JSON.stringify(gateReview(projection, [check], []))));
    expect(await read(audit.input)).not.toContain('"lineage"');
    expect(result.evidence).not.toContainEqual(audit.review);
  });
  it('refuses a missing brief without truncation', async () => {
    project();
    blobs.delete(request.brief.bytes.path);
    expect(await composeInput(request, answerSchema(request.context), scope, context.configRoot, tree)).toMatchObject({ ok: false });
  });
});
describe('one attempt', () => {
  it.each(['work', 'gate'] as const)('runs one identified %s call for both backends with exact invocation context', async (kind) => {
    for (const backend of ['codex', 'claude'] as const) {
      if (backend === 'claude')
        nextInvocation();
      purpose(kind, backend);
      request = { ...request, live: { onLive: vi.fn(), onActivity: vi.fn() } };
      const result = get(await runAttempt(request, context));
      expect(result.before).toBe(tree);
      expect(result.after).toBe(tree);
      expect(result.inputChars).toBeGreaterThan(0);
      expect(result.audit).toBeDefined();
      const supplied = vi.mocked(context.adapter.invoke).mock.calls.at(-1)![0];
      expect(supplied.role).toEqual(request.role);
      expect(supplied.live).toBe(request.live);
      expect(supplied.durationMs).toBeUndefined();
      expect(supplied.scratch).toBe(join(scope.layout.location.storeRoot, 'work', 'run', 'stages', request.stage.id, request.address.attempt,
        String(request.address.invocation)));
      expect(supplied.instruction).toContain(`Exact ${kind} purpose prompt`);
      expect(supplied.preferences).toEqual(get(await providerSettings(request.role, context.privateEnvironment)));
    }
    expect(context.adapter.invoke).toHaveBeenCalledTimes(2);
  });
  it.each(['delivered', 'blocked', 'environment_gap'])('valid work status %s stays typed rather than prose-classified', async (status) => {
    await backendReply({}, workAnswer(status));
    const receipt = get(await runAttempt(request, context));
    expect(receipt.ending).toBe('delivered');
    expect(receipt.answer).toEqual(workAnswer(status));
  });
  it.each(['auth', 'quota', 'duration', 'cancelled', 'provider_unknown',
   'closure_unknown'] as const)('preserves %s, raw evidence and partial usage without retry', async (ending) => {
    await backendReply({ ending, ...(ending === 'closure_unknown' ? { closure: 'unknown' } : {}), resetAt: '2030-01-01T00:00:00Z' });
    const result = get(await runAttempt(request, context));
    expect(result.ending).toBe(ending);
    expect(result.usage).toMatchObject({ state: 'partial', input: 4 });
    expect(result.evidence).toHaveLength(2);
    expect(context.adapter.invoke).toHaveBeenCalledTimes(1);
  });
  it.each(['wrong-address', 'stale-plan', 'wrong-role', 'stale-context'] as const)('refuses %s before invocation', async (problem) => {
    if (problem === 'wrong-address')
      request = { ...request, address: { ...request.address, invocation: 2 } };
    if (problem === 'stale-plan')
      request = { ...request, plan: { ...request.plan, revision: 'stale' } };
    if (problem === 'wrong-role')
      request = { ...request, role: { ...request.role, model: 'substitute' } };
    if (problem === 'stale-context')
      request = { ...request, context: { ...request.context, criterionIds: ['other'] } };
    expect(await runAttempt(request, context)).toMatchObject({ ok: false, kind: 'conflict' });
    expect(context.adapter.invoke).not.toHaveBeenCalled();
  });
  it('honors an admission failure arriving during prompt preparation', async () => {
    vi.mocked(captureTree).mockImplementationOnce(async () => {
      vi.mocked(readExecution).mockReturnValue({ ok: false, kind: 'conflict', detail: 'Dispatch refused' });
      return { ok: true, value: tree };
    });
    expect(await runAttempt(request, context)).toEqual({ ok: false, kind: 'conflict', detail: 'Attempt fenced before dispatch' });
    expect(context.adapter.invoke).not.toHaveBeenCalled();
  });
  it('rejects invalid engine-owned schema context before spending a call', async () => {
    request = { ...request, context: { ...request.context, criterionIds: [] } };
    await expect(runAttempt(request, context)).rejects.toThrow('Missing criterion');
    expect(context.adapter.invoke).not.toHaveBeenCalled();
  });
  it('corrects an invalid answer after the next backend input includes the refusal and the answer', async () => {
    await backendReply({}, '{broken');
    const author = vi.mocked(context.adapter.invoke).getMockImplementation()!;
    let reason: string | undefined;
    vi.mocked(context.adapter.invoke).mockImplementation(async backend => {
      const input = await read(backend.input);
      if (reason) {
        expect(input).toContain('{broken');
        expect(input).toContain('## Your previous answer was not accepted');
      }
      if (reason && input.includes(reason)) return author(backend).then(async result => {
        if (!result.ok) return result;
        const answerBytes = await put(JSON.stringify(workAnswer()));
        const raw = JSON.parse(await read(result.value.raw));
        return {ok:true,value:{...result.value,answerBytes,raw:await put(JSON.stringify({...raw,answerBytes}))}};
      });
      return author(backend);
    });
    const refused = get(await runAttempt(request, context));
    expect(refused.ending).toBe('invalid_answer');
    expect(await read(refused.answerRef!)).toBe('{broken');
    for (const ref of refused.evidence) { const refusal=decodeRefusal(blobs.get(ref.path)!);if(refusal)reason=refusal.detail; }
    expect(reason).toContain('Answer must be valid JSON:');
    const state=get(await readProjection(scope.journal));
    vi.mocked(readProjection).mockResolvedValue({ok:true,value:{...state,attempts:[refused]}});
    request={...request,evidence:refused.evidence};
    nextInvocation();
    const corrected=get(await runAttempt(request,context));
    expect(corrected.ending).toBe('delivered');
    expect(corrected.answer).toEqual(workAnswer());
    expect(context.adapter.invoke).toHaveBeenCalledTimes(2);
  });
  it('returns invalid-answer for malformed answers with no inner correction', async () => {
    await backendReply({}, '{broken');
    expect(get(await runAttempt(request, context)).ending).toBe('invalid_answer');
    expect(context.adapter.invoke).toHaveBeenCalledTimes(1);
  });
  // Sent as raw text, as a provider does: 'DEEP' stands for 7,500 nested arrays, which no serializer here could rebuild.
  const nested = '['.repeat(7500) + ']'.repeat(7500);
  const note = { id: 'f1', paths: ['a'], reason: 'Note.', criterionIds: ['criterion'], class: 'advisory' };
  const verdict = (finding: object, patch: object = {}) => JSON.stringify({ kind: 'gate', answer: { outcome: 'accepted', reason: 'Observed.',
    criteria: { criterion: { status: 'pass', evidence: 'Observed.' } }, findings: [{ ...note, ...finding }], remainingWork: [], ...patch,
  } }).replace('"DEEP"', nested);
  it.each([
    ['a non-canonical path', { paths: ['scratch/', '../x'] }],
    ['a numeric path element', { paths: ['a', 7] }],
    ['a malformed ID', { id: '1: scratch' }],
    ['7,500 nested arrays as its reason', { reason: 'DEEP' }],
    ['an unknown extra field', { severity: 'low' }],
  ])('delivers an accepting verdict whose advisory finding has %s', async (_name, finding) => {
    purpose('gate');
    const sent = verdict(finding);
    await backendReply({}, sent);
    const receipt = get(await runAttempt(request, context));
    expect(receipt).toMatchObject({ ending: 'delivered', answer: { kind: 'gate', answer: { outcome: 'accepted' } } });
    expect(await read(receipt.answerRef!)).toBe(sent);
  });
  it.each([
    ['outcome', {}, { outcome: 'approved' }],
    ['criterion status', {}, { criteria: { criterion: { status: 'ok', evidence: 'Observed.' } } }],
    ['finding class', { class: 'DEEP' }, {}],
    ['findings list', {}, { findings: 'DEEP' }],
  ])('ends invalid_answer on a malformed %s', async (_name, finding, patch) => {
    purpose('gate');
    await backendReply({}, verdict(finding, patch));
    const receipt = get(await runAttempt(request, context));
    expect(receipt).toMatchObject({ ending: 'invalid_answer' });
    expect(receipt.answer).toBeUndefined();
  });
  it('authenticates answer reference and request/schema binding', async () => {
    await backendReply({ answerBytes: { path: 'missing', sha256: h('missing') } });
    expect(await runAttempt(request, context)).toMatchObject({ ok: false, kind: 'conflict' });
    nextInvocation();
    await backendReply({ raw: await put(JSON.stringify({ attempt: { ...request.address, invocation: 9 } })) });
    expect(await runAttempt(request, context)).toMatchObject({ ok: false, kind: 'conflict' });
    nextInvocation();
    await backendReply({});
    const invoke=vi.mocked(context.adapter.invoke).getMockImplementation()!;
    vi.mocked(context.adapter.invoke).mockImplementation(async backend=>{
      const reply=await invoke(backend);
      if(reply.ok)blobs.set(reply.value.raw.path,encoder.encode('substituted native carrier'));
      return reply;
    });
    expect(await runAttempt(request, context)).toMatchObject({ ok: false, kind: 'unavailable' });
  });
  it('records changed gate trees for settlement and preserves unknown descendant closure', async () => {
    purpose('gate');
    await backendReply({}, { kind: 'gate', answer: { outcome: 'accepted', reason: 'Review', criteria: { criterion: { status: 'pass', evidence: 'Measured' } }, findings: [], remainingWork: [] } });
    vi.mocked(captureTree).mockResolvedValueOnce({ ok: true, value: tree }).mockResolvedValueOnce({ ok: true, value: h('mutated') });
    const measured = get(await runAttempt(request, context));
    expect(measured.before).not.toBe(measured.after);
    expect(measured.ending).toBe('delivered'); // Settlement alone owns non-author tree admission.
    nextInvocation();
    await backendReply({ closure: 'unknown' });
    expect(get(await runAttempt(request, context)).ending).toBe('closure_unknown');
  });
  it('binds supplied guidance to admission and records its intent id', async () => {
    const intervention = { kind: 'guide' as const, address: request.address, content: await put('guidance') };
    request = { ...request, invocation: { ...request.invocation, charge: 'continuation', address: { kind: 'stage',
     ...request.address } }, guidance: [{ intent: 'intent', cursor: 3, intervention }] };
    expect(await runAttempt(request, context)).toMatchObject({ ok: false, kind: 'conflict' });
    const admitted = get(readExecution(scope.journal, request.invocation));
    vi.mocked(readExecution).mockReturnValue({ ok: true, value: { ...admitted, guidance: [
      { kind: 'guide', id: 'intent', run: 'run', expectedCursor: 3, intervention,
        unit: { run: 'run', authority: 'synthetic-run', runtime: scope.brief.bytes } },
    ] } });
    const receipt = get(await runAttempt(request, context));
    expect(receipt.guidance).toEqual(['intent']);
    expect(context.adapter.invoke).toHaveBeenCalledTimes(1);
  });
});
describe('commands', () => {
  const commandContext = (): CommandContext => ({ scope, writer, process: ports, abort: context.abort });
  async function reserve(kind: 'setup' | 'stage' | 'final' = 'stage'): Promise<CommandRequest> {
    const command = scope.brief.declaration.commands[0], key = get(await identifyCommand(command, scope));
    reservation = { state: 'reserved', identity: 'reservation', key, invocation: { charge: 'command',
        address: kind === 'stage' ? { kind, ...request.address } : { kind, run: 'run' } } };
    event({ type: 'command_reserved', reservation });
    return { command, key, reservation };
  }
  it.each(['tree', 'argv', 'env', 'inputs', 'context'] as const)('changes identity when %s changes independently', async (dimension) => {
    const originalCommand = scope.brief.declaration.commands[0];
    const original = get(await identifyCommand(originalCommand, scope));
    let command = originalCommand;
    if (dimension === 'tree')
      tree = h('changed');
    if (dimension === 'context')
      scope = { ...scope, layout: { ...scope.layout, project: join(root, 'other-project') } };
    if (dimension === 'argv')
      command = { ...command, argv: ['different-program'] };
    if (dimension === 'env')
      command = { ...command, env: { A: 'changed' } };
    if (dimension === 'inputs') {
      inputRefs = [await put('changed-input')];
      command = { ...command, inputs: ['input'] };
      scope = { ...scope, brief: { ...scope.brief, declaration: { ...scope.brief.declaration, inputs: [{ id: 'input', path: 'input',
       kind: 'file', frozen: false }] } } };
    }
    scope = { ...scope, brief: { ...scope.brief, declaration: { ...scope.brief.declaration, commands: [command] } } };
    expect(get(await identifyCommand(command, scope))).not.toEqual(original);
    expect(launchInvocation).not.toHaveBeenCalled();
  });
  it('runs declared commands with exactly the authority environment', async () => {
    get(await runDeclaredCommand(await reserve(), commandContext()));
    expect(vi.mocked(launchInvocation).mock.calls[0][0].env).toEqual({ ...request.brief.declaration.commands[0].env,
     TMPDIR: expect.stringMatching(/commands\/check\/exec_[^/]+$/) });
  });
  it('canonicalizes declaration environment key ordering', async () => {
    const original = get(await identifyCommand(scope.brief.declaration.commands[0], scope));
    const reordered = { ...scope.brief.declaration.commands[0], env: { A: '1', B: '2' } };
    expect(get(await identifyCommand(reordered, scope, original.execution))).toEqual(original);
  });
  it.each(['stage'] as const)('uses the same exact runner at %s site and refreshed commit cursor', async (kind) => {
    const req = await reserve(kind);
    vi.mocked(launchInvocation).mockImplementationOnce(async () => { event({ type: 'ownership', owner: writer.owner, state: 'dead' });
     return { ok: true, value: processReceipt }; });
    const result = get(await runDeclaredCommand(req, commandContext()));
    expect(result.execution).toEqual({ state: 'complete', exit: 0 });
    expect(result.stdout).toEqual(processReceipt.stdout);
    expect(result.stderr).toEqual(processReceipt.stderr);
    expect(result.spent).toEqual({ durationMs: 7 });
    expect(vi.mocked(launchInvocation).mock.calls[0][0]).toMatchObject({ argv: req.command.argv, env: req.command.env, durationMs: 500 });
    expect(vi.mocked(commitCommand).mock.calls[0][1]).toBeNull();
  });
  it.each([0, 7])('reuses committed exit %s after one launch, with no base run', async exit => {
    processReceipt = { ...processReceipt, exit };
    const req = await reserve();
    const original = get(await runDeclaredCommand(req, commandContext()));
    expect(original.execution).toEqual({ state: 'complete', exit });
    expect(get(await runDeclaredCommand(req, commandContext()))).toEqual(original);
    expect(launchInvocation).toHaveBeenCalledTimes(1);
    expect(original).not.toHaveProperty('base');
  });
  it('reuses a committed unfinished receipt and refuses uncertain/mismatched reservations', async () => {
    processReceipt = { ...processReceipt, state: 'closure_unknown', exit: null };
    const req = await reserve();
    const receipt = get(await runDeclaredCommand(req, commandContext()));
    expect(receipt.execution.state).toBe('unfinished');
    expect(get(await runDeclaredCommand({ ...req, reservation: reservation! }, commandContext()))).toEqual(receipt);
    reservation = { ...req.reservation, state: 'uncertain' };
    expect(await runDeclaredCommand({ ...req, reservation }, commandContext())).toMatchObject({ ok: false, kind: 'unknown' });
    expect(await runDeclaredCommand({ ...req, reservation: { ...req.reservation, identity: 'forged' } },
     commandContext())).toMatchObject({ ok: false, kind: 'conflict' });
    expect(launchInvocation).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ state: 'closure_unknown', exit: null }, 'closure_unknown'],
    // Nothing the engine does ends a command at its limit, so a signal is always somebody else's, however long it ran.
    [{ signal: 'SIGTERM', exit: null, durationMs: 90_000 }, 'signalled'],
    [{ terminationCause: 'duration', signal: null, exit: null, durationMs: 1 }, 'duration'],
    [{ state: 'not_started', exit: null }, 'preparation_failed'],
  ] as const)('records direct unfinished/not-started facts %j', async (change, reason) => {
    processReceipt = { ...processReceipt, ...change };
    const req = await reserve();
    expect(get(await runDeclaredCommand(req, commandContext())).execution).toMatchObject({ reason });
  });
  // A declared output that keeps changing while the tree is read cannot be pinned. That is the command's result: its receipt is committed
  // with what the process did, no after-tree, and the capture's refusal as given, instead of the run failing without a receipt.
  it('commits a receipt whose outputs changed while the tree was read, instead of failing the run', async () => {
    const req = await reserve();
    const detail = 'Content changed during Git capture: /out/file';
    vi.mocked(captureGeneration).mockImplementationOnce(async () => ({ ok: true, value: { path: 'evidence/' + tree, sha256: tree } }))
      .mockImplementationOnce(async () => ({ ok: false, kind: 'output_changed', detail }));
    const receipt = get(await runDeclaredCommand(req, commandContext()));
    expect(receipt).toMatchObject({ execution: { state: 'complete', exit: 0 }, unpinned: { detail } });
    expect(receipt).not.toHaveProperty('after');
    expect(receipt).not.toHaveProperty('delta');
    expect(vi.mocked(commitCommand).mock.calls[0][3]).toEqual(receipt);
  });
  // Only that one fact is the command's. A fault of the store or of the delta is a failure of the run, with no receipt, as before.
  // `conflict` is also what the evidence store's record operations return ("Record operation epoch changed"): without the capture's own
  // `output_changed` it is the run's failure, and so is a conflict from an undeclared change under the project.
  it.each([['capture', 'unavailable'], ['capture', 'invalid'], ['capture', 'conflict'], ['delta', 'conflict'], ['delta', 'unavailable']] as const)(
    'a %s failure of kind %s is a failure of the run, not a command result', async (step, kind) => {
    const req = await reserve();
    const failure = { ok: false as const, kind, detail: 'evidence store unavailable' };
    if (step === 'capture') vi.mocked(captureGeneration).mockImplementationOnce(async () => ({ ok: true, value: { path: 'evidence/' + tree, sha256: tree } }))
      .mockImplementationOnce(async () => failure);
    else vi.mocked(contentDelta).mockImplementationOnce(async () => failure);
    expect(await runDeclaredCommand(req, commandContext())).toEqual(failure);
    expect(commitCommand).not.toHaveBeenCalled();
  });
  it('records the reservation limit once through the required process recorder', async () => {
    const context = commandContext();
    const record = vi.spyOn(context.process, 'recordProcess').mockResolvedValue({ ok: true, value: 7 });
    const req = await reserve();
    await runDeclaredCommand(req, context);
    const io = vi.mocked(launchInvocation).mock.calls[0][3];
    expect(await io!.onLimit!()).toEqual({ ok: true, value: 7 });
    expect(await io!.onLimit!()).toEqual({ ok: true, value: 7 });
    expect(record).toHaveBeenCalledExactlyOnceWith({ type: 'command_limit', key: req.key });
  });
  it('retains cancellation instead of a fabricated command exit', async () => {
    const controller = new AbortController();
    controller.abort();
    context = { ...context, abort: controller.signal };
    processReceipt = { ...processReceipt, exit: null, terminationCause: 'cancelled' };
    const req = await reserve();
    expect(get(await runDeclaredCommand(req, commandContext())).execution).toEqual({ state: 'unfinished', reason: 'cancelled' });
  });
  it('a later caller abort cannot rewrite an observed native exit', async () => {
    const controller = new AbortController(); controller.abort();
    context = { ...context, abort: controller.signal };
    expect(get(await runDeclaredCommand(await reserve(), commandContext())).execution).toEqual({ state: 'complete', exit: 0 });
  });
  it('records preparation failure without spawning', async () => {
    const req = await reserve();
    vi.mocked(launchInvocation).mockResolvedValue({ ok: false, kind: 'unavailable', detail: 'unsupported' });
    const refusal = { ok: false, kind: 'unavailable', detail: 'unsupported' };
    expect(await runDeclaredCommand(req, commandContext())).toEqual(refusal);
    const result = vi.mocked(commitCommand).mock.calls.at(-1)![3];
    expect(result.execution).toEqual({ state: 'not_started', reason: 'preparation_failed' });
    expect(await read(result.stdout)).toBe('');
    expect(JSON.parse(await read(result.stderr))).toEqual({ refusal });
    expect(launchInvocation).toHaveBeenCalledTimes(1);
  });
  it('retains command effects without a whole-tree purity predicate', async () => {
    const req = await reserve();
    vi.mocked(launchInvocation).mockImplementationOnce(async () => { tree = h('command-generated-output'); return { ok: true,
     value: processReceipt }; });
    const result = get(await runDeclaredCommand(req, commandContext()));
    expect(result.before).not.toBe(result.after);
    expect(result).not.toHaveProperty("sourceBound");
  });
  it('preserves uncertain commit/evidence outcomes without retry', async () => {
    const req = await reserve();
    vi.mocked(commitCommand).mockResolvedValue({ ok: false, kind: 'unknown', detail: 'uncertain commit' });
    expect(await runDeclaredCommand(req, commandContext())).toEqual({ ok: false, kind: 'unknown', detail: 'uncertain commit' });
    expect(launchInvocation).toHaveBeenCalledTimes(1);
  });
});
it.each(['conflict', 'unknown', 'unavailable'] as const)('honors reader %s before an attempt or command launch', async kind => {
  const failure = { ok: false as const, kind, detail: 'Admission refused' };
  vi.mocked(readExecution).mockReturnValue(failure);
  expect(await runAttempt(request, context)).toEqual(kind === 'unavailable' ? failure
    : { ok: false, kind: 'conflict', detail: 'Unpaid, stale, settled or fenced attempt' });
  const command = scope.brief.declaration.commands[0], key = get(await identifyCommand(command, scope));
  reservation = { state: 'reserved', identity: 'reservation', key,
    invocation: { charge: 'command', address: { kind: 'setup', run: 'run' } } };
  expect(await runDeclaredCommand({ command, key, reservation }, { scope, writer, process: ports, abort: context.abort }))
    .toEqual(kind === 'conflict' ? { ...failure, detail: 'Command execution fenced' } : failure);
  expect(readExecution).toHaveBeenLastCalledWith(scope.journal, reservation.invocation);
  expect(context.adapter.invoke).not.toHaveBeenCalled();
  expect(launchInvocation).not.toHaveBeenCalled();
});
it('does not treat unknown evidence persistence as an attempt receipt', async () => {
  const savedPut = vi.mocked(putEvidence).getMockImplementation()!;
  vi.mocked(putEvidence).mockImplementation(async (journal, bytes) => {
    let audit: Record<string, unknown> = {};
    try { audit = JSON.parse(decoder.decode(bytes)); } catch { /* the Markdown user message is not JSON */ }
    if (['address','invocation','before','after','input','raw','closure'].every(key => Object.hasOwn(audit,key)))
      return { ok: false, kind: 'unknown', detail: 'audit persistence unknown' };
    return savedPut(journal, bytes);
  });
  expect(await runAttempt(request, context)).toEqual({ ok: false, kind: 'unknown', detail: 'audit persistence unknown' });
  expect(context.adapter.invoke).toHaveBeenCalledTimes(1);
});
it('retains changed external input context without a purity verdict', async () => {
  const original = scope.brief.declaration.commands[0];
  const command = { ...original, inputs: ['external'] };
  scope = { ...scope, brief: { ...scope.brief, declaration: { ...scope.brief.declaration,
        inputs: [{ id: 'external', path: join(root, 'external'), kind: 'file', frozen: false }], commands: [command] } } };
  inputRefs = [await put('original input')];
  const key = get(await identifyCommand(command, scope));
  reservation = { state: 'reserved', identity: 'reservation', key, invocation: { charge: 'command', address: { kind: 'final', run: 'run' } } };
  event({ type: 'command_reserved', reservation });
  vi.mocked(launchInvocation).mockImplementationOnce(async () => { inputRefs = [await put('changed input')]; return { ok: true,
   value: processReceipt }; });
  const result = get(await runDeclaredCommand({ command, key, reservation }, { scope, writer, process: ports, abort: context.abort }));
  expect(result.before).toBe(result.after);
  expect(result).not.toHaveProperty("sourceBound");
});
it.each(['schema', 'answer'] as const)('refuses substituted %s carrier provenance', async (carrier) => {
  vi.mocked(context.adapter.invoke).mockImplementation(async (backend) => {
    const answerBytes = await put(JSON.stringify(workAnswer())), schema = await put(carrier === 'schema' ? '{}' : JSON.stringify(backend.schema));
    const raw = await put(JSON.stringify({ attempt: backend.attempt, role: backend.role, input: backend.input, schema, answerBytes }));
    if (carrier === 'answer')
      blobs.delete(answerBytes.path);
    return { ok: true, value: { raw, answerBytes, ending: 'delivered', closure: 'dead', usage: { state: 'unknown', raw: [] }, exit: 0,
     signal: null } };
  });
  expect(await runAttempt(request, context)).toMatchObject({ ok: false, kind: carrier === 'schema' ? 'conflict' : 'unavailable' });
});
it('refuses changed command identity before starting an already reserved command', async () => {
  const command = scope.brief.declaration.commands[0], key = get(await identifyCommand(command, scope));
  reservation = { state: 'reserved', identity: 'reservation', key, invocation: { charge: 'command', address: { kind: 'final', run: 'run' } } };
  event({ type: 'command_reserved', reservation });
  tree = h('changed-before-start');
  expect(await runDeclaredCommand({ command, key, reservation }, { scope, writer, process: ports, abort: context.abort })).toMatchObject({
   ok: false, kind: 'conflict' });
  expect(launchInvocation).not.toHaveBeenCalled();
});
it('claims each paid invocation workspace exclusively across concurrent calls and replay', async () => {
  const replies = await Promise.all([runAttempt(request, context), runAttempt(request, context)]);
  expect(replies.filter(reply => reply.ok)).toHaveLength(1);
  expect(context.adapter.invoke).toHaveBeenCalledTimes(1);
  expect(await runAttempt(request, context)).toMatchObject({ ok: false, kind: 'conflict' });
  expect(context.adapter.invoke).toHaveBeenCalledTimes(1);
  const supplied = vi.mocked(context.adapter.invoke).mock.calls[0][0];
  expect(await read(supplied.input)).toContain(`\`${supplied.scratch}\``);
});
it('claims a command reservation workspace exclusively across concurrent execution requests', async () => {
  const command = scope.brief.declaration.commands[0], key = get(await identifyCommand(command, scope));
  reservation = { state: 'reserved', identity: 'reservation', key, invocation: { charge: 'command', address: { kind: 'final', run: 'run' } } };
  event({ type: 'command_reserved', reservation });
  const commandRequest = { command, key, reservation }, commandContext = { scope, writer, process: ports, abort: context.abort };
  const replies = await Promise.all([runDeclaredCommand(commandRequest, commandContext), runDeclaredCommand(commandRequest, commandContext)]);
  expect(replies.some(reply => reply.ok)).toBe(true);
  expect(launchInvocation).toHaveBeenCalledTimes(1);
});
it.each([
  { run: 'run', stage: 'stage', attempt: '../escape', invocation: 1 },
  { run: 'run', stage: 'stage', attempt: 'attempt', invocation: 0 },
])('refuses malformed invocation identity before resolving its workspace %j', async (address) => {
  request = { ...request, address };
  expect(await composeInput(request, answerSchema(request.context), scope, context.configRoot, tree)).toMatchObject({ ok: false, kind: 'invalid' });
});
it('refuses a noncanonical reservation identity before claiming its workspace', async () => {
  const command = scope.brief.declaration.commands[0], key = get(await identifyCommand(command, scope));
  reservation = { state: 'reserved', identity: '../escape', key, invocation: { charge: 'command', address: { kind: 'final', run: 'run' } } };
  expect(await runDeclaredCommand({ command, key, reservation }, { scope, writer, process: ports, abort: context.abort })).toMatchObject({
   ok: false, kind: 'invalid' });
  expect(launchInvocation).not.toHaveBeenCalled();
});
it.each(['work', 'gate'] as const)('retains %s scratch invocation context', async kind => {
  purpose(kind);
  context = {...context,scope};
  const scratch = join(scope.layout.location.storeRoot,'work',request.address.run,'stages',request.address.stage,
    request.address.attempt,String(request.address.invocation));
  scope.authority = {...fixtureAuthority(scope,[],context.configRoot),backend:request.role.backend,preferences:[{
    role:request.role.id,backend:request.role.backend,settings:get(await providerSettings(request.role,{}))}]};
  get(await runAttempt(request,context));
  const backend = vi.mocked(context.adapter.invoke).mock.calls[0][0];
  expect(backend.scratch).toBe(scratch);
});
it('gives each declared command private TMPDIR without ambient environment', async () => {
  const command = scope.brief.declaration.commands[0], key = get(await identifyCommand(command, scope));
  reservation = { state: 'reserved', identity: 'scratch-command', key, invocation: { charge: 'command', address: { kind: 'final', run: 'run' } } };
  event({ type: 'command_reserved', reservation });
  get(await runDeclaredCommand({ command, key, reservation }, { scope, writer, process: ports, abort: context.abort }));
  const program = vi.mocked(launchInvocation).mock.calls[0][0];
  const scratch = program.env.TMPDIR;
  expect(dirname(scratch)).toBe(join(scope.layout.location.storeRoot, 'work', 'run', 'commands', 'check'));
  expect(program.env).toEqual({ ...command.env, TMPDIR: scratch });
});
it('runs distinct tree keys with independent default TMPDIR and separate invocation claims', async () => {
  const command = scope.brief.declaration.commands[0];
  const run = async () => {
    const key = get(await identifyCommand(command, scope));
    reservation = { state: 'reserved', identity: command.id, key, invocation: { charge: 'command', address: { kind: 'final', run: 'run' } } };
    event({ type: 'command_reserved', reservation });
    return get(await runDeclaredCommand({ command, key, reservation }, { scope, writer, process: ports, abort: context.abort }));
  };
  expect((await run()).execution).toEqual({ state: 'complete', exit: 0 });
  tree = h('new tree after author work');
  expect((await run()).execution).toEqual({ state: 'complete', exit: 0 });
  const calls = vi.mocked(launchInvocation).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[0][0].env.TMPDIR).not.toBe(calls[1][0].env.TMPDIR);
});
vi.mock('../dist-rewrite/records/evidence.js', async () => ({ ...await vi.importActual('../dist-rewrite/records/evidence.js'),
 putEvidence: vi.fn(), readEvidence: vi.fn(), validateRecordRef: vi.fn() }));
