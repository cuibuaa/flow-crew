import { expect, it } from 'vitest';
import type { AttemptReceipt, RunProjection } from '../dist-rewrite/contract/runtime.js';
import type { ReviewFinding, StageAnswer } from '../dist-rewrite/contract/answers.js';
import { deliveryFacts, reviewFailure } from '../dist-rewrite/contract/delivery.js';
import { attemptStop, decideNext, deliveryConclusion } from '../dist-rewrite/core/decisions.js';
import { coreProjection } from './fixtures/rewrite-core-projection.js';

// The round routing and the delivery label are pure functions of recorded facts; each row authors those facts.
const tree = 'b'.repeat(64);
const preserved = { preserved: true, artifacts: [], detail: '' };
const failure = { reason: 'command_nonzero' as const, detail: 'Check: exit 1' };
const finding = (command = 'node check.mjs', output = 'expected 2, got 3'): ReviewFinding => ({ reason: 'Wrong total', command, output });

type Facts = {
  checks?: ('passed' | 'failed' | 'none')[]; review?: 'none' | 'pending' | 'lost' | ReviewFinding[] | AttemptReceipt['ending'];
  claim?: 'once' | 'again'; unchecked?: boolean;
  /** The last round's author left the tree it was given. */
  still?: boolean;
};
function run({ checks = [], review = 'none', claim, unchecked = false, still = false }: Facts = {}): RunProjection {
  const p = coreProjection(), base = p.brief.declaration;
  const declaration = { ...base, results: [{ id: 'once', text: 'Once' }, { id: 'again', text: 'Again', continue: true }] };
  const brief = { ...p.brief, declaration };
  const stages = [...p.plan.plan.stages, ...(review === 'none' ? [] : [{ id: 'gate', role: 'author', purpose: 'gate' as const, after: ['work'], commands: [] }])];
  const attempt = (stage: string, name: string, answer: StageAnswer | undefined, ending: AttemptReceipt['ending'] = 'delivered'): AttemptReceipt => ({
    address: { run: p.run, stage, attempt: name, invocation: 1 }, ending, closure: 'dead', before: tree, after: tree, audit: p.brief.bytes,
    evidence: [], usage: { state: 'unknown', raw: [] }, inputChars: 1, ...(answer ? { answer } : {}) });
  const author = (name: string) => attempt('work', name, { kind: 'work', answer: { status: 'delivered', summary: '', caveats: [], remainingWork: [],
    blocks: null, ...(claim ? { result: claim } : {}) } });
  const attempts = checks.map((_, index) => author('Round' + (index + 1)));
  if (unchecked) attempts.push(author('Unchecked'));
  if (Array.isArray(review)) attempts.push(attempt('gate', 'Review', { kind: 'review', answer: { summary: '', findings: review } }));
  else if (!['none', 'pending', 'lost'].includes(review)) attempts.push(attempt('gate', 'Review', undefined, review as AttemptReceipt['ending']));
  const checkpoints = attempts.map((receipt, index) => ({ id: 'Checkpoint' + (index + 1), address: receipt.address, parent: null, state: 'safe' as const,
    manifest: p.brief.bytes, tree, brief: brief.digest, inputHashes: [], evidence: [] }));
  // A lost review was reserved and left no receipt.
  const invoked = [...attempts.map(receipt => receipt.address), ...(review === 'lost' ? [{ run: p.run, stage: 'gate', attempt: 'Lost', invocation: 1 }] : [])];
  return { ...p, brief, plan: { ...p.plan, plan: { stages } }, attempts, checkpoints,
    invocations: invoked.map(address => ({ charge: 'work' as const, address: { kind: 'stage' as const, ...address } })),
    rounds: checks.map((check, index) => ({ round: index + 1, address: attempts[index].address, checkpoint: 'Checkpoint' + (index + 1), check,
      ...(still && index === checks.length - 1 ? { unchanged: true as const } : {}) })) };
}
const step = (projection: RunProjection, remaining: number | null) => {
  const next = decideNext(projection, remaining);
  if (!next.ok) throw new Error(next.detail);
  return next.value.kind === 'stage' ? next.value.stage.purpose : next.value.kind;
};

it.each([
  ['nothing has run', {}, 100, 'work'],
  ['an author session ended and its check has not run', { unchecked: true }, 100, 'check'],
  ['the check is owed even when time is up', { unchecked: true }, 0, 'check'],
  ['the check failed with time left', { checks: ['failed'] }, 100, 'work'],
  ['the check failed with no time left', { checks: ['failed'] }, 0, 'deliver'],
  ['the check failed with no run duration: only an operator resume reaches this', { checks: ['failed'] }, null, 'work'],
  ['the check passed and no review is declared', { checks: ['passed'] }, 100, 'deliver'],
  ['no required command: deliver when the author stops', { checks: ['none'] }, 100, 'deliver'],
  ['the check passed and the review has not run', { checks: ['passed'], review: 'pending' }, 100, 'gate'],
  ['the review has no time left', { checks: ['passed'], review: 'pending' }, 0, 'deliver'],
  ['a failed check is never reviewed', { checks: ['failed'], review: 'pending' }, 100, 'work'],
  ['a reproducible failure asks for a round', { checks: ['passed'], review: [finding()] }, 100, 'work'],
  ['a reproducible failure with no time left', { checks: ['passed'], review: [finding()] }, 0, 'deliver'],
  ['a finding without output asks for nothing', { checks: ['passed'], review: [finding('node check.mjs', ' ')] }, 100, 'deliver'],
  ['a finding without a command asks for nothing', { checks: ['passed'], review: [finding('')] }, 100, 'deliver'],
  ['a review timeout is not repeated', { checks: ['passed'], review: 'time_box' }, 100, 'deliver'],
  ['an invalid review answer is not repeated', { checks: ['passed'], review: 'invalid_answer' }, 100, 'deliver'],
  ['the review runs once: the round it asked for passes', { checks: ['passed', 'passed'], review: 'time_box' }, 100, 'deliver'],
  ['a claim without continue ends at the pass', { checks: ['passed'], claim: 'once' }, 100, 'deliver'],
  ['a continue claim keeps improving after a pass', { checks: ['passed'], claim: 'again' }, 100, 'work'],
  ['a continue claim has no run duration to bound it: the pass delivers', { checks: ['passed'], claim: 'again' }, null, 'deliver'],
  ['continue stops when time is up', { checks: ['passed'], claim: 'again' }, 0, 'deliver'],
  ['continue needs a check to keep passing', { checks: ['none'], claim: 'again' }, 100, 'deliver'],
  ['a continue claim came with an unchanged tree: nothing more to add', { checks: ['passed', 'passed'], claim: 'again', still: true }, 100, 'deliver'],
  ['a session changed nothing and failed after a pass', { checks: ['passed', 'failed'], still: true }, 100, 'deliver'],
  ['that tree still owes its review', { checks: ['passed', 'failed'], review: 'pending', still: true }, 100, 'gate'],
  ['the same with no run duration: only an operator resume reaches this', { checks: ['passed', 'failed'], still: true }, null, 'work'],
  ['a session changed nothing and no tree has passed: only an operator resume reaches this', { checks: ['failed'], still: true }, 100, 'work'],
  ['with no required command, a first session changed nothing: only an operator resume reaches this', { checks: ['none'], still: true }, null, 'work'],
  ['with no required command, a later session changed nothing', { checks: ['none', 'none'], still: true }, null, 'deliver'],
] as const)('next step when %s', (_name, facts, remaining, expected) => {
  expect(step(run(facts as unknown as Facts), remaining)).toBe(expected);
});

it('does not ask a second round for a review failure an author session has already answered', () => {
  const p = run({ checks: ['passed'], review: [finding()] });
  expect(reviewFailure(p)).toEqual([finding()]);
  const answered = { ...p.attempts[0], address: { ...p.attempts[0].address, attempt: 'Answer' } };
  expect(reviewFailure({ ...p, attempts: [...p.attempts, answered] })).toEqual([]);
});

it('gives pending guidance a round before delivery; the addressed native delivery releases it', () => {
  const p = run({ checks: ['passed'] }), address = p.attempts[0].address;
  const guide = { id: 'Guide', kind: 'guide' as const, run: p.run, unit: p.launch.unit, expectedCursor: p.cursor,
    intervention: { kind: 'guide' as const, address, content: p.brief.bytes } };
  expect(step({ ...p, intents: [guide] }, 100)).toBe('work');
  expect(step({ ...p, intents: [guide], guideDeliveries: [{ guide: 'Guide', invocation: address }] }, 100)).toBe('deliver');
});

it.each(['quota', 'time_box', 'invalid_answer'] as const)('checks the pinned tree of an author session ending %s and claims nothing for it', ending => {
  const p = run({ checks: ['passed'], claim: 'again' }), receipt = { ...p.attempts[0], ending };
  expect(step({ ...p, rounds: [], attempts: [receipt] }, 100)).toBe('check');
  const ended = { ...p, attempts: [receipt] };
  expect(step(ended, 100)).toBe('deliver');
  expect(deliveryFacts({ stages: p.plan.plan.stages, rounds: p.rounds!, attempts: [receipt], invocations: p.invocations,
    checkpoints: p.checkpoints, required: true }, 'completed')).not.toHaveProperty('authorResult');
});

it('refuses to route over an open command reservation and routes again once it is closed', () => {
  const p = run({ unchecked: true });
  const reservation = { key: { tree, declaration: tree, inputHashes: [], context: tree }, identity: 'Check',
    invocation: { charge: 'command' as const, address: { kind: 'stage' as const, ...p.attempts[0].address } }, state: 'uncertain' as const };
  expect(decideNext({ ...p, reservations: [reservation] }, null))
    .toMatchObject({ ok: false, kind: 'unknown', detail: expect.stringContaining('flowcrew resume') });
  expect(step({ ...p, reservations: [{ ...reservation, state: 'closed-unmeasured' as const }] }, null)).toBe('check');
});

it.each([
  ['work', 'provider_unknown', 'dead', undefined],
  ['work', 'quota', 'dead', undefined],
  ['work', 'auth', 'dead', undefined],
  ['work', 'closure_unknown', 'unknown', { status: 'parked', reason: 'recovery_unknown' }],
  ['work', 'cancelled', 'dead', { status: 'cancelled', reason: 'cancelled' }],
  ['work', 'invalid_answer', 'dead', undefined],
  ['work', 'time_box', 'dead', undefined],
  ['gate', 'provider_unknown', 'dead', undefined],
  ['gate', 'quota', 'dead', undefined],
  ['gate', 'time_box', 'dead', undefined],
  ['gate', 'invalid_answer', 'dead', undefined],
  ['gate', 'closure_unknown', 'unknown', { status: 'parked', reason: 'recovery_unknown' }],
] as const)('a %s session ending %s (closure %s) stops the run only as stated', (purpose, ending, closure, expected) => {
  const p = coreProjection();
  const receipt: AttemptReceipt = { address: { run: p.run, stage: purpose, attempt: 'Attempt', invocation: 1 }, ending, closure,
    before: tree, after: tree, audit: p.brief.bytes, evidence: [], usage: { state: 'unknown', raw: [] }, inputChars: 1 };
  const settlement = { ok: true as const, value: { projection: p, stage: p.plan.plan.stages[0], receipt,
    frozen: { state: 'unchanged' as const, inputs: [], evidence: [] } } };
  const stop = attemptStop(p, receipt, settlement);
  if (expected) expect(stop).toMatchObject(expected);
  else expect(stop).toBeUndefined();
});

it.each([
  ['a passing tree', { checks: ['passed'] }, 'completed', 'passed', 'none'],
  ['no required command', { checks: ['none'] }, 'completed', 'none', 'none'],
  ['no passing tree', { checks: ['failed'] }, 'command_nonzero', 'not_passed', 'none'],
  ['a passing tree before a failed round', { checks: ['passed', 'failed'] }, 'completed', 'passed', 'none'],
  ['a failed check landed over an earlier pass', { checks: ['passed', 'failed'] }, 'command_nonzero', 'not_passed', 'none'],
  ['a review with no findings', { checks: ['passed'], review: [] }, 'completed', 'passed', 'clean'],
  ['a review finding', { checks: ['passed'], review: [finding('')] }, 'completed', 'passed', 'findings'],
  ['a review finding with no required command', { checks: ['none'], review: [finding()] }, 'completed', 'none', 'findings'],
  ['a review timeout', { checks: ['passed'], review: 'time_box' }, 'completed', 'passed', 'unavailable'],
  ['an invalid review answer', { checks: ['passed'], review: 'invalid_answer' }, 'completed', 'passed', 'unavailable'],
  ['a declared review that was never attempted', { checks: ['passed'], review: 'pending' }, 'completed', 'passed', 'none'],
  ['a review the provider could not run', { checks: ['passed'], review: 'quota' }, 'completed', 'passed', 'unavailable'],
  ['a review that was attempted and left no receipt', { checks: ['passed'], review: 'lost' }, 'completed', 'passed', 'unavailable'],
  ['a failed check under a declared review that was never attempted', { checks: ['failed'], review: 'pending' }, 'command_nonzero', 'not_passed', 'none'],
] as const)('labels the delivery of %s', (_name, facts, reason, check, review) => {
  const p = run(facts as unknown as Facts);
  expect(deliveryFacts({ stages: p.plan.plan.stages, rounds: p.rounds!, attempts: p.attempts, invocations: p.invocations,
    checkpoints: p.checkpoints, required: check !== 'none' }, reason).delivery).toEqual({ check, review });
});

it('delivers a passing tree as complete and anything else as incomplete with the check output', () => {
  expect(deliveryConclusion(run({ checks: ['passed', 'failed'] }), preserved, true, failure))
    .toEqual({ status: 'complete', reason: 'completed', detail: 'Run time limit reached. Delivery is the tree of round 1, which passed the check.' });
  expect(deliveryConclusion(run({ checks: ['none'] }), preserved, false, failure))
    .toEqual({ status: 'complete', reason: 'completed', detail: 'Delivery is the tree of round 1; the brief declares no required command.' });
  expect(deliveryConclusion(run({ checks: ['failed'] }), preserved, true, failure)).toEqual({ status: 'incomplete', reason: 'command_nonzero',
    detail: 'Run time limit reached. No round passed the check. Delivery is the current tree.\nCheck: exit 1' });
  expect(deliveryConclusion(run({ checks: ['passed'] }), { preserved: false, artifacts: [], detail: 'Output missing: final.json' }, false, failure))
    .toEqual({ status: 'incomplete', reason: 'outputs_unpreserved', detail: 'Output missing: final.json' });
});
