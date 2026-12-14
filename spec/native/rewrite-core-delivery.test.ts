import { initializeEvidence } from '../../dist-rewrite/records/evidence.js';
import { answerReceipt, f, resetFixture } from './fixtures/rewrite-core.js';

import { access,chmod,mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { runWorkflow } from '../../dist-rewrite/core/loop.js';
import * as settlement from '../../dist-rewrite/core/settlement.js';
import { answerSchema, type ReviewFinding, type StageAnswer } from '../../dist-rewrite/contract/answers.js';
import type { Brief } from '../../dist-rewrite/contract/brief.js';
import type { AttemptReceipt, AttemptRequest } from '../../dist-rewrite/contract/runtime.js';
import type { CommandRequest } from '../../dist-rewrite/exec/command.js';
import { composeInput } from '../../dist-rewrite/exec/input.js';

import * as host from '../../dist-rewrite/host/process.js';
import { land } from '../../dist-rewrite/ops/land.js';

import { captureTree } from '../../dist-rewrite/records/content.js';
import { appendEvents, claim, commitCommand, openJournal, openWriter, putEvidence, readEvents, release, withState } from '../../dist-rewrite/records/state.js';
import { readEvidence } from '../../dist-rewrite/records/evidence.js';
import { runServices } from '../fixtures/rewrite-run-services.js';
import { get } from '../fixtures/rewrite-state.js';
import { workflowFixture } from '../fixtures/rewrite-workflow.js';

const verify = { id: 'Verify', argv: ['check', '--all'], env: {}, inputs: [], required: true };
const lint = { id: 'Lint', argv: ['lint'], env: {}, inputs: [], required: true };
const results = [{ id: 'better', text: 'Improve further.', continue: true }, { id: 'done', text: 'Nothing left to improve.' }];

/** One scripted author session: the bytes it leaves in the delivery file (none: it edits nothing), the run time it uses, and how it
 * ends. Only a session that ends `delivered` has an answer. */
interface Turn { readonly write?: string; readonly ms?: number; readonly result?: string; readonly ending?: AttemptReceipt['ending'];
  readonly thaws?: true }
interface Script {
  readonly turns: readonly Turn[];
  /** Which command exits 1 on which tree. */
  readonly fails?: (tree: string, command: string) => boolean;
  /** The run time each command uses. */
  readonly checkMs?: number;
  /** The first command leaves a tree that cannot be pinned, which parks the run with the round not yet checked. */
  readonly unpinned?: true;
  /** Every command also writes the frozen input. */
  readonly thaws?: true;
  /** `cancelled` fences the run under the review: before the host launched it, or after. */
  readonly review?: ReviewTurn | readonly ReviewTurn[];
}
interface ReviewTurn { readonly findings?: readonly ReviewFinding[]; readonly ending?: AttemptReceipt['ending']; readonly ms?: number;
  readonly cancelled?: 'before launch' | 'after launch' }

/** The real loop, journal, content capture and input composition; the provider, the commands and the clock are scripted. */
async function rounds(patch: Partial<Brief>, { turns, fails = () => false, checkMs = 0, unpinned, thaws, review: scripted = {} }: Script) {
  await resetFixture({ outputs: [{ path: 'delivery', kind: 'file', existing: 'replace' }], ...patch });
  await mkdir(join(f.configRoot, 'template'));
  for (const purpose of ['work', 'review']) await writeFile(join(f.configRoot, 'template', `${purpose}.md`),
    await readFile(new URL(`../../config/templates/engineering/${purpose}.md`, import.meta.url)));
  const { ports } = workflowFixture(f);
  let clock = 0, authors = 0, reviews = 0, later = 0;
  const events: string[] = [];
  const checks: CommandRequest[] = [];
  const sent: { request: AttemptRequest; message: string; workspace: string; found: string }[] = [];
  /** The records the host writes when it launches a provider for an attempt. */
  const launch = async (address: AttemptRequest['address']) => {
    const owner = { pid: 2, start: 'start', boot: 'boot', group: 2, authority: `Provider-${address.attempt}`, attempt: address };
    await f.append(f.execution, [{ type: 'ownership', owner, state: 'live' }, { type: 'owner_closed', owner }]);
  };
  const cancel = async () => f.append(f.control, [{ type: 'control_intent', intent: { id: 'Cancel', kind: 'cancel', run: 'Run',
    unit: f.launch.unit, expectedCursor: (await f.projection()).cursor } }]);
  const tree = () => readFile(join(f.project, 'delivery'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return 'start';
    throw error;
  });
  ports.now = () => ({ at: new Date(later || Date.UTC(2026, 0, 1) + clock).toISOString(), monotonicMs: clock });
  ports.command = async request => {
    const seen = await tree(), exit = fails(seen, request.command.id) ? 1 : 0;
    events.push(`${request.command.id} ${seen} exit ${exit}`);
    checks.push(request);
    clock += checkMs;
    if (thaws) await writeFile(join(f.project, 'frozen'), 'changed by a command');
    const stdout = get(await putEvidence(f.journal, Buffer.from(`${request.command.id} saw ${seen}\n`)));
    const stderr = get(await putEvidence(f.journal, Buffer.alloc(0)));
    const receipt = { command: request.command.id, key: request.key, execution: { state: 'complete' as const, exit }, stdout, stderr,
      before: request.key.tree, spent: { durationMs: 1 },
      ...(unpinned && checks.length === 1 ? { unpinned: { detail: 'delivery kept changing' } } : { after: request.key.tree, delta: f.ref }) };
    get(await commitCommand(f.execution, null, request.reservation, receipt));
    return { ok: true, value: receipt };
  };
  ports.attempt = async request => {
    const found = await tree(), before = get(await captureTree(f.scope));
    const input = get(await composeInput(request, answerSchema(request.context), f.scope, f.configRoot, before));
    const message = Buffer.from(get(await readEvidence(f.journal, input.input))).toString();
    sent.push({ request, message, workspace: input.workspace, found });
    let answer: StageAnswer, ending: AttemptReceipt['ending'];
    const review = request.stage.purpose === 'review' ? [scripted].flat()[reviews++] : undefined;
    if (request.stage.purpose === 'review' && !review) throw new Error('Unexpected additional review');
    if (request.stage.purpose === 'review' && review?.cancelled === 'before launch') {
      await cancel();
      return { ok: false, kind: 'conflict', detail: 'Attempt fenced before dispatch' };
    }
    await launch(request.address);
    if (request.stage.purpose === 'review' && review?.cancelled === 'after launch') {
      await cancel();
      return { ok: false, kind: 'unknown', detail: 'Provider interrupted' };
    }
    if (request.stage.purpose === 'work') {
      const turn = turns[authors++];
      if (!turn) throw new Error('Unexpected additional author round');
      if (turn.write !== undefined) await writeFile(join(f.project, 'delivery'), turn.write);
      if (turn.thaws) await writeFile(join(f.project, 'frozen'), 'changed by the author');
      events.push(turn.write === undefined ? 'author edits nothing' : `author ${turn.write}`);
      clock += turn.ms ?? 1;
      ending = turn.ending ?? 'delivered';
      answer = { kind: 'work', answer: { status: 'delivered', summary: `Left ${turn.write}`, caveats: [], remainingWork: [], blocks: null,
        ...(turn.result ? { result: turn.result } : {}) } };
    } else {
      events.push(`review ${found}`);
      clock += review?.ms ?? 1;
      ending = review?.ending ?? 'delivered';
      answer = { kind: 'review', answer: { summary: 'Looked at the change', findings: review?.findings ?? [] } };
    }
    const receipt: AttemptReceipt = { address: request.address, ending, closure: 'dead', before, after: get(await captureTree(f.scope)),
      usage: { state: 'unknown', raw: [] }, evidence: [], inputChars: message.length, audit: f.ref,
      ...(request.guidance ? { guidance: request.guidance.map(item => item.intent) } : {}) };
    return { ok: true, value: ending === 'delivered' ? await answerReceipt(receipt, answer) : receipt };
  };
  return { events, checks, sent, tree,
    /** The run clock is read from wall time on every activation: from now on it is a day past the start of the run. */
    expire: () => { later = Date.now() + 86_400_000; },
    run: async () => get(await runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal })),
    interrupted: () => runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal }),
    status: async () => get(await ports.publishStatus(ports.now(), 0)) };
}

/** The whole author message of a brief that declares one output and the `Verify` command, in the order it is sent. */
const authorMessage = (workspace: string, extra: { remaining?: number; failure?: string } = {}) => ['Opaque goal\n',
  '## Criteria\n\n- correct: Deliver the work',
  '## Declared outputs\n\n- delivery (file, replace)',
  '## Declared commands\n\n- Verify (required): check --all',
  ...(extra.remaining === undefined ? [] : [`## Remaining time\n\n${extra.remaining} ms of run time remain; this session is stopped when they end.`]),
  `## Working copy\n\n\`${f.project}\`, a copy of the read-only source \`${f.launch.setup.project}\`; a source path in the task means the same`
    + ` path in the copy. Scratch files go in \`${workspace}\`.`,
  ...(extra.failure === undefined ? [] : [extra.failure])].join('\n\n');
const failedCheck = (workspace: string) => '## The previous check failed\n\nThe check is every required command; it passes only when each exits 0.'
  + `\n\n- Verify: exit 1, log ${join(workspace, 'commands', 'Verify.log')}`;

it('gives each round a fresh author session: the brief, the remaining time, the current tree and only the check that failed before it', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify] },
    { turns: [{ write: 'one', ms: 40_000 }, { write: 'two', ms: 10_000 }, { write: 'three' }], fails: tree => tree !== 'three' });
  expect(await run.run()).toMatchObject({ status: 'complete' });
  const [first, second, third] = run.sent;
  expect(first.message).toBe(authorMessage(first.workspace, { remaining: 100_000 }));
  expect(second.message).toBe(authorMessage(second.workspace, { remaining: 60_000, failure: failedCheck(second.workspace) }));
  expect(third.message).toBe(authorMessage(third.workspace, { remaining: 50_000, failure: failedCheck(third.workspace) }));
  // Each log is the output of the round just before, not an accumulation.
  expect(await readFile(join(second.workspace, 'commands', 'Verify.log'), 'utf8')).toBe('exit: exit 1\n--- stdout ---\nVerify saw one\n\n--- stderr ---\n\n');
  expect(await readFile(join(third.workspace, 'commands', 'Verify.log'), 'utf8')).toBe('exit: exit 1\n--- stdout ---\nVerify saw two\n\n--- stderr ---\n\n');
  expect(run.sent.map(item => item.found)).toEqual(['start', 'one', 'two']);
  expect(new Set(run.sent.map(item => item.request.address.attempt)).size).toBe(3);
});

it('runs every required command after every author round and passes only when each exits 0, with no model deciding', async () => {
  const optional = { ...verify, id: 'Extra', required: false };
  const run = await rounds({ runDurationMs: 100_000, commands: [verify, lint, optional] },
    { turns: [{ write: 'one' }, { write: 'two' }], fails: (tree, command) => tree === 'one' && command === 'Lint' });
  expect(await run.run()).toMatchObject({ status: 'complete', reason: 'completed' });
  expect(run.events).toEqual(['author one', 'Verify one exit 0', 'Lint one exit 1', 'author two', 'Verify two exit 0', 'Lint two exit 0']);
  expect((await f.projection()).rounds?.map(round => round.check)).toEqual(['failed', 'passed']);
  expect(await run.status()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'none' } });
});

it('with runDurationMs, checks the tree of a session the run limit stopped and then delivers the current tree as not passed', async () => {
  const run = await rounds({ runDurationMs: 100, commands: [verify] },
    { turns: [{ write: 'one', ms: 60 }, { write: 'two', ms: 40, ending: 'time_box' }], fails: () => true });
  const outcome = await run.run();
  expect(outcome).toMatchObject({ status: 'incomplete', reason: 'command_nonzero', delivery: { check: 'not_passed', review: 'none' } });
  expect(outcome.detail).toContain('Run time limit reached. No round passed the check. Delivery is the current tree.\nVerify: exit 1\nVerify saw two');
  expect(run.events).toEqual(['author one', 'Verify one exit 1', 'author two', 'Verify two exit 1']);
  expect(await run.tree()).toBe('two');
  expect(await run.status()).toMatchObject({ status: 'incomplete', delivery: { check: 'not_passed', review: 'none' } });
});

// A required command is handed no run deadline, so nothing but its own declaration applies to it.
it('checks the tree of a session the run limit stopped and delivers it as passed when it passes', async () => {
  const run = await rounds({ runDurationMs: 100, commands: [verify], review: true },
    { turns: [{ write: 'one', ms: 100, ending: 'time_box' }], checkMs: 50 });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'none' },
    detail: expect.stringContaining('Run time limit reached. Delivery is the tree of round 1, which passed the check.') });
  expect(run.events).toEqual(['author one', 'Verify one exit 0']);
  expect(run.checks[0]).not.toHaveProperty('runDeadline');
  expect(await run.tree()).toBe('one');
});

it.each([
  ['passes, although the result asks to continue', [{ write: 'one', ms: 60, result: 'better' }], ['author one', 'Verify one exit 0']],
  ['fails after an earlier pass', [{ write: 'one', result: 'better' }, { write: 'two', result: 'better' }],
    ['author one', 'Verify one exit 0', 'author two', 'Verify two exit 1']],
] as const)('starts no round after a check that ends past the run limit and %s', async (_name, turns, events) => {
  const run = await rounds({ runDurationMs: 100, commands: [verify], results }, { turns, checkMs: 60, fails: tree => tree === 'two' });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' },
    detail: 'Run time limit reached. Delivery is the tree of round 1, which passed the check.' });
  expect(run.events).toEqual(events);
  expect(run.checks.at(-1)).not.toHaveProperty('runDeadline');
  expect(await run.tree()).toBe('one');
  expect(await run.status()).toMatchObject({ acceptedRound: 1 });
});

it('checks a tree still unchecked when the resume comes after the run limit, then delivers it', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify] }, { turns: [{ write: 'one' }], unpinned: true });
  expect(await run.run()).toMatchObject({ status: 'parked', reason: 'command_unfinished' });
  expect((await f.projection()).rounds ?? []).toEqual([]);
  await resume();
  run.expire();
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'none' },
    detail: 'Run time limit reached. Delivery is the tree of round 1, which passed the check.' });
  expect(run.events).toEqual(['author one', 'Verify one exit 0', 'Verify one exit 0']);
  expect(run.checks[1]).not.toHaveProperty('runDeadline');
});

it('without runDurationMs, parks on a failed check with its output; a resume runs another round from that tree', async () => {
  const run = await rounds({ commands: [verify] }, { turns: [{ write: 'one' }, { write: 'two' }], fails: tree => tree === 'one' });
  const parked = await run.run();
  expect(parked).toMatchObject({ status: 'parked', reason: 'attempt_failed' });
  expect(parked.detail).toContain('Round 1: the check failed.\nVerify: exit 1\nVerify saw one');
  expect(parked).not.toHaveProperty('delivery');
  expect(run.events).toEqual(['author one', 'Verify one exit 1']);
  const p = await f.projection();
  await f.append(f.control, [{ type: 'control_intent', intent: { id: 'Resume', kind: 'resume', run: 'Run', unit: f.launch.unit,
    expectedCursor: p.cursor } }]);
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' } });
  expect(run.events.slice(2)).toEqual(['author two', 'Verify two exit 0']);
  expect(run.sent[1].found).toBe('one');
  expect(run.sent[1].message).toBe(authorMessage(run.sent[1].workspace, { failure: failedCheck(run.sent[1].workspace) }));
});

/** The engine only decides; the project is delivered by the reconcile and land layer. */
async function landed() {
  await f.releaseClaims();
  vi.mocked(host.observeRun).mockResolvedValue({ ok: true, value: { unit: f.launch.unit, state: 'inactive', owner: null,
    evidence: [], detail: 'Model-free manager edge' } });
  const report = get(await land(f.location, runServices(f).process, f.unitContext));
  return { report, delivered: await readFile(join(report.delivery!, 'project', 'delivery'), 'utf8') };
}

it('lands a run parked on a failed check: the current tree, flagged as not passed', async () => {
  const run = await rounds({ commands: [verify] }, { turns: [{ write: 'unfinished work' }], fails: () => true });
  expect(await run.run()).toMatchObject({ status: 'parked' });
  const { report, delivered } = await landed();
  expect(report).toMatchObject({ state: 'reclaimed', verification: { check: 'not_passed', review: 'none' } });
  expect(delivered).toBe('unfinished work');
});

// A session or a test can leave files nobody may read. Land adds the read and write it needs and no execute bit on a file,
// which Git would show, and still removes the run's space.
it('lands unreadable leftovers in the patch without changing a file mode', async () => {
  const run = await rounds({ commands: [verify] }, { turns: [{ write: 'one' }], fails: () => true });
  expect(await run.run()).toMatchObject({ status: 'parked' });
  const residue = join(f.project, 'residue');
  await mkdir(residue);
  await writeFile(join(residue, 'left'), 'unreadable residue\n');
  await chmod(join(residue, 'left'), 0);
  await chmod(residue, 0);
  await chmod(join(f.project, 'delivery'), 0o654);
  const { report } = await landed();
  const patch = await readFile(report.deliveryPaths!.patch, 'utf8');
  expect(patch).toContain('diff --git a/delivery b/delivery\nnew file mode 100644\n');
  expect(patch).toContain('+unreadable residue');
});

it('lands a parked run whose declared review never ran with delivery.review none', async () => {
  const run = await rounds({ commands: [verify], review: true }, { turns: [{ write: 'unfinished work' }], fails: () => true });
  expect(await run.run()).toMatchObject({ status: 'parked' });
  const { report } = await landed();
  expect(report).toMatchObject({ state: 'reclaimed', verification: { check: 'not_passed', review: 'none' } });
  expect(run.events).toEqual(['author unfinished work', 'Verify unfinished work exit 1']);
});

it('with no required command, delivers when the author stops, with no check to report', async () => {
  const run = await rounds({ runDurationMs: 100_000 }, { turns: [{ write: 'one' }] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'none', review: 'none' } });
  expect(run.events).toEqual(['author one']);
  expect(await run.status()).toMatchObject({ delivery: { check: 'none', review: 'none' } });
});

const finding = { reason: 'Empty input crashes.', command: 'sh probe.sh', output: 'TypeError: empty' };
const concern = { reason: 'A style concern.', command: '', output: '' };

it('a reproducible failure becomes the next round\'s input; the tree that round leaves is checked and reviewed again', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify], review: true },
    { turns: [{ write: 'one' }, { write: 'two' }], review: [{ findings: [finding, concern] }, {}] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'no_failure' } });
  expect(run.events).toEqual(['author one', 'Verify one exit 0', 'review one', 'author two', 'Verify two exit 0', 'review two']);
  const next = run.sent[2];
  expect(next.message).toBe(authorMessage(next.workspace, { remaining: 100_000 - 2, failure: '## The review reported a reproducible failure\n\n'
    + 'Empty input crashes.\n\nCommand:\n\n```\nsh probe.sh\n```\n\nOutput:\n\n```\nTypeError: empty\n```' }));
  const status = await run.status();
  expect(status).toMatchObject({ acceptedRound: 2, lastReview: { round: 2, failures: 0, notes: 0 }, lastCheck: { round: 2, checks: [{ id: 'Verify', exit: 0 }] } });
  expect(status).not.toHaveProperty('advisoryFindings');
  // The second review sees the first one's findings and only what changed since the tree it read.
  const patchOf = ({ workspace }: { workspace: string }) => readFile(join(workspace, 'change.patch'), 'utf8');
  const [, first, , second] = run.sent;
  expect(first.message).not.toContain('previous review');
  expect(await patchOf(first)).not.toContain('-one');
  expect(second.message).toContain('Empty input crashes.\n\nCommand:');
  expect(second.message).toContain('A style concern.\n\n## What to report');
  expect(await patchOf(second)).toContain('-one');
  // Every answered review stays in the delivery after land, and status says where.
  const { report } = await landed(), reviews = join(report.delivery!, 'reviews.json');
  expect(report.deliveryPaths?.reviews).toBe(reviews);
  expect((await run.status()).deliveryPaths?.reviews).toBe(reviews);
  expect(JSON.parse(await readFile(reviews, 'utf8'))).toEqual([{ round: 1, findings: [finding, concern] }, { round: 2, findings: [] }]);
});

it('reviews every changed tree while a review reports failures, and stops when a round changes nothing', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify], review: true }, {
    turns: [{ write: 'one' }, { write: 'two' }, { write: 'three' }, {}], review: [1, 2, 3].map(() => ({ findings: [finding] })) });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'failures' } });
  expect(run.events.filter(event => !event.startsWith('Verify'))).toEqual(
    ['author one', 'review one', 'author two', 'review two', 'author three', 'review three', 'author edits nothing']);
});

it.each([
  ['a fix round that used up the time', [{ write: 'one' }, { write: 'two', ms: 100_000 }], [{ findings: [finding] }], []],
  ['a second review that gave no answer', [{ write: 'one' }, { write: 'two' }], [{ findings: [finding] }, { ending: 'time_box' as const, ms: 100_000 }],
    ['A later review gave no usable answer (time_box).']],
] as const)('says which tree the last answered review saw after %s', async (_name, turns, review, notes) => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify], review: true }, { turns, review });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'failures' } });
  expect(await run.tree()).toBe('two');
  const status = await run.status();
  expect(status).toMatchObject({ acceptedRound: 2, lastReview: { round: 1, failures: 1, notes: 0 } });
  expect(status.advisoryFindings?.map(item => item.text)).toEqual(['Review failure (reported on the tree of round 1; not re-checked): '
    + 'Empty input crashes. Command: sh probe.sh Output: TypeError: empty', ...notes]);
});

it('reviews a brief with no required command; a reproducible failure still starts another round and review', async () => {
  const run = await rounds({ review: true, runDurationMs: 100_000 }, { turns: [{ write: 'one' }, { write: 'two' }], review: [{ findings: [finding] }, {}] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'none', review: 'no_failure' } });
  expect(run.events).toEqual(['author one', 'review one', 'author two', 'review two']);
  // The section holds the reproducible failure and nothing about how it was found.
  expect(run.sent[2].message).toContain('## The review reported a reproducible failure\n\nEmpty input crashes.\n\nCommand:');
  expect(await run.tree()).toBe('two');
});

it.each([
  ['no_failure', 'no finding', { findings: [] }, []],
  ['failures', 'a reproducible failure and no time left', { findings: [finding], ms: 100_000 },
    ['Review failure: Empty input crashes. Command: sh probe.sh Output: TypeError: empty']],
  ['failures', 'notes around a failure, which comes first', { findings: [concern, finding, concern], ms: 100_000 },
    ['Review failure: Empty input crashes. Command: sh probe.sh Output: TypeError: empty', 'Review note: A style concern.', 'Review note: A style concern.']],
  ['no_failure', 'only a concern it could not reproduce', { findings: [concern] }, ['Review note: A style concern.']],
  ['unavailable', 'no answer before the run limit', { ending: 'time_box' as const, ms: 100_000 },
    ['The brief asks for a review; it gave no usable answer (time_box).']],
  ['unavailable', 'an answer that is not one', { ending: 'invalid_answer' as const },
    ['The brief asks for a review; it gave no usable answer (invalid_answer).']],
  ['unavailable', 'a provider that never started it', { ending: 'provider_unknown' as const },
    ['The brief asks for a review; it gave no usable answer (provider_unknown).']],
] as const)('delivers the passing tree with delivery.review %s when the review ends with %s', async (label, _name, review, notes) => {
  for (const commands of [[verify], []]) {
    const run = await rounds({ runDurationMs: 100_000, commands, review: true }, { turns: [{ write: 'one' }], review });
    const delivery = { check: commands.length ? 'passed' : 'none', review: label };
    expect(await run.run()).toMatchObject({ status: 'complete', reason: 'completed', delivery });
    expect(run.events).toEqual(['author one', ...(commands.length ? ['Verify one exit 0'] : []), 'review one']);
    expect(await run.tree()).toBe('one');
    const status = await run.status();
    expect(status).toMatchObject({ status: 'complete', delivery });
    const count = (kind: string) => notes.filter(note => note.startsWith(`Review ${kind}`)).length;
    expect(status.lastReview).toEqual(label === 'unavailable' ? undefined : { round: 1, failures: count('failure'), notes: count('note') });
    expect(status.advisoryFindings?.map(item => item.text) ?? []).toEqual(notes);
  }
});

it('reads a run recorded by 0.12.x under the current names in status and land', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify], review: true }, { turns: [{ write: 'one' }], review: { findings: [concern] } });
  expect(await run.run()).toMatchObject({ status: 'complete' });
  // What 0.12.x stored: any finding made the review `findings`, and the plan's review had the purpose `gate`.
  get(withState(f.database, true, db => {
    db.prepare("UPDATE runs SET current=json_set(current,'$.conclusion.delivery.review','findings','$.plan.plan.stages[1].purpose','gate','$.timeline.stages[1].definition.purpose','gate') WHERE root=?").run(f.journal.root);
    db.prepare("UPDATE current_rows SET value=json_set(value,'$.plan.stages[1].purpose','gate') WHERE root=? AND kind='revision'").run(f.journal.root);
    return { ok: true, value: true };
  }));
  const delivery = { check: 'passed', review: 'no_failure' };
  const status = await run.status();
  expect(status).toMatchObject({ delivery, lastReview: { round: 1, failures: 0, notes: 1 } });
  expect(status.stages?.map(stage => stage.purpose)).toEqual(['work', 'review']);
  expect((await landed()).report.verification).toEqual(delivery);
});

it('records delivery.review none, with a note, when no time is left to attempt the declared review', async () => {
  const run = await rounds({ runDurationMs: 100, commands: [verify], review: true }, { turns: [{ write: 'one', ms: 100 }] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'none' } });
  expect(run.events).toEqual(['author one', 'Verify one exit 0']);
  const status = await run.status();
  expect(status.advisoryFindings?.map(item => item.text)).toEqual(['The brief asks for a review; none was attempted.']);
  expect(status.deliveryPaths).not.toHaveProperty('reviews');
});

it.each([['before launch', 'none'], ['after launch', 'unavailable']] as const)(
  'labels a review cancelled %s by the launch record: delivery.review %s', async (cancelled, review) => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify], review: true }, { turns: [{ write: 'one' }], review: { cancelled } });
  expect(await run.interrupted()).toMatchObject({ ok: false });
  expect(await run.status()).toMatchObject({ status: 'cancelled', delivery: { check: 'passed', review } });
});

it('runs no review unless the brief declares one', async () => {
  const run = await rounds({ commands: [verify] }, { turns: [{ write: 'one' }] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'none' } });
  expect(run.events).toEqual(['author one', 'Verify one exit 0']);
});

it.each([['runDurationMs', 100_000], ['no runDurationMs', undefined]] as const)(
  'checks the tree of an author session that ended without a final answer like any other round, with %s', async (_name, runDurationMs) => {
  const run = await rounds({ ...(runDurationMs ? { runDurationMs } : {}), commands: [verify], results },
    { turns: [{ write: 'one', ending: 'invalid_answer' }, { write: 'two', ending: 'invalid_answer' }], fails: tree => tree === 'one' });
  if (!runDurationMs) {
    expect(await run.run()).toMatchObject({ status: 'parked', reason: 'attempt_failed' });
    expect(run.events).toEqual(['author one', 'Verify one exit 1']);
    return;
  }
  // No answer means no author claim; the check alone decides.
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' } });
  expect(run.events).toEqual(['author one', 'Verify one exit 1', 'author two', 'Verify two exit 0']);
  expect(await run.status()).not.toHaveProperty('authorResult');
});

const resume = async () => f.append(f.control, [{ type: 'control_intent', intent: { id: 'Resume', kind: 'resume', run: 'Run', unit: f.launch.unit,
  expectedCursor: (await f.projection()).cursor } }]);

it.each([
  ['a quota error, with a run duration', { ending: 'quota' as const }, { runDurationMs: 100_000, commands: [verify] }],
  ['a quota error, with no required command', { ending: 'quota' as const }, { runDurationMs: 100_000 }],
  ['an author that edits nothing, with a run duration', {}, { runDurationMs: 100_000, commands: [verify] }],
  ['an author that edits nothing, with no run duration', {}, { commands: [verify] }],
] as const)('parks a round that leaves the tree it was given without a passing check: %s', async (_name, turn, brief) => {
  const checked = 'commands' in brief;
  const run = await rounds(brief, { turns: [turn, { write: 'two' }], fails: tree => tree === 'start' });
  const parked = await run.run();
  expect(parked).toMatchObject({ status: 'parked', reason: 'attempt_failed' });
  expect(parked.detail).toContain(checked
    ? `Round 1: the check failed and the author session (${'ending' in turn ? turn.ending : 'delivered'}) left the tree unchanged.\nVerify: exit 1\nVerify saw start`
    : 'Round 1: there is no check and the author session (quota) gave no final answer.\nThe brief declares no required command.');
  expect(parked).not.toHaveProperty('delivery');
  expect(run.events).toEqual(['author edits nothing', ...(checked ? ['Verify start exit 1'] : [])]);
  await resume();
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: checked ? 'passed' : 'none' } });
  expect(run.events.slice(checked ? 2 : 1)).toEqual(['author two', ...(checked ? ['Verify two exit 0'] : [])]);
});

/** A pass that asks to improve, a round that breaks the tree and a round that then changes nothing. */
const stuckAfterPass = () => rounds({ runDurationMs: 100_000, commands: [verify], results, review: true },
  { turns: [{ write: 'one', result: 'better' }, { write: 'broken', result: 'done' }, { result: 'done' }], fails: tree => tree === 'broken' });

it('parks an unchanged failing round although an earlier tree passed; land then delivers the tree that passed', async () => {
  const run = await stuckAfterPass();
  const parked = await run.run();
  expect(parked).toMatchObject({ status: 'parked', reason: 'attempt_failed' });
  expect(parked.detail).toContain('Round 3: the check failed and the author session (delivered) left the tree unchanged.\nVerify: exit 1\nVerify saw broken');
  expect(parked.detail).toContain('flowcrew land Run delivers the last tree that passed the check.');
  expect(run.events).toEqual(['author one', 'Verify one exit 0', 'author broken', 'Verify broken exit 1', 'author edits nothing',
    'Verify broken exit 1']);
  expect(await run.tree()).toBe('broken');
  const { report, delivered } = await landed();
  expect(report).toMatchObject({ state: 'reclaimed', verification: { check: 'passed', review: 'none' } });
  expect(delivered).toBe('one');
});

it('delivers the tree that passed when the resume of a parked run comes after the run duration is gone', async () => {
  const run = await stuckAfterPass();
  expect(await run.run()).toMatchObject({ status: 'parked' });
  await resume();
  run.expire();
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed', review: 'none' },
    detail: 'Run time limit reached. Delivery is the tree of round 1, which passed the check.' });
  expect(run.sent).toHaveLength(3);
  expect(await run.tree()).toBe('one');
});

it('lands a run with no required command that parked for want of a final answer, with no check to report', async () => {
  const run = await rounds({ runDurationMs: 100_000, review: true }, { turns: [{ ending: 'quota' }] });
  await writeFile(join(f.project, 'delivery'), 'as it was');
  expect(await run.run()).toMatchObject({ status: 'parked', reason: 'attempt_failed' });
  const { report, delivered } = await landed();
  expect(report).toMatchObject({ state: 'reclaimed', verification: { check: 'none', review: 'none' } });
  expect(await run.status()).toMatchObject({ status: 'incomplete', stopReason: 'attempt_failed' });
  expect(delivered).toBe('as it was');
});

it.each([['a required command', [verify], 'not_passed', 'command_nonzero', 'No round passed the check.'],
  ['no required command', [], 'none', 'attempt_failed', 'No final answer vouches for the tree.']] as const)(
  'delivers by the time-up rule when the resume comes after the run duration is gone, with %s', async (_name, commands, check, reason, why) => {
  const run = await rounds({ runDurationMs: 100_000, commands: [...commands] }, { turns: [{ ending: 'quota' }], fails: () => true });
  expect(await run.run()).toMatchObject({ status: 'parked', reason: 'attempt_failed' });
  await resume();
  run.expire();
  const outcome = await run.run();
  expect(outcome).toMatchObject({ status: 'incomplete', reason, delivery: { check, review: 'none' } });
  expect(outcome.detail).toContain(`Run time limit reached. ${why} Delivery is the current tree.`);
  // No further author and no further check: the round already recorded is what the delivery is judged by.
  expect(run.sent).toHaveLength(1);
  expect(run.events).toEqual(['author edits nothing', ...(commands.length ? ['Verify start exit 1'] : [])]);
});

it('delivers the passing tree when a session after a pass changes nothing, instead of improving on', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify], results },
    { turns: [{ write: 'one', result: 'better' }, { result: 'better' }] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' },
    detail: 'Delivery is the tree of round 2, which passed the check.' });
  expect(run.events).toEqual(['author one', 'Verify one exit 0', 'author edits nothing', 'Verify one exit 0']);
});

it('tells an unchanged round from the pinned tree, not from what the session wrote or a round record says', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify] },
    { turns: [{ write: 'same' }], fails: () => true });
  await writeFile(join(f.project, 'delivery'), 'same');
  const parked = await run.run();
  expect(parked).toMatchObject({ status: 'parked' });
  expect(parked.detail).toContain('left the tree unchanged');
  const p = await f.projection();
  expect(p.checkpoints[0].tree).toBe(p.attempts[0].before);
  expect(Object.keys(p.rounds![0]).sort()).toEqual(['address', 'check', 'checkpoint', 'round']);
});

it('with no required command, delivers on a final answer even when the session changed nothing', async () => {
  const run = await rounds({ runDurationMs: 100_000 }, { turns: [{}] });
  await writeFile(join(f.project, 'delivery'), 'already there');
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'none', review: 'none' } });
  expect(run.events).toEqual(['author edits nothing']);
});

it.each([['runDurationMs', 100_000], ['no runDurationMs', undefined]] as const)(
  'with no required command, parks a session that wrote part of its work and gave no final answer, with %s', async (_name, runDurationMs) => {
  const run = await rounds(runDurationMs ? { runDurationMs } : {}, { turns: [{ write: 'half', ending: 'provider_unknown' }] });
  const parked = await run.run();
  expect(parked).toMatchObject({ status: 'parked', reason: 'attempt_failed' });
  expect(parked.detail).toContain('there is no check and the author session (provider_unknown) gave no final answer');
  expect(run.events).toEqual(['author half']);
});

it('with no required command, ends incomplete with the current tree when the run limit stopped the session', async () => {
  const run = await rounds({ runDurationMs: 100 }, { turns: [{ write: 'half', ms: 100, ending: 'time_box' }] });
  expect(await run.run()).toMatchObject({ status: 'incomplete', reason: 'attempt_failed', delivery: { check: 'none', review: 'none' } });
  expect(await run.tree()).toBe('half');
});

const frozen = { inputs: [{ id: 'Frozen', path: 'frozen', kind: 'file' as const, frozen: true }], commands: [verify] };

it.each(['the author', 'a required command'] as const)(
  'passes the check on the restored tree when %s changed a frozen input and every required command exits 0', async who => {
  const run = await rounds(frozen, who === 'the author' ? { turns: [{ write: 'one', thaws: true }] }
    : { turns: [{ write: 'one' }], thaws: true });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' } });
  expect((await f.projection()).rounds?.map(round => round.check)).toEqual(['passed']);
  await expect(access(join(f.project, 'frozen'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await run.tree()).toBe('one');
});

it('keeps the claim of a final answer when settlement restores a frozen input the session changed', async () => {
  const run = await rounds({ ...frozen, runDurationMs: 100_000, results },
    { turns: [{ write: 'one', result: 'better', thaws: true }, { write: 'two', result: 'done', thaws: true }] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' } });
  // The claim of the first session asked for the second; the claim of the delivered one is reported.
  expect(run.events.filter(event => event.startsWith('author'))).toEqual(['author one', 'author two']);
  expect((await f.projection()).attempts.map(attempt => attempt.ending)).toEqual(['isolation_failure', 'isolation_failure']);
  expect(await run.status()).toMatchObject({ authorResult: 'done' });
});

it('without runDurationMs, a pass delivers even when the author claims a continue result', async () => {
  const run = await rounds({ commands: [verify], results }, { turns: [{ write: 'one', result: 'better' }] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' } });
  expect(run.events).toEqual(['author one', 'Verify one exit 0']);
  // The author is not offered a further round that would not happen.
  expect(run.sent[0].message).toContain('## Results\n\n- better: Improve further.\n- done: Nothing left to improve.');
  expect(await run.status()).toMatchObject({ authorResult: 'better' });
});

it('keeps improving after a pass while time remains and delivers the last tree that passed, not the later failing one', async () => {
  const run = await rounds({ runDurationMs: 100, commands: [verify], results },
    { turns: [{ write: 'one', ms: 30, result: 'better' }, { write: 'two', ms: 30, result: 'better' }, { write: 'broken', ms: 40, result: 'better' }],
      fails: tree => tree === 'broken' });
  const outcome = await run.run();
  expect(outcome).toMatchObject({ status: 'complete', delivery: { check: 'passed' }, detail: 'Run time limit reached. Delivery is the tree of round 2, which passed the check.' });
  expect(run.events).toEqual(['author one', 'Verify one exit 0', 'author two', 'Verify two exit 0', 'author broken', 'Verify broken exit 1']);
  // A passing round hands the next author no history at all: every session is an author's and holds no section about a round before it.
  expect(run.sent.map(item => item.request.stage.purpose)).toEqual(['work', 'work', 'work']);
  expect(run.sent[1].message.match(/^## .*$/gm)).toEqual(['## Criteria', '## Results', '## Declared outputs', '## Declared commands',
    '## Remaining time', '## Working copy']);
  expect(await run.tree()).toBe('two');
  const { delivered } = await landed();
  expect(delivered).toBe('two');
});

it('stops keeping on as soon as the author claims a result without continue, and reports that label as the author\'s claim', async () => {
  const run = await rounds({ runDurationMs: 100_000, commands: [verify], results },
    { turns: [{ write: 'one', result: 'better' }, { write: 'two', result: 'done' }] });
  expect(await run.run()).toMatchObject({ status: 'complete', delivery: { check: 'passed' } });
  expect(run.events.filter(event => event.startsWith('author'))).toEqual(['author one', 'author two']);
  expect(await run.status()).toMatchObject({ delivery: { check: 'passed' }, authorResult: 'done' });
});

/** A returned reply is settled before any observation fault surfaces; a throwing port is rethrown unchanged with no end-of-activity
 * observation. The activation boundary owns the diagnostic. */
const fault = (name: string) => new Error(`Synthetic ${name}: 中文 / exact\nsecond line`);

/** One author session on the work stage, with hooks into the observation port and the attempt port. */
function dispatch() {
  const {ports} = workflowFixture(f), native = ports.attempt, publish = ports.publishStatus;
  const events: string[] = [], ended: string[] = [], awaiting: (() => void)[] = [];
  let calls = 0, onObserve: (state: string) => void = () => undefined;
  ports.publishStatus = async (...args) => {
    events.push('publish');
    const status = await publish(...args);
    for (const published of awaiting.splice(0)) published();
    return status;
  };
  ports.recordActivity = activity => {
    onObserve(activity.state);
    if (activity.state === 'ended') { events.push('ended'); ended.push(activity.stage); }
  };
  return {ports, events, ended, native, calls: () => calls,
    /** Resolves when the next publication has finished. */
    published: () => new Promise<void>(resolve => { awaiting.push(resolve); }),
    /** `member` replaces the author port. */
    member: (member: typeof native) => {
      ports.attempt = async request => {
        calls++;
        const reply = await member(request);
        events.push('return');
        return reply;
      };
    },
    observing: (hook: (state: string) => void) => { onObserve = hook; },
    run: () => runWorkflow({writer:f.execution,scope:f.scope,ports,abort:new AbortController().signal}) };
}

/** Takes over the engine's 5 s observation cadence: `fire` runs one tick now and returns when its observation is over. A tick that
 * observes ends with a publication (`published`); a tick whose observation throws has only microtasks left to run. */
function manualTimer() {
  const real = globalThis.setInterval;
  let tick: (() => void) | undefined;
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 5000) return (real as (...args: unknown[]) => ReturnType<typeof setInterval>)(handler, ms, ...rest);
    tick = handler;
    return real(() => undefined, 2 ** 30);
  }) as typeof setInterval);
  return {restore: () => spy.mockRestore(), fire: async (published?: () => Promise<void>) => {
    const done = published?.();
    tick!();
    await done;
    await new Promise(resolve => setImmediate(resolve));
  }};
}

/** The turn-end event a provider sends before its invocation returns. */
const turnEnd = (request: AttemptRequest) => request.live!.onActivity!({kind:'turn-end', at:new Date().toISOString(), summary:'Turn ended'});

/** A manual cadence that also ticks as the returned reply starts to settle; every tick is counted only if it observed the session. */
function tickAtSettlement(d: ReturnType<typeof dispatch>) {
  const timer = manualTimer(), settle = settlement.settle;
  let observations = 0;
  d.observing(() => { observations++; });
  const tick = async () => { const before = observations; await timer.fire(d.published); expect(observations).toBeGreaterThan(before); };
  vi.spyOn(settlement, 'settle').mockImplementation(async (...args) => {
    await tick();
    const settled = await settle(...args);
    d.events.push('settled');
    return settled;
  });
  return {tick, restore: timer.restore};
}

it('records the end of activity once when the provider reports its turn end and the cadence observes before its reply is settled', async () => {
  await resetFixture();
  const d = dispatch(), cadence = tickAtSettlement(d);
  d.member(async request => { turnEnd(request); await cadence.tick(); return d.native(request); });
  try { get(await d.run()); } finally { cadence.restore(); }
  expect(d.ended).toEqual(['work']);
  const before = d.events.slice(0, d.events.indexOf('ended'));
  expect(before).toContain('return');
  expect(before).toContain('settled');
});

it('records the end of activity once, after the session returned and its reply is settled', async () => {
  await resetFixture();
  const d = dispatch();
  d.member(d.native);
  get(await d.run());
  const first = d.events.indexOf('ended'), before = d.events.slice(0, first);
  expect(before.slice(before.lastIndexOf('return') + 1)).toContain('publish');
  expect(d.ended).toEqual(['work']);
});

it('settles the reply before an end-of-activity observation fault surfaces', async () => {
  await resetFixture();
  const d = dispatch(), error = fault('end observer fault');
  d.observing(state => { if (state === 'ended') throw error; });
  expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message});
  expect((await f.projection()).attempts).toHaveLength(1);
});

it('reports a throwing port unchanged without an end observation', async () => {
  await resetFixture();
  const d = dispatch(), cadence = tickAtSettlement(d), error = fault('port fault');
  // Even a session that throws has reported its turn end, and the cadence observes after it.
  d.member(async request => { turnEnd(request); await cadence.tick(); throw error; });
  try { expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message}); } finally { cadence.restore(); }
  expect(d.calls()).toBe(1);
  expect(d.ended).toEqual([]);
  expect((await f.projection()).attempts).toHaveLength(0);
});

it('reports an opening observation fault unchanged and never calls the port', async () => {
  await resetFixture();
  const d = dispatch(), error = fault('opening observer fault');
  d.observing(() => { throw error; });
  d.member(d.native);
  expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message});
  expect(d.calls()).toBe(0);
  expect(d.ended).toEqual([]);
  expect((await f.projection()).attempts).toHaveLength(0);
});

describe.each([['returned reply', false], ['failed reply', true]] as const)('a pending timer observation fault with a %s', (_name, failedReply) => {
  it('is reported after the returned reply is settled, without an end observation', async () => {
    await resetFixture();
    const timer = manualTimer(), d = dispatch(), error = fault('timer observer fault');
    let armed = false;
    d.observing(() => { if (armed) throw error; });
    d.member(async request => {
      const reply = await d.native(request);
      armed = true; await timer.fire(); armed = false;
      return failedReply ? {ok:false as const, kind:'unknown' as const, detail:'Synthetic failed reply'} : reply;
    });
    try { expect(await d.run()).toEqual({ok:false,kind:'unknown',detail:error.message}); } finally { timer.restore(); }
    expect(d.ended).toEqual([]);
    expect((await f.projection()).attempts).toHaveLength(failedReply ? 0 : 1);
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
