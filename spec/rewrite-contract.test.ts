import {displayedStageState,currentStatus,claudeRequester} from '../rewrite-src/contract/status.mjs';
import {wireStatus} from './fixtures/rewrite-status.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { stringify } from 'yaml';
import { parseBrief, pathSchema, declaredPathSchema } from '../dist-rewrite/contract/brief.js';
import { parsePlan } from '../dist-rewrite/contract/plan.js';
import { answerSchema, type AnswerContext } from '../dist-rewrite/contract/answers.js';
import { parseLaunch, parseSetupRequest, parseSetupEvidence, parseRunRef, parseRunObservation, parseIntervention, parseControlIntent,
 parseOperation, parsePublicRunStatus, parseRunStatusFile, parseRuntime } from '../dist-rewrite/contract/runtime.js';
function declaration() {
  return {
    criteria: [{ id: 'c1', text: 'Deliver independently reviewed evidence.' }],
    inputs: [{ id: 'data', path: 'data/input.txt', kind: 'file', frozen: true, sha256: 'a'.repeat(64) }],
    outputs: [{ path: 'report.md', kind: 'file', existing: 'create' }],
    commands: [{ id: 'check', argv: ['node', 'check.js'], env: {}, inputs: ['data'], required: true }],
    results: [{ id: 'delivered', text: 'The declared deliverable is complete.' }],
    allowBlocked: false,
  };
}
function brief(value: unknown = declaration(), body = '# Goal\nKeep this exact text.\n') {
  return new TextEncoder().encode(`---\n${JSON.stringify(value)}\n---\n${body}`);
}
const planContext = { commandIds: ['check'], checkpointIds: ['safe'], roleIds: ['author', 'reviewer'] };
function plan() {
  return { stages: [
      { id: 'work', role: 'author', purpose: 'work', after: [], instruction: 'Produce the deliverable.', },
      { id: 'review', role: 'reviewer', purpose: 'gate', after: ['work'], commands: ['check'], repair: { stage: 'work', returnsTo: 'review' } },
    ] };
}
const gateContext: AnswerContext = {
  ...planContext, purpose: 'gate', criterionIds: ['c1'], resultIds: ['delivered'],
  allowBlocked: false, final: true, revision: 'revision_a',
};
function gate() {
  return { kind: 'gate', answer: {
      outcome: 'accepted', reason: 'The evidence satisfies the brief.',
      criteria: { c1: { status: 'pass', evidence: 'Observed independently.' } },
      findings: [], remainingWork: [], result: 'delivered',
    } };
}
it.each([
  [undefined,true], [['src/file.ts','data','tests/'],true],
  [[],false], [[''],false], [['/absolute'],false], [['../escape'],false], [['a/../b'],false],
  [['./file'],false], [['a//b'],false], [['a//'],false], [['a\\b'],false], [['a\nfile'],false],
] as const)('command dependsOn admission: %j', (dependsOn, accepted) => {
  const value = declaration();
  if (dependsOn !== undefined) Object.assign(value.commands[0],{dependsOn});
  const parsed = parseBrief(brief(value));
  expect(parsed.ok).toBe(accepted);
  if (parsed.ok) expect(parsed.value.commands[0].dependsOn).toEqual(dependsOn === undefined ? undefined : ['src/file.ts','data','tests']);
});

it('literal paths: glob characters and colon are ordinary characters in every declared position', () => {
  const paths = ['app/[id]/page.tsx', 'docs/2026-11-21T10:00.md', 'a?b*c/{d}/e', '/abs/[x]/y'];
  for (const path of paths) {
    const value = declaration();
    Object.assign(value, { inputs: [{ ...value.inputs[0], path }], outputs: [{ ...value.outputs[0], path }] });
    expect(parseBrief(brief(value)), path).toMatchObject({ ok: true, value: { inputs: [{ path }], outputs: [{ path }] } });
  }
  const value = declaration();
  Object.assign(value.commands[0], { dependsOn: ['app/[id]', 'src/*'] });
  expect(parseBrief(brief(value)).ok).toBe(true);
});
it('a BOM or CRLF line endings change nothing about the declaration or the body bytes', () => {
  const lf = parseBrief(brief());
  expect(lf.ok).toBe(true);
  const text = new TextDecoder().decode(brief());
  const crlf = new TextEncoder().encode(text.replaceAll('\n', '\r\n'));
  const bom = (bytes: Uint8Array) => Uint8Array.from([0xef, 0xbb, 0xbf, ...bytes]);
  for (const bytes of [crlf, bom(brief()), bom(crlf)]) {
    const parsed = parseBrief(bytes);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && lf.ok) expect({ ...parsed.value, body: '' }).toEqual({ ...lf.value, body: '' });
  }
  expect(parseBrief(crlf)).toMatchObject({ ok: true, value: { body: '# Goal\r\nKeep this exact text.\r\n' } });
  // YAML frontmatter on its last line before the delimiter is the case a bare carriage return used to break.
  const yaml = '---\r\ncriteria:\r\n  - {id: c1, text: x}\r\ninputs: []\r\noutputs: []\r\ncommands: []\r\nresults: []\r\nallowBlocked: false\r\n---\r\nbody';
  expect(parseBrief(new TextEncoder().encode(yaml)).ok).toBe(true);
  expect(parseBrief(bom(new TextEncoder().encode(yaml))).ok).toBe(true);
});

describe('rewrite contract: exact brief declaration', () => {
  it.each(['branches', 'roundDurationMs', 'runDurationMs'])('refuses invalid %s at brief admission', field => {
    for (const value of [0, -1, 1.5, '2']) {
      const parsed = parseBrief(brief({...declaration(), [field]:value}));
      expect(parsed).toMatchObject({ok:false, detail:expect.stringContaining('Expected a positive integer')});
      if (!parsed.ok) expect(parsed.detail).toContain(field);
    }
  });
  it('admits one score on a required command and refuses other score declarations', () => {
    const value = declaration();
    const scored = {...value.commands[0], score:{direction:'min'}};
    expect(parseBrief(brief({...value, commands:[scored]}))).toMatchObject({ok:true, value:{commands:[scored]}});
    expect(parseBrief(brief({...value, commands:[scored, {...scored,id:'second'}]}))).toMatchObject({
      ok:false, detail:expect.stringContaining('Only one command can declare score'),
    });
    expect(parseBrief(brief({...value, commands:[{...scored,required:false}]}))).toMatchObject({
      ok:false, detail:expect.stringContaining('Only a required command can declare score'),
    });
  });
  it('takes the continuation decision from a Boolean on each declared result', () => {
    const authored = declaration();
    const result = authored.results[0];
    expect(parseBrief(brief({ ...authored, results: [{ ...result, continue: true }] }))).toMatchObject({
      ok: true, value: { results: [{ ...result, continue: true }] },
    });
    expect(parseBrief(brief({ ...authored, results: [{ ...result, continue: 'true' }] })).ok).toBe(false);
  });
  it('preserves body bytes as text without interpreting prose', () => {
    const body = '\nRejected repairable is a quoted phrase.\r\nDo not derive an outcome from it.\n';
    const parsed = parseBrief(brief(declaration(), body));
    expect(parsed).toMatchObject({ ok: true, value: { ...declaration(), body } });
  });
  it.each([
    ['missing metadata', new TextEncoder().encode('# Goal\nOnly prose.')],
    ['unclosed metadata', new TextEncoder().encode('---\ncriteria: []\n')],
    ['invalid UTF-8', new Uint8Array([0xff])],
    ['duplicate YAML key', new TextEncoder().encode(`---\n${stringify(declaration())}allowBlocked: true\n---\n`)],
    ['duplicate JSON key', new TextEncoder().encode(`---\n${JSON.stringify(declaration()).replace('"allowBlocked":false',
     '"allowBlocked":false,"allowBlocked":true')}\n---\n`)],
    ['duplicate nested key', new TextEncoder().encode(`---\n${JSON.stringify(declaration()).replace('"frozen":true',
     '"frozen":true,"frozen":false')}\n---\n`)],
  ])('refuses %s', (_name, bytes) => {
    expect(parseBrief(bytes).ok).toBe(false);
  });
  it.each([
    ['unknown metadata', { ...declaration(), surprise: true }],
    ['unknown nested criterion field', { ...declaration(), criteria: [{ id: 'c1', text: 'Evidence', optional: true }] }],
    ['duplicate criterion identity', { ...declaration(), criteria: [...declaration().criteria, ...declaration().criteria] }],
    ['duplicate input identity', { ...declaration(), inputs: [...declaration().inputs, ...declaration().inputs] }],
    ['duplicate command identity', { ...declaration(), commands: [...declaration().commands, ...declaration().commands] }],
    ['duplicate result identity', { ...declaration(), results: [...declaration().results, ...declaration().results] }],
    ['undeclared command input', { ...declaration(), commands: [{ ...declaration().commands[0], inputs: ['missing'] }] }],
    ['missing required flag', { ...declaration(), commands: [{ id: 'check', argv: ['node'], env: {}, inputs: [] }] }],
    ['empty command argv', { ...declaration(), commands: [{ ...declaration().commands[0], argv: [] }] }],
    ['invalid hash', { ...declaration(), inputs: [{ ...declaration().inputs[0], sha256: 'not-a-hash' }] }],
    ['empty criteria', { ...declaration(), criteria: [] }],
  ])('refuses %s', (_name, value) => {
    expect(parseBrief(brief(value)).ok).toBe(false);
  });
  it.each([
    ['parent traversal', '../escape'], ['absolute traversal', '/external/../escape'],
    ['dot component', 'docs/./report.md'], ['empty component', 'docs//report.md'],
    ['backslash', 'docs\\report.md'], ['empty', ''],
  ])('refuses %s declaration paths', (_name, path) => {
    expect(pathSchema.safeParse(path).success).toBe(false);
    expect(declaredPathSchema.safeParse(path).success).toBe(false);
  });
  const forbidden = ['\\', ...Array.from({ length: 32 }, (_, index) => String.fromCodePoint(index)), '\u007f'];
  it.each(forbidden.map(character => [character.codePointAt(0)!,
   character] as const))('refuses forbidden code point %i in every path position, including after line separators', (_point, character) => {
    for (const path of [character + 'ab', 'a' + character + 'b', 'ab' + character,
      'a\u2028' + character + 'b', 'a\u2029b' + character]) {
      expect(pathSchema.safeParse(path).success, JSON.stringify(path)).toBe(false);
      for (const declared of [path, '/root/' + path]) {
        expect(declaredPathSchema.safeParse(declared).success).toBe(false);
      }
    }
  });
  it.each(['a\u2028\\.md', 'a\u2029b\\c'])('refuses reviewed path bypass %j', path => {
    expect(parseBrief(brief({ ...declaration(), outputs: [{ ...declaration().outputs[0], path }] })).ok).toBe(false);
  });
  it.each(['a\u2028b.md', 'a\u2029b', '文档/😀.md'])('admits literal Unicode components %j', path => {
    expect(pathSchema.safeParse(path).success).toBe(true);
  });
  it('refuses malformed declaration paths that a reviewer may still report', () => {
    for (const path of ['docs//file', 'docs/../file', 'scratch/']) {
      expect(parseBrief(brief({ ...declaration(), inputs: [{ ...declaration().inputs[0], path }] })).ok).toBe(false);
      expect(parseBrief(brief({ ...declaration(), outputs: [{ ...declaration().outputs[0], path }] })).ok).toBe(false);
    }
  });
  // Only what the engine acts on is checked; report content is only quoted back, so it cannot void the answer.
  const reported = ['dir/', '../x', 'docs//file', './a', 'a\\b', ''];
  it('admits an accepting verdict whatever spelling its findings report, verbatim', () => {
    const value = { ...gate(), answer: { ...gate().answer,
      findings: [{ id: 'f1', paths: ['data/input.txt'], reason: 'Evidence.', criterionIds: ['c1'], class: 'advisory' },
        { id: 'f2', paths: reported, reason: 'Scratch left behind.', criterionIds: [], class: 'advisory' }] } };
    expect(answerSchema(gateContext).parse(value)).toEqual({ ok: true, value });
    const work = { kind: 'work', answer: { status: 'blocked', summary: 'No device.', caveats: [], remainingWork: [],
      blocks: { criterionIds: ['c1'], paths: reported } } };
    expect(answerSchema({ ...gateContext, purpose: 'work' }).parse(work)).toEqual({ ok: true, value: work });
  });
  const note = { id: 'f1', paths: ['a'], reason: 'Note.', criterionIds: ['c1'], class: 'advisory' };
  const absent = '(not sent as text)';
  // Deep enough that any recursive read or serialization of it overflows the stack.
  const deep: unknown = JSON.parse('['.repeat(7500) + ']'.repeat(7500));
  it.each([
    ['a malformed ID', { id: '1: scratch' }, { id: '1: scratch' }],
    ['an undeclared criterion ID', { criterionIds: ['the report'] }, { criterionIds: ['the report'] }],
    ['an empty reason', { reason: '' }, { reason: '' }],
    ['a numeric path element', { paths: ['a', 7] }, { paths: [absent] }],
    ['paths that are not a list', { paths: 'dir/' }, { paths: [absent] }],
    ['a structured reason', { reason: { line: 3 } }, { reason: absent }],
    ['deeply nested fields', { id: deep, paths: deep, reason: deep, criterionIds: deep, severity: deep },
      { id: absent, paths: [absent], reason: absent, criterionIds: [absent] }],
    ['only a class', { id: undefined, paths: undefined, reason: undefined, criterionIds: undefined },
      { id: absent, paths: [absent], reason: absent, criterionIds: [absent] }],
  ])('keeps an accepting verdict whose finding has %s', (_name, sent, kept) => {
    const parsed = answerSchema(gateContext).parse({ ...gate(), answer: { ...gate().answer, findings: [{ ...note, ...sent }] } });
    expect(parsed).toEqual({ ok: true, value: { ...gate(), answer: { ...gate().answer, findings: [{ ...note, ...kept }] } } });
  });
  it('never refuses or converts the other reported content of a gate or work answer', () => {
    expect(answerSchema(gateContext).parse({ ...gate(), answer: { ...gate().answer, reason: deep, remainingWork: 'Later.',
      criteria: { c1: { status: 'pass' } } } })).toMatchObject({ ok: true, value: { answer: { reason: absent, remainingWork: [absent],
      criteria: { c1: { status: 'pass', evidence: absent } } } } });
    expect(answerSchema({ ...gateContext, purpose: 'work' }).parse({ kind: 'work', answer: { status: 'blocked', summary: 5,
      caveats: null, remainingWork: [1], blocks: 'no device' } })).toEqual({ ok: true, value: { kind: 'work', answer: { status: 'blocked',
      summary: absent, caveats: [absent], remainingWork: [absent], blocks: null } } });
  });
  it.each([
    ['unknown outcome', { outcome: 'approved' }],
    ['missing criterion verdict', { criteria: {} }],
    ['criterion without a status', { criteria: { c1: { evidence: 'Ran it.' } } }],
    ['blocking finding on acceptance', { findings: [{ ...note, class: 'regression' }] }],
    ['finding without a class', { findings: [{ ...note, class: undefined }] }],
    ['finding that is not an object', { findings: ['Scratch left behind.'] }],
    ['findings that are not a list', { findings: note }],
    ['undeclared result', { result: 'undeclared' }],
  ])('still refuses a malformed verdict: %s', (_name, patch) => {
    expect(answerSchema(gateContext).parse(gate()).ok).toBe(true);
    expect(answerSchema(gateContext).parse({ ...gate(), answer: { ...gate().answer, ...patch } }).ok).toBe(false);
  });
  it('admits explicitly declared external inputs and outputs without granting physical access', () => {
    const value = { ...declaration(),
      inputs: [{ ...declaration().inputs[0], path: '/inputs/data.txt' }],
      outputs: [{ ...declaration().outputs[0], path: '/outputs/report.md' }],
    };
    expect(parseBrief(brief(value)).ok).toBe(true);
  });

});
describe('rewrite contract: configured graph identities', () => {
  it('refuses an id outside the context and names it, listing the admissible ids', () => {
    const stage = (patch: object) => ({ stages: [{ ...plan().stages[0], ...patch }, plan().stages[1]] });
    for (const [patch, kind, ids] of [[{ role: 'missing' }, 'role', 'author, reviewer'],
      [{ commands: ['missing'] }, 'command', 'check']] as const) {
      const refused = parsePlan(stage(patch), planContext);
      expect(refused).toMatchObject({ ok: false, detail: expect.stringContaining(`Unknown ${kind} id missing; admissible ${kind} ids: ${ids}`) });
    }
    expect(parsePlan(stage({ role: 'missing' }), { ...planContext, roleIds: [] })).toMatchObject({ ok: false, detail: expect.stringContaining('admissible role ids: none') });
  });
});
it('a gate carries no instruction', () => {
  expect(parsePlan({ stages: [plan().stages[0], { ...plan().stages[1], instruction: 'Invalid gate instruction' }] }, planContext).ok).toBe(false);
});
it('declares decomposition with one optional boolean brief field', () => {
  expect(parseBrief(brief()).ok && (parseBrief(brief()) as any).value.decompose).toBeUndefined();
  expect(parseBrief(brief({ ...declaration(), decompose: true }))).toMatchObject({ ok: true, value: { decompose: true } });
  expect(parseBrief(brief({ ...declaration(), decompose: false }))).toMatchObject({ ok: true, value: { decompose: false } });
  expect(parseBrief(brief({ ...declaration(), decompose: 'yes' })).ok).toBe(false);
});
describe('rewrite contract: executable graph and repair references', () => {
  it('admits ordinary work and an independent gate with an explicit repair return', () => {
    expect(parsePlan(plan(), planContext)).toMatchObject({ ok: true, value: plan() });
  });
  const badPlans: [
    string,
    unknown
  ][] = [
    ['missing work instruction', {stages:[{id:'work',role:'author',purpose:'work',after:[]}]}],
    ['duplicate stage identity', { stages: [plan().stages[0], plan().stages[0]] }],
    ['missing dependency', { stages: [{ ...plan().stages[0], after: ['missing'] }] }],
    ['duplicate dependency', { stages: [plan().stages[0], { ...plan().stages[1], after: ['work', 'work'] }] }],
    ['dependency cycle', { stages: [{ ...plan().stages[0], after: ['review'] }, plan().stages[1]] }],
    ['unknown role', { stages: [{ ...plan().stages[0], role: 'undeclared' }] }],
    ['unknown command', { stages: [plan().stages[0], { ...plan().stages[1], commands: ['undeclared'] }] }],
    ['duplicate command', { stages: [plan().stages[0], { ...plan().stages[1], commands: ['check', 'check'] }] }],
    ['unknown checkpoint base', { stages: [{ ...plan().stages[0], baseCheckpoint: 'undeclared' }] }],
    ['missing repair target', { stages: [plan().stages[0], { ...plan().stages[1], repair: { stage: 'missing', returnsTo: 'review' } }] }],
    ['gate repair target', { stages: [plan().stages[0], { ...plan().stages[1], repair: { stage: 'review', returnsTo: 'review' } }] }],
    ['wrong repair return', { stages: [plan().stages[0], { ...plan().stages[1], repair: { stage: 'work', returnsTo: 'work' } }] }],
    ['repair depends on rejecting gate', { stages: [plan().stages[0], { ...plan().stages[1], repair: { stage: 'repair',
     returnsTo: 'review' } }, { ...plan().stages[0], id: 'repair', after: ['review'] }] }],
    ['retired purpose', { stages: [{ ...plan().stages[0], purpose: 'choose' }] }],
    ['planner artifact grammar', { stages: [{ ...plan().stages[0], products: [] }] }],
    ['unknown plan field', { ...plan(), products: [] }],
  ];
  it.each(badPlans)('refuses %s', (_name, value) => {
    expect(parsePlan(value, planContext).ok).toBe(false);
  });
});
describe('rewrite contract: one typed answer owner', () => {
  const pending = { status: 'not_assessed', reason: 'pending_work', evidence: 'The declared later work has not run.' };
  const blocker = { id: 'f1', class: 'criterion_unmet', paths: [], reason: 'Unmet.', criterionIds: ['c1'] };
  const failed = { status: 'fail', evidence: 'A declared criterion remains unsatisfied.' };
  const gateCases: [
    string,
    AnswerContext,
    unknown,
    boolean
  ][] = [
    ['final accepted', gateContext, gate(), true],
    ['missing criterion', gateContext, { ...gate(), answer: { ...gate().answer, criteria: {} } }, false],
    ['extra criterion', gateContext, { ...gate(), answer: { ...gate().answer, criteria: { ...gate().answer.criteria,
     extra: gate().answer.criteria.c1 } } }, false],
    ['pending intermediate', { ...gateContext, final: false }, { ...gate(), answer: { ...gate().answer, criteria: { c1: pending },
     result: undefined } }, false],
    ['pending final', gateContext, { ...gate(), answer: { ...gate().answer, criteria: { c1: pending } } }, false],
    ['failed full acceptance', gateContext, { ...gate(), answer: { ...gate().answer, criteria: { c1: failed } } }, false],
    ['unpermitted blocked acceptance', gateContext, { ...gate(), answer: { ...gate().answer, outcome: 'accepted_blocked', criteria: {
     c1: failed } } }, false],
    ['permitted blocked acceptance', { ...gateContext, allowBlocked: true }, { ...gate(), answer: { ...gate().answer,
     outcome: 'accepted_blocked' } }, true],
    ['unknown result label', gateContext, { ...gate(), answer: { ...gate().answer, result: 'undeclared' } }, false],
    ['required final result', gateContext, { ...gate(), answer: { ...gate().answer, result: undefined } }, false],
    ['intermediate result label', { ...gateContext, final: false }, gate(), false],
    ['rejected result label', gateContext, { ...gate(), answer: { ...gate().answer, outcome: 'rejected_repairable', criteria: {
     c1: failed }, findings: [blocker] } }, true],
    ['unknown outcome', gateContext, { ...gate(), answer: { ...gate().answer, outcome: 'maybe' } }, false],
    ['unknown nested answer field', gateContext, { ...gate(), answer: { ...gate().answer, effectivePass: true } }, false],
    ['unknown criterion field', gateContext, { ...gate(), answer: { ...gate().answer, criteria: { c1: { ...gate().answer.criteria.c1,
     score: 1 } } } }, false],
    ['wrong purpose envelope', { ...gateContext, purpose: 'work' }, gate(), false],
  ];
  it('refuses a repairable rejection without a blocking finding on receipt only; the wire schema is unchanged', () => {
    const value = { ...gate(), answer: { ...gate().answer, outcome: 'rejected_repairable', criteria: { c1: failed } } };
    const schema = answerSchema(gateContext);
    expect(schema.parse(value).ok).toBe(false);
    expect(z.fromJSONSchema(schema.json).safeParse(value).success).toBe(true);
  });
  it.each(gateCases)('%s', (_name, context, value, admitted) => {
    const schema = answerSchema(context);
    expect(schema.parse(value).ok).toBe(admitted);
    expect(z.fromJSONSchema(schema.json).safeParse(value).success).toBe(admitted);
  });
  const labelCases = [
    [true, ['delivered'], 'accepted', 'delivered', true],
    [true, ['delivered'], 'accepted', undefined, false],
    [true, ['delivered'], 'accepted_blocked', 'delivered', true],
    [true, ['delivered'], 'accepted_blocked', undefined, false],
    [true, ['delivered'], 'rejected_repairable', undefined, true],
    [true, ['delivered'], 'rejected_repairable', 'delivered', true],
    [true, ['delivered'], 'rejected_irreparable', undefined, true],
    [true, ['delivered'], 'rejected_irreparable', 'delivered', true],
    [false, ['delivered'], 'accepted', undefined, true],
    [false, ['delivered'], 'accepted', 'delivered', false],
    [true, [], 'accepted', undefined, true],
    [true, [], 'accepted', 'delivered', false],
    [true, ['delivered'], 'accepted', 'unknown', false],
    [true, ['delivered'], 'accepted', ['delivered'], false],
  ] as const;
  it.each(labelCases)('result grammar final=%s labels=%j outcome=%s result=%j', (final, resultIds, outcome, result, expected) => {
    const schema = answerSchema({ ...gateContext, final, resultIds: [...resultIds], allowBlocked: true });
    const value = { ...gate(), answer: { ...gate().answer, outcome, result, findings: outcome === 'rejected_repairable' ? [blocker] : [] } };
    expect(schema.parse(value).ok).toBe(expected);
    expect(z.fromJSONSchema(schema.json).safeParse(value).success).toBe(expected);
  });
  it('author evidence is admitted without treating its prose as an engine outcome', () => {
    const value = { kind: 'work', answer: { status: 'environment_gap', summary: 'accepted', caveats: [],
     remainingWork: ['Criterion needs another environment.'], blocks: { criterionIds: ['c1'], paths: ['data/input.txt'] } } };
    expect(answerSchema({ ...gateContext, purpose: 'work' }).parse(value)).toMatchObject({ ok: true, value });
  });
  it.each([
    ['duplicate criteria', { ...gateContext, criterionIds: ['c1', 'c1'] }],
    ['invalid criterion identity', { ...gateContext, criterionIds: ['criterion.with.dot'] }],
    ['duplicate command context', { ...gateContext, commandIds: ['check', 'check'] }],
  ])('refuses schema generation with %s', (_name, context) => {
    expect(() => answerSchema(context)).toThrow();
  });
});
describe('rewrite contract: strict runtime configuration', () => {
  const runtime = { roles: [{ id: 'author', description: 'Writes the deliverable.',
   backend: 'codex', model: 'declared-model', effort: 'declared-effort' }], sharedCaches: [], devices: ['/dev/null'], providerHomes: { codex: [], claude: [] } };
  it.each([
    ['declared runtime', runtime, true],
    ['retired duplicate device declaration', { ...runtime, devices: ['/dev/null', '/dev/null'] }, true],
    ['retired device value ignored', { ...runtime, devices: ['/dev/../null'] }, true],
    ['unknown runtime key', { ...runtime, daemon: true }, false],
    ['duplicate role identity', { ...runtime, roles: [...runtime.roles, ...runtime.roles] }, false],
    ['unknown role key', { ...runtime, roles: [{ ...runtime.roles[0], retry: 1 }] }, false],
    ['unknown backend', { ...runtime, roles: [{ ...runtime.roles[0], backend: 'other' }] }, false],
  ])('%s', (_name, value, admitted) => {
    expect(parseRuntime(value).ok).toBe(admitted);
  });
});
describe('rewrite contract: one pinned unit per run and addressed journal commands', () => {
  const hash = 'a'.repeat(64);
  const ref = { path: 'runtime/.pin', sha256: hash };
  const admitted = { bytes: { ...ref, path: 'brief.md' }, declaration: { ...declaration(), body: 'Goal.' },
    digest: hash };
  const role = { id: 'author', description: 'Author.', backend: 'codex', model: 'model', effort: 'effort' };
  const unit = { run: 'run_a', authority: 'synthetic-run', runtime: ref };
  const observation = { unit, state: 'unknown', owner: null, evidence: [], detail: 'Not observable.' };
  const setup = { project: 'source', target: 'project', brief: hash, inputs: [], outputs: [], nativeGrant: 'applied', commands: [] };
  const launch = { run: 'run_a', project: 'project', brief: admitted, roles: [role], runtime: ref, setup, unit };
  const intervention = { address: { run: 'run_a', stage: 'work', attempt: 'attempt_a', invocation: 1 }, kind: 'guide', content: ref };
  const intent = { id: 'intent_a', run: 'run_a', unit, expectedCursor: 0, kind: 'start' };
  const operation = { intent, state: 'acknowledged', cursor: 1, observation, evidence: [], detail: 'Appended.' };
  const status = {...wireStatus('run_a'),journalCursor:1,statusSince:0,gates:[{scope:'delivery' as const,stage:'review',attempt:'attempt_a',outcome:'rejected_repairable' as const,answer:ref,cursor:1}]};
  const parsers = [
    ['Launch', parseLaunch, launch], ['SetupRequest', parseSetupRequest, { project: 'source', target: 'project', brief: admitted, runtime: ref }],
    ['SetupEvidence', parseSetupEvidence, setup], ['RunRef', parseRunRef, unit],
    ['UnitObservation', parseRunObservation, observation], ['Intervention', parseIntervention, intervention],
    ['ControlIntent', parseControlIntent, intent], ['Operation', parseOperation, operation],
  ] as const;
  it.each(['codex', 'claude'] as const)('applies one launch backend %s to every role and retains configuration when absent', backend => {
    expect(parseLaunch({ ...launch, backend, roles: [role, { ...role, id: 'gate', backend: 'claude' }] })).toMatchObject({ ok: true,
     value: { backend, roles: [{ ...role, backend }, { ...role, id: 'gate', backend }] } });
    expect(parseLaunch(launch)).toMatchObject({ ok: true, value: { roles: [role] } });
    expect(parseLaunch({ ...launch, backend: 'other' }).ok).toBe(false);
  });
  it('a launch recorded without a backend keeps each role on its own; a stored one with a backend still applies it', () => {
    const mixed = [role, { ...role, id: 'gate', backend: 'claude' }];
    expect(parseLaunch({ ...launch, roles: mixed })).toMatchObject({ ok: true, value: { roles: mixed } });
    expect(parseLaunch({ ...launch, backend: 'claude', setup: { ...setup, backend: 'claude' }, roles: mixed })).toMatchObject({ ok: true,
     value: { roles: [{ ...role, backend: 'claude' }, mixed[1]] } });
  });
  it.each(parsers)('%s has a strict parser and refuses unknown keys', (_name, parse, value) => {
    expect(parse(value).ok).toBe(true);
    expect(parse({ ...value, surprise: true }).ok).toBe(false);
    expect(parse(null).ok).toBe(false);
  });
  it('projects current status fields from persisted metadata and refuses malformed current fields', () => {
    expect(parseRunStatusFile({ ...status, surprise: true })).toEqual({ ok: true, value: status });
    expect(parseRunStatusFile(null).ok).toBe(false);
  });
  it.each(['start', 'cancel', 'resume', 'guide', 'status'])('admits addressed %s intent', kind => {
    expect(parseControlIntent({ ...intent, kind, ...(kind === 'guide' ? { intervention } : {}) }).ok).toBe(true);
  });
  it.each(['hold'])('refuses removed %s control', kind => {
    expect(parseControlIntent({ ...intent, kind }).ok).toBe(false);
  });
  it.each(['active', 'inactive', 'failed', 'unknown'])('retains %s unit observation without inferring run acceptance', state => {
    expect(parseRunObservation({ ...observation, state })).toMatchObject({ ok: true, value: { state } });
  });
  it.each(['acknowledged', 'unknown', 'refused', 'not_confirmed_closed'])('retains %s operation result', state => {
    expect(parseOperation({ ...operation, state, cursor: state === 'acknowledged' ? 1 : null }).ok).toBe(true);
  });
  const refusals: [
    string,
    (value: unknown) => {
      ok: boolean;
    },
    unknown
  ][] = [
    ['unit runtime hash', parseRunRef, { ...unit, runtime: { ...ref, sha256: 'bad' } }],
    ['unit manager', parseRunRef, { ...unit, manager: 'daemon' }],
    ['empty authority', parseRunRef, { ...unit, authority: '' }],
    ['unknown observation', parseRunObservation, { ...observation, state: 'probably_active' }],
    ['unknown owner metadata', parseRunObservation, { ...observation, owner: { pid: 1, start: 'birth', boot: 'boot', extra: true } }],
    ['unsafe owner pid', parseRunObservation, { ...observation, owner: { pid: 0, start: 'birth', boot: 'boot' } }],
    ['setup path bypass', parseSetupEvidence, { ...setup, target: 'a\u2028\\.md' }],
    ['setup command metadata', parseSetupEvidence, { ...setup, commands: [{ command: 'check' }] }],
    ['setup nested brief', parseSetupRequest, { project: 'source', target: 'project', runtime: ref, brief: { ...admitted, extra: true } }],
    ['launch unit run', parseLaunch, { ...launch, unit: { ...unit, run: 'other' } }],
    ['launch runtime pin', parseLaunch, { ...launch, runtime: { ...ref, sha256: 'b'.repeat(64) } }],
    ['launch setup target', parseLaunch, { ...launch, setup: { ...setup, target: 'other' } }],
    ['launch setup digest', parseLaunch, { ...launch, setup: { ...setup, brief: 'b'.repeat(64) } }],
    ['launch duplicate role', parseLaunch, { ...launch, roles: [role, role] }],
    ['intervention invocation', parseIntervention, { ...intervention, address: { ...intervention.address, invocation: 0 } }],
    ['intervention authority', parseIntervention, { ...intervention, command: 'undeclared' }],
    ['intent run identity', parseControlIntent, { ...intent, run: 'other' }],
    ['guide run identity', parseControlIntent, { ...intent, kind: 'guide', intervention: { ...intervention, address: {
     ...intervention.address, run: 'other' } } }],
    ['missing guide payload', parseControlIntent, { ...intent, kind: 'guide' }],
    ['payload on cancel', parseControlIntent, { ...intent, kind: 'cancel', intervention }],
    ['negative intent cursor', parseControlIntent, { ...intent, expectedCursor: -1 }],
    ['acknowledgement without cursor', parseOperation, { ...operation, cursor: null }],
    ['negative operation cursor', parseOperation, { ...operation, cursor: -1 }],
    ['operation wrong unit', parseOperation, { ...operation, observation: { ...observation, unit: { ...unit, authority: 'other' } } }],
    ['unknown operation state', parseOperation, { ...operation, state: 'complete' }],
    ['missing status version', parseRunStatusFile, { ...status, version: undefined }],
    ['future status version', parseRunStatusFile, { ...status, version: 5 }],
    ['unknown run status', parseRunStatusFile, { ...status, status: 'maybe' }],
    ['removed stop reason', parseRunStatusFile, { ...status, stopReason: 'held' }],
    ['future gate cursor', parseRunStatusFile, { ...status, journalCursor: 0 }],
    ['duplicate gate attempt', parseRunStatusFile, { ...status, gates: [...status.gates, ...status.gates] }],
    ['gate metadata', parseRunStatusFile, { ...status, gates: [{ ...status.gates[0], score: 1 }] }],
    ['unknown gate outcome', parseRunStatusFile, { ...status, gates: [{ ...status.gates[0], outcome: 'pass' }] }],
    ['negative journal cursor', parseRunStatusFile, { ...status, journalCursor: -1 }],
    ['status entered beyond cursor', parseRunStatusFile, { ...status, statusSince: 2 }],
  ];
  it.each(refusals)('refuses %s', (_name, parse, value) => { expect(parse(value).ok).toBe(false); });
  it.each(['interrupted','unknown'])('accepts declared correction focus on %s with a valid journal lifecycle',state=>{
    const value={...status,status:state,journalStatus:'running',stopReason:null,currentStage:null,
      ...(state==='interrupted'?{interruption:{detail:'interrupted',resume:'flowcrew resume run_a'}}:{}),
      attention:{reason:'recovery_unknown',detail:'Controller unavailable',condition:null},
      host:{...status.host,activation:{state:'unknown',owner:null,checkedAt:null}}};
    expect(parseRunStatusFile(value).ok).toBe(false);
    expect(parsePublicRunStatus(value).ok).toBe(true);
    expect(parsePublicRunStatus({...value,focus:'Work'}).ok).toBe(true);
    expect(parsePublicRunStatus({...value,focus:'invalid/id'}).ok).toBe(false);
    expect(parsePublicRunStatus({...value,currentStage:'Work'}).ok).toBe(false);
  });
  it('admits setup command receipts with complete, unfinished and not-started facts', () => {
    const receipt = { key: { tree: hash, declaration: hash, inputHashes: [], context: hash }, command: 'check',
      stdout: ref, stderr: ref, before: hash, after: hash, delta: ref, spent: { durationMs: 0 } };
    for (const execution of [{ state: 'complete', exit: 7 }, { state: 'unfinished', reason: 'closure_unknown' },
      { state: 'not_started', reason: 'preparation_failed' }]) {
      expect(parseSetupEvidence({ ...setup, commands: [{ ...receipt, execution }] }).ok).toBe(true);
      expect(parseSetupEvidence({ ...setup, commands: [{ ...receipt, execution: { ...execution, extra: true } }] }).ok).toBe(false);
    }
  });
  it.each([['sess-1', 'claude:sess-1'], ['3f2a9c1e-0000-4000-8000-000000000000', 'claude:3f2a9c1e-0000-4000-8000-000000000000'],
    ['a.b_c-d', 'claude:a.b_c-d'], ['', undefined], ['.hidden', undefined], ['a/b', undefined], ['has space', undefined],
    ['a:b', undefined], ['x'.repeat(200), undefined], [undefined, undefined], [42, undefined]])(
    'a Claude session id %j forms requester %j', (session, expected) => { expect(claudeRequester(session)).toBe(expected); });
  it.each(['opaque identity with spaces', '', 'a/b', 'x'.repeat(201), 'claude:session', 42, null])(
    'launch and status share the opaque requester rule: %j', requester => {
      const accepted = typeof requester === 'string';
      expect(parseLaunch({ ...launch, requester }).ok).toBe(accepted);
      const base = wireStatus('r1', 'pending');
      const snapshot = { ...base, requester, notification: { ...base.notification, session: 'bound' } };
      expect(parseRunStatusFile(snapshot).ok).toBe(accepted);
      expect(parsePublicRunStatus(snapshot).ok).toBe(accepted);
    });
});
it('ships native CLI defaults without operational budgets', () => {
  const result = parseRuntime(JSON.parse(readFileSync(new URL('../config/runtime.json', import.meta.url), 'utf8')));
  expect(result).toMatchObject({ ok: true });
  if (result.ok) expect(Object.keys(result.value)).toEqual(['roles']);
  if (result.ok)
    expect(result.value.roles.map(role => [role.backend, role.model, role.effort])).toEqual(Array(2).fill(['codex', 'default', 'default']));
});
it.each(['', 'declared'])('refuses a runtime role prompt and names the field to delete (%j)', prompt => {
  const shipped = JSON.parse(readFileSync(new URL('../config/runtime.json', import.meta.url), 'utf8'));
  expect(parseRuntime({ roles: [{ ...shipped.roles[0], prompt }] })).toMatchObject({ ok: false, kind: 'invalid',
    detail: expect.stringContaining('Delete roles[].prompt') });
});
// Independent synthetic transcriptions replace private acceptance declarations.
// The private rehearsal is external and never discovered by Vitest.
describe('public acceptance declaration space', () => {
  const root = new URL('./fixtures/rewrite-acceptance/', import.meta.url);
  const cases = JSON.parse(readFileSync(new URL('expected.json', root), 'utf8'));
  it.each(cases)('$id retains every declaration field and the complete opaque body', item => {
    const bytes = readFileSync(new URL(item.id + '.md', root));
    expect(parseBrief(bytes)).toEqual({ ok: true, value: { ...item.declaration, body: item.body } });
  });
});
it('admits an independent command duration', () => {
  const authored = declaration();
  expect(parseBrief(brief({ ...authored, commands: [{ ...authored.commands[0], durationMs: 60001 }] })).ok).toBe(true);
});

it('records absent human invocation context honestly before the first attempt', () => {
  expect(parseIntervention({ kind: 'guide', address: null, content: { path: 'git/objects/context', sha256: 'a'.repeat(64) } }).ok).toBe(true);
});


it('retires nested command keys identically in public parsing, admission and recorded DTO decoding', async () => {
  const { briefSchema, admittedBriefSchema } = await import('../dist-rewrite/contract/brief.js');
  const command = declaration().commands[0];
  for (const value of [true, false, 'true', null, 1, { ignored: true }]) {
    const metadata = { ...declaration(), commands: [{ ...command, unconfined: value }] }, warnings: string[] = [];
    const parsed = parseBrief(brief(metadata), line => warnings.push(line));
    expect(parsed).toMatchObject({ ok: true, value: { commands: [command] } });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('commands[0].unconfined: retired and ignored');
    expect(warnings[0]).toContain('all authors/providers/commands run with host-account rights');
    expect(warnings[0]).toContain('these keys constrain nothing');
    const recorded = { ...metadata, body: 'Goal.' };
    expect(briefSchema.parse(recorded).commands).toEqual([command]);
    const ref = { path: 'brief.md', sha256: 'a'.repeat(64) };
    expect(admittedBriefSchema.parse({ bytes: ref, digest: ref.sha256, declaration: recorded }).declaration.commands).toEqual([command]);
  }
  expect(parseBrief(brief({ ...declaration(), commands: [{ ...command, surprise: true }] })).ok).toBe(false);
  const original = plan();
  expect(parsePlan(original, planContext).ok).toBe(true);
  expect(parsePlan({ stages: [original.stages[0], { ...original.stages[1], unconfined: true }] }, planContext).ok).toBe(false);
});
it('retires runtime sandbox keys together with one visible advisory and still rejects unrelated keys', () => {
  const roles = [{ id: 'role', backend: 'codex', model: 'fixture', effort: 'low', description: '' }];
  const warnings: string[] = [];
  expect(parseRuntime({ roles, sharedCaches: ['missing'], devices: null, providerHomes: false }, line => warnings.push(line))).toEqual({ ok: true, value: { roles } });
  expect(warnings).toHaveLength(1); expect(warnings[0]).toContain('these keys constrain nothing');
  expect(parseRuntime({ roles, another: true }).ok).toBe(false);
});
it.each([2,3] as const)('refuses v%s snapshots with migration guidance at both wire boundaries', version => {
  for (const parse of [parseRunStatusFile,parsePublicRunStatus]) {
    expect(parse({...wireStatus(),version})).toMatchObject({ok:false,kind:'unavailable',detail:expect.stringContaining('needs migration or its original reader')});
  }
});
it('reads sparse v4 snapshots and validates optional held bytes', () => {
  const value = wireStatus();
  expect(parseRunStatusFile(value)).toEqual({ok:true,value});
  expect(parseRunStatusFile({...value,heldBytes:12})).toEqual({ok:true,value:{...value,heldBytes:12}});
  for (const heldBytes of [-1,1.5,'12']) expect(parseRunStatusFile({...value,heldBytes}).ok).toBe(false);
});

it('decodes historical authority/setup DTOs and omits sandbox fields from new semantic writes', async () => {
  const { runAuthoritySchema } = await import('../dist-rewrite/contract/runtime.js');
  const grant = { writableRoots: ['/synthetic/project'], protectedRoots: ['/synthetic/records'] };
  const table = { project: '/synthetic/project', interpretation: ['historical v2 interpretation'], preferences: [], parents: [], resources: [],
    outputs: [{ path: 'out', absolute: '/synthetic/project/out', kind: 'file', admission: 'either', original: 'absent', write: 'project',
      provision: false, mutation: 'tree', baseline: 'original-manifest', delivery: { original: 'either', append: false, nonempty: false } }],
    commands: [{ id: 'Verify', scratch: '/synthetic/scratch', env: {}, grant }],
    purposes: { plan: grant, work: grant, gate: grant, command: grant }, providers: { codex: [], claude: [] }, aliases: [] };
  const oldStatus = { ...wireStatus(), authority: table };
  expect(parseRunStatusFile(oldStatus)).toEqual({ ok: true, value: {...oldStatus,authority:runAuthoritySchema.parse(table)} });
  const current = runAuthoritySchema.parse(table);
  expect(current).not.toHaveProperty('purposes'); expect(current).not.toHaveProperty('providers'); expect(current).not.toHaveProperty('aliases');
  expect(current.commands[0]).not.toHaveProperty('grant'); expect(current.outputs[0]).not.toHaveProperty('mutation');
  expect(current.outputs[0]).not.toHaveProperty('provision');
  const setup = { project: '/synthetic/source', target: '/synthetic/project', brief: 'a'.repeat(64), inputs: [], outputs: [], commands: [], nativeGrant: 'applied' };
  const parsed = parseSetupEvidence(setup);
  expect(parsed.ok).toBe(true); if (parsed.ok) expect(parsed.value).not.toHaveProperty('nativeGrant');
});

it('retires historical relation fields without exposing them to new authors',()=>{
  const legacy={...plan(),observations:{arbitrary:'retired data'}};
  expect(parsePlan(legacy,planContext)).toEqual({ok:true,value:plan()});
  const work={kind:'work',answer:{status:'delivered',summary:'Historical work',caveats:[],remainingWork:[],blocks:null}};
  const schema=answerSchema({...gateContext,purpose:'work'});
  expect(JSON.stringify(schema.json)).not.toContain('observations');
  expect(schema.parse({...work,answer:{...work.answer,observations:'ignored'}})).toEqual({ok:true,value:work});
  expect(schema.parse({...work,answer:{...work.answer,surprise:true}}).ok).toBe(false);
});



it('keeps unknown plan and stage object keys as strict-schema refusal Results after retirement', () => {
  for (const key of ['constructor', 'toString']) {
    const proposal = plan();
    for (const value of [{ ...proposal, [key]: { unexpected: true } },
      { ...proposal, stages: [{ ...proposal.stages[0], [key]: { unexpected: true } }, ...proposal.stages.slice(1)] }]) {
      expect(parsePlan(value, planContext)).toMatchObject({ ok: false, kind: 'invalid', detail: expect.stringContaining(key) });
    }
  }
});

// Literal expected rows are independent of the production predicates.
describe('journal disposition to displayed state',()=>{
  const row={id:'Work',purpose:'gate' as const,role:'author',after:[],goal:'Goal',commands:[],revision:'Revision',
    attempts:1,lastEnding:null,verdict:null,startedAt:null,settledAt:null};
  it.each(['parked','needs-correction','interrupted','unknown'])('rejects displayed %s in the journal status file',state=>{
    const {readiness,...host}=wireStatus().host;
    const output={...wireStatus(),version:4,host,stages:[{...row,id:'gate',after:['work'],state}]};
    expect(parseRunStatusFile(output).ok).toBe(false);
    expect(parsePublicRunStatus(output).ok).toBe(true);
  });
  it.each(['pending','dormant','running','settled','skipped'])('decodes journal %s without displaying it twice',state=>{
    const {readiness,...host}=wireStatus().host;
    const file={...wireStatus(),version:4,host,stages:[{...row,id:'gate',after:['work'],state}]};
    expect(parseRunStatusFile(file).ok).toBe(true);
    expect(parsePublicRunStatus(file).ok).toBe(state!=='dormant');
  });
  const statuses=['pending','running','parked','interrupted','unknown','complete','accepted_blocked','incomplete','failed','escalated','cancelled'] as const;
  const cases=[
    ['pending',null,null,false,['pending','pending','pending','pending','pending','pending','pending','pending','pending','pending','pending']],
    ['dormant',null,'Work',false,['pending','pending','parked','pending','pending','pending','pending','pending','pending','pending','pending']],
    ['running',null,'Work',false,['pending','running','parked','interrupted','unknown','pending','pending','pending','pending','pending','pending']],
    ['running','invalid_answer','Work',false,['needs-correction','running','parked','interrupted','unknown','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction']],
    ['pending','delivered','Work',false,['pending','pending','parked','pending','pending','pending','pending','pending','pending','pending','pending']],
    ['running',null,null,false,['pending','running','pending','interrupted','unknown','pending','pending','pending','pending','pending','pending']],
    ['pending','invalid_answer','Work',false,['needs-correction','needs-correction','parked','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction']],
    ['pending','invalid_answer',null,false,['needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction','needs-correction']],
    ['settled','invalid_answer','Work',false,['settled','settled','settled','settled','settled','settled','settled','settled','settled','settled','settled']],
    ['skipped','cancelled','Work',false,['skipped','skipped','skipped','skipped','skipped','skipped','skipped','skipped','skipped','skipped','skipped']],
  ] as const;
  it.each(cases.flatMap(([state,lastEnding,focus,replaced,expected])=>statuses.map((status,i)=>({state,lastEnding,focus,replaced,status,expected:expected[i]}))))(
    '$state / $lastEnding / focus=$focus / replaced=$replaced / $status -> $expected',({state,lastEnding,focus,replaced,status,expected})=>{
      expect(displayedStageState({...row,state,lastEnding},{...wireStatus(),status,focus})).toBe(expected);
    });
  it.each(['interrupted','unknown'] as const)('keeps a parked journal row through %s availability',status=>{
    expect(displayedStageState({...row,state:'pending',lastEnding:'invalid_answer'},{...wireStatus(),journalStatus:'parked',status,focus:'Work'})).toBe('parked');
  });
  it.each(['running','parked','interrupted','unknown','complete'] as const)('command progress follows the displayed running decision for %s',status=>{
    const snapshot=currentStatus({...wireStatus(),version:4,focus:'Work',status,journalStatus:status==='interrupted'||status==='unknown'?'running':status,
      ...(status==='interrupted'?{interruption:{detail:'interrupted',resume:'flowcrew resume RunOne'}}:{}),
      host:{interpretation:[],activation:{owner:null,state:status==='running'?'active':'unknown',checkedAt:null}},
      stages:[{...row,state:'running',commandProgress:[{command:'Check',state:'running'}]}]});
    expect(snapshot.stages![0].commandProgress).toEqual(status==='running'?[{command:'Check',state:'running'}]:undefined);
  });
});


it('preserves an optional declared brief title without extracting prose', () => {
  expect(parseBrief(brief({...declaration(),title:'Operator title'},'# Other heading\n')))
    .toMatchObject({ok:true,value:{title:'Operator title',body:'# Other heading\n'}});
  expect(parseBrief(brief({...declaration(),title:42})).ok).toBe(false);
});
// A command past its time limit is the one attention a running run carries without an obligation; it is valid nowhere else.
it('a running run carries a command-limit attention through display, and only a running run with no stop reason may', async () => {
  const {wireStatus}=await import('./fixtures/rewrite-status.js');
  const {currentStatus,commandLimit,validStatus}=await import('../dist-rewrite/contract/status.mjs');
  const attention={reason:'command_limit' as const,cursor:9,condition:null,detail:'command Long passed its time limit'};
  const running={...wireStatus(),version:4,status:'running',journalStatus:'running',stopReason:null,attention,journalCursor:9,statusSince:1,
    host:{interpretation:[],activation:{owner:null,state:'active',checkedAt:null}}};
  expect(validStatus(running)).toBe(true);
  expect(currentStatus(running).attention).toEqual(attention);
  expect(commandLimit(currentStatus(running))).toEqual(attention);
  expect(commandLimit({...running,attention:null})).toBeNull();
  for(const refused of [{...running,status:'parked',journalStatus:'parked',stopReason:'backstop'},{...running,attention:{...attention,condition:'gate'}},
    {...running,stopReason:'cancelled'},{...running,attention:{...attention,reason:'unheard'}}])expect(validStatus(refused)).toBe(false);
});
it('validates bounded checkpoint, attention cause and recorded backstop time metadata',async()=>{
  const {wireStatus}=await import('./fixtures/rewrite-status.js');
  const base=wireStatus('Facts','parked'),{readiness,...host}=base.host;
  const s={...base,version:4 as const,host};
  const value={...s,checkpoints:{count:4,latestAt:'2026-11-18T14:22:19Z'},
    attention:{...s.attention!,cause:'resume_refused'},backstop:{...s.backstop,pausedAt:'2026-11-18T14:22:19Z'}};
  expect(parseRunStatusFile(value)).toEqual({ok:true,value});
  for(const patch of [{checkpoints:{count:-1,latestAt:null}},{checkpoints:{count:4,latestAt:'unknown'}},
    {attention:{...value.attention,cause:'free prose'}},{backstop:{...value.backstop,pausedAt:'unknown'}}]){
    expect(parseRunStatusFile({...value,...patch}).ok).toBe(false);
  }
});

describe('rewrite contract: answer fields carry their own meaning', () => {
  type Node = { not?: unknown; properties?: Record<string, Node & { description?: string }>; items?: Node; anyOf?: Node[]; oneOf?: Node[] };
  // Every field the model fills in is described in the schema it is natively constrained by; prose roles do not repeat the format.
  function undescribed(schema: Node, path = ''): string[] {
    const found: string[] = [];
    for (const branch of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) found.push(...undescribed(branch, path));
    if (schema.items) found.push(...undescribed(schema.items, path + '[]'));
    for (const [key, value] of Object.entries(schema.properties ?? {})) {
      const here = `${path}.${key}`;
      if (!['kind', 'answer', 'outcome'].includes(key) && !path.endsWith('.criteria') && !path.includes('.criteria.') && !path.includes('.commandEvidence') && !value.not && !value.description)
        found.push(here);
      found.push(...undescribed(value, here));
    }
    return found;
  }
  it.each([
    ['work', { ...gateContext, purpose: 'work' }],
    ['gate with results and blocking allowed', { ...gateContext, allowBlocked: true }],
    ['progress gate', { ...gateContext, final: false }],
  ] as const)('describes every %s field', (_name, context) => {
    expect(undescribed(answerSchema(context as AnswerContext).json as Node)).toEqual([]);
  });
});

it('validates lifecycle reasons and required status fields at the canonical owner', () => {
  const pairs = [['preparing',null],['refused',null],['pending',null],['running',null],
    ['parked','backstop'],['parked','attempt_failed'],['parked','recovery_unknown'],['parked','closure_unconfirmed'],
    ['parked','accounting_unsettled'],['parked','claim_unreleased'],['parked','command_unfinished'],['complete','completed'],
    ['accepted_blocked','accepted_blocked'],['incomplete','command_missing'],['incomplete','command_nonzero'],
    ['incomplete','command_unfinished'],['incomplete','outputs_unpreserved'],['failed','gate_irreparable'],
    ['failed','attempt_failed'],['failed','contract_refused'],['failed','isolation_refused'],['escalated','recovery_unknown'],['cancelled','cancelled']] as const;
  for (const [state,reason] of pairs) {
    const base = wireStatus('RunOne',state);
    const value = {...base,stopReason:reason,attention:reason === null ? null : {reason,detail:'Opaque diagnostic',condition:reason === 'backstop' ? 'gate' : null},
      ...(reason === 'backstop' ? {backstop:{...base.backstop,gateSuffix:3,condition:'gate'}} : {})};
    expect(parseRunStatusFile(value).ok,`${state}/${reason}`).toBe(true);
  }
  expect(parseRunStatusFile({...wireStatus(),usage:{...wireStatus().usage,state:'partial'}}).ok).toBe(true);
  expect(parseRunStatusFile({...wireStatus(),backstop:null}).ok).toBe(false);
  for (const key of Object.keys(wireStatus()).filter(key=>key !== 'requester')) {
    const value: Record<string,unknown> = {...wireStatus()}; delete value[key];
    expect(parseRunStatusFile(value).ok,key).toBe(false);
  }
});

it.each([
  ['preparing','in_progress',false],['pending','pending',false],['running','in_progress',false],
  ['refused','completed',true],['complete','completed',true],['accepted_blocked','completed',true],
  ['incomplete','completed',true],['failed','completed',true],['cancelled','completed',true],
  ['parked','in_progress',true],['escalated','in_progress',true],['interrupted','in_progress',true],['unknown','in_progress',true],
] as const)('consumer disposition: %s -> %s, report=%s', async (status,task,report) => {
  const {consumerDisposition}=await import('../rewrite-src/contract/status.mjs');
  expect(consumerDisposition({...wireStatus(),status})).toEqual({task,report});
});


const status = {...wireStatus('run_a'),currentStage:'delivery_work',gates:[{stage:'progress_gate',attempt:'attempt_a',scope:'delivery',outcome:'accepted',answer:{path:'evidence/gate.json',sha256:'a'.repeat(64)},cursor:4}]};
it.each([
  ['complete/cancelled', { status: 'complete', stopReason: 'cancelled', currentStage: null }],
  ['cancelled/completed', { status: 'cancelled', stopReason: 'completed', currentStage: null }],
  ['running/completed', { status: 'running', stopReason: 'completed' }],
  ['terminal without reason', { status: 'complete', stopReason: null, currentStage: null }],
  ['pending with stop', { status: 'pending', stopReason: 'recovery_unknown', currentStage: null }],
  ['parked without reason', { status: 'parked', stopReason: null }],
  ['failed/completed', { status: 'failed', stopReason: 'completed', currentStage: null }],
  ['incomplete/gate rejection', { status: 'incomplete', stopReason: 'gate_irreparable', currentStage: null }],
  ['terminal with current stage', { status: 'complete', stopReason: 'completed' }],
  ['malformed time', { publishedAt: 'yesterday' }],
  ['missing time', { publishedAt: undefined }],
  ['retired progress scope', { gates: [{ ...status.gates[0], scope: 'progress' }] }],
  ['unknown scope', { gates: [{ ...status.gates[0], scope: 'finalish' }] }],
])('refuses inconsistent public status: %s', (_label, patch) => {
  expect(parseRunStatusFile({ ...status, ...patch }).ok).toBe(false);
});

it('decodes additive stage/plan metadata and historical files without it at the canonical boundary', () => {
  const stage = {id:'work',purpose:'work' as const,role:'author',after:[],goal:'Short goal',instruction:'Full instruction',commands:[],
    revision:'Revision',state:'pending' as const,attempts:0,lastEnding:null,verdict:null,startedAt:null,settledAt:null};
  const pending = {id:'work',purpose:'work' as const,role:'author',after:[],instruction:'Full instruction',skills:[]};
  const emitted = {...wireStatus('Run','pending'),host:{interpretation:wireStatus().host.interpretation},version:4 as const,stages:[stage],plan:{revision:'Revision',pending:{stages:[pending]}}};
  expect(parseRunStatusFile(emitted).ok).toBe(true);
  expect(parseRunStatusFile({...emitted,stages:[{...stage,state:'unrecognized'}]}).ok).toBe(false);
  expect(parseRunStatusFile({...emitted,plan:{...emitted.plan,pending:{stages:[{id:'MissingDefinition'}]}}}).ok).toBe(false);
  const {stages,plan,...legacy} = emitted;
  expect(parseRunStatusFile(legacy).ok).toBe(true);
  expect(parseRunStatusFile({...legacy,version:2,host:{...legacy.host,readiness:'applied'}}).ok).toBe(false);
});

it.each([
  ['purpose', {purpose:'plan'}], ['baseCheckpoint', {baseCheckpoint:'Old'}], ['replacedBy', {replacedBy:'Next'}],
])('status decoding refuses unsupported %s', (_field, patch) => {
  const value={...wireStatus('Run','pending'),stages:[{id:'work',purpose:'work',role:'work',after:[],goal:'Work',instruction:'Work',commands:[],revision:'Revision',state:'pending',attempts:0,lastEnding:null,verdict:null,startedAt:null,settledAt:null,...patch}]};
  for(const decode of [parseRunStatusFile,parsePublicRunStatus]) expect(decode(value)).toMatchObject({ok:false});
});

it('decodes fixed status graphs and their pending subsets at both wire boundaries', () => {
  const definitions = [
    {id:'work',role:'work',purpose:'work',after:[],instruction:'Deliver.'},
    {id:'gate',role:'gate',purpose:'gate',after:['work'],commands:[],repair:{stage:'repair',returnsTo:'gate'}},
    {id:'repair',role:'work',purpose:'work',after:[],instruction:'Repair.'},
  ];
  const rows = definitions.map(({repair:_repair,...stage}) => ({...stage,
    ...(stage.instruction ? {goal:stage.instruction} : {}),commands:[],revision:'Revision',state:'pending',
    attempts:0,lastEnding:null,verdict:null,startedAt:null,settledAt:null}));
  for (const decode of [parseRunStatusFile,parsePublicRunStatus]) {
    for (let mask = 0; mask < 8; mask++) {
      const pending = definitions.filter((_,index) => mask & (1 << index));
      expect(decode({...wireStatus('Run','pending'),stages:rows,plan:{revision:'Revision',pending:{stages:pending}}}).ok).toBe(true);
    }
  }
});
