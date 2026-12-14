import { expect, it } from 'vitest';
import type { AttemptReceipt, RunProjection } from '../dist-rewrite/contract/runtime.js';
import type { ReviewFinding, StageAnswer } from '../dist-rewrite/contract/answers.js';
import { deliveryFacts, deliveryPaths, reviewFailure, reviewHistory } from '../dist-rewrite/contract/delivery.js';
import { attemptStop, decideNext, deliveryConclusion } from '../dist-rewrite/core/decisions.js';
import { coreProjection } from './fixtures/rewrite-core-projection.js';

// The round routing and the delivery label are pure functions of recorded facts; each row authors those facts.
const tree = 'b'.repeat(64);
const preserved = { preserved: true, artifacts: [], detail: '' };
const failure = { reason: 'command_nonzero' as const, detail: 'Check: exit 1' };
const finding = (command = 'node check.mjs', output = 'expected 2, got 3'): ReviewFinding => ({ reason: 'Wrong total', command, output });

type Facts = {
  /** `lost` was launched and left no receipt; `unlaunched` was reserved and never reached the host. */
  checks?: ('passed' | 'failed' | 'none')[]; review?: 'none' | 'pending' | 'lost' | 'unlaunched' | ReviewFinding[] | AttemptReceipt['ending'];
  claim?: 'once' | 'again'; unchecked?: boolean;
  /** The review came after this many rounds; by default after all of them. */
  after?: number;
  /** The last round's author left the tree it was given. */
  still?: boolean;
  /** No author session gave a final answer. */
  silent?: boolean;
};
function run({ checks = [], review = 'none', claim, unchecked = false, after, still = false, silent = false }: Facts = {}): RunProjection {
  const p = coreProjection(), base = p.brief.declaration;
  const declaration = { ...base, results: [{ id: 'once', text: 'Once' }, { id: 'again', text: 'Again', continue: true }] };
  const brief = { ...p.brief, declaration };
  const stages = [...p.plan.plan.stages, ...(review === 'none' ? [] : [{ id: 'review', role: 'author', purpose: 'review' as const, after: ['work'], commands: [] }])];
  const attempt = (stage: string, name: string, answer: StageAnswer | undefined, ending: AttemptReceipt['ending'] = 'delivered'): AttemptReceipt => ({
    address: { run: p.run, stage, attempt: name, invocation: 1 }, ending, closure: 'dead', before: tree, after: tree, audit: p.brief.bytes,
    evidence: [], usage: { state: 'unknown', raw: [] }, inputChars: 1, ...(answer ? { answer } : {}) });
  const author = (name: string) => silent ? attempt('work', name, undefined, 'quota') : attempt('work', name, { kind: 'work',
    answer: { status: 'delivered', summary: '', caveats: [], remainingWork: [], blocks: null, ...(claim ? { result: claim } : {}) } });
  const attempts = checks.map((_, index) => author('Round' + (index + 1)));
  if (unchecked) attempts.push(author('Unchecked'));
  if (Array.isArray(review)) attempts.push(attempt('review', 'Review', { kind: 'review', answer: { summary: '', findings: review } }));
  else if (!['none', 'pending', 'lost', 'unlaunched'].includes(review)) attempts.push(attempt('review', 'Review', undefined, review as AttemptReceipt['ending']));
  if (after !== undefined) attempts.splice(after, 0, attempts.pop()!);
  const checkpoints = attempts.map((receipt, index) => ({ id: 'Checkpoint' + (index + 1), address: receipt.address, parent: null, state: 'safe' as const,
    manifest: p.brief.bytes, tree: still && receipt.address.attempt === 'Round' + checks.length ? tree : 'c'.repeat(64), brief: brief.digest, inputHashes: [],
    evidence: [] }));
  const invoked = [...attempts.map(receipt => receipt.address),
    ...(review === 'lost' || review === 'unlaunched' ? [{ run: p.run, stage: 'review', attempt: 'Unreturned', invocation: 1 }] : [])];
  return { ...p, brief, plan: { ...p.plan, plan: { stages } }, attempts, checkpoints,
    invocations: invoked.map(address => ({ charge: 'work' as const, address: { kind: 'stage' as const, ...address } })),
    rounds: checks.map((check, index) => { const at = attempts.findIndex(item => item.address.attempt === 'Round' + (index + 1));
      return { round: index + 1, address: attempts[at].address, checkpoint: 'Checkpoint' + (at + 1), check }; }) };
}
/** What the host launched: every reserved session except an unlaunched review. */
const labelled = (p: RunProjection, facts: Facts, attempts = p.attempts) => ({ stages: p.plan.plan.stages, rounds: p.rounds!, attempts,
  checkpoints: p.checkpoints, launched: p.invocations.flatMap(item => item.address.kind === 'stage'
    && !(facts.review === 'unlaunched' && item.address.attempt === 'Unreturned') ? [item.address] : []) });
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
  ['the check passed and the review has not run', { checks: ['passed'], review: 'pending' }, 100, 'review'],
  ['the review has no time left', { checks: ['passed'], review: 'pending' }, 0, 'deliver'],
  ['a failed check is never reviewed', { checks: ['failed'], review: 'pending' }, 100, 'work'],
  ['a reproducible failure asks for a round', { checks: ['passed'], review: [finding()] }, 100, 'work'],
  ['a reproducible failure with no time left', { checks: ['passed'], review: [finding()] }, 0, 'deliver'],
  ['a finding without output asks for nothing', { checks: ['passed'], review: [finding('node check.mjs', ' ')] }, 100, 'deliver'],
  ['a finding without a command asks for nothing', { checks: ['passed'], review: [finding('')] }, 100, 'deliver'],
  ['a review timeout is not repeated', { checks: ['passed'], review: 'time_box' }, 100, 'deliver'],
  ['an invalid review answer is not repeated', { checks: ['passed'], review: 'invalid_answer' }, 100, 'deliver'],
  ['a round changed the tree after a review with findings', { checks: ['passed', 'passed'], review: [finding()], after: 1 }, 100, 'review'],
  ['a round changed the tree after a review that left only notes', { checks: ['passed', 'passed'], review: [finding('', '')], after: 1 }, 100, 'deliver'],
  ['that changed tree has no run duration', { checks: ['passed', 'passed'], review: [finding()], after: 1 }, null, 'deliver'],
  ['that changed tree has no time left', { checks: ['passed', 'passed'], review: [finding()], after: 1 }, 0, 'deliver'],
  ['that changed tree fails the check', { checks: ['passed', 'failed'], review: [finding()], after: 1 }, 100, 'work'],
  ['the round after the findings changed nothing', { checks: ['passed', 'passed'], review: [finding()], after: 1, still: true }, 100, 'deliver'],
  ['a later review reports findings again', { checks: ['passed', 'passed'], review: [finding()] }, 100, 'work'],
  ['a round changed the tree after a review with no findings', { checks: ['passed', 'passed'], review: [], after: 1 }, 100, 'deliver'],
  ['a round changed the tree after a review that gave no answer', { checks: ['passed', 'passed'], review: 'time_box', after: 1 }, 100, 'deliver'],
  ['a claim without continue ends at the pass', { checks: ['passed'], claim: 'once' }, 100, 'deliver'],
  ['a continue claim keeps improving after a pass', { checks: ['passed'], claim: 'again' }, 100, 'work'],
  ['a continue claim has no run duration to bound it: the pass delivers', { checks: ['passed'], claim: 'again' }, null, 'deliver'],
  ['continue stops when time is up', { checks: ['passed'], claim: 'again' }, 0, 'deliver'],
  ['continue needs a check to keep passing', { checks: ['none'], claim: 'again' }, 100, 'deliver'],
  ['a continue claim came with an unchanged tree: nothing more to add', { checks: ['passed', 'passed'], claim: 'again', still: true }, 100, 'deliver'],
  ['a session changed nothing and failed after a pass: only an operator resume reaches this', { checks: ['passed', 'failed'], still: true }, 100, 'work'],
  ['that earlier pass is not reviewed over a later failed round', { checks: ['passed', 'failed'], review: 'pending', still: true }, 100, 'work'],
  ['a session changed nothing and no tree has passed: only an operator resume reaches this', { checks: ['failed'], still: true }, 100, 'work'],
  ['with no required command, a final answer came with an unchanged tree', { checks: ['none'], still: true }, 100, 'deliver'],
  ['with no required command and no final answer: only an operator resume reaches this', { checks: ['none'], silent: true }, null, 'work'],
  ['with no required command and no final answer, time up', { checks: ['none'], silent: true }, 0, 'deliver'],
] as const)('next step when %s', (_name, facts, remaining, expected) => {
  expect(step(run(facts as unknown as Facts), remaining)).toBe(expected);
});

it('does not ask a second round for a review failure an author session has already answered', () => {
  const p = run({ checks: ['passed'], review: [finding()] });
  expect(reviewFailure(p)).toEqual([finding()]);
  const answered = { ...p.attempts[0], address: { ...p.attempts[0].address, attempt: 'Answer' } };
  expect(reviewFailure({ ...p, attempts: [...p.attempts, answered] })).toEqual([]);
});

it('keeps what every answered review reported with the round it followed', () => {
  // Each review saw the tree the round before it left.
  const p = run({ checks: ['passed', 'passed'], review: [finding()], after: 1 }), [first, review, second] = p.attempts;
  const left = (attempt: string) => (attempt === 'Round2' ? '2' : '1').repeat(64);
  const checkpoints = p.checkpoints.map(item => ({ ...item, tree: left(item.address.attempt) }));
  const seen = { ...review, before: left('Round1') };
  const again = { ...review, before: left('Round2'), address: { ...review.address, attempt: 'Again' },
    answer: { kind: 'review' as const, answer: { summary: '', findings: [finding('', '')] } } };
  const lost = { ...again, address: { ...review.address, attempt: 'Lost' }, answer: undefined };
  expect(reviewHistory({ ...p, checkpoints, attempts: [first, seen, second, again, lost] })).toEqual([
    { round: 1, findings: [finding()] }, { round: 2, findings: [finding('', '')] }]);
});

it('names one round for a review everywhere, although a later round left the tree it saw', () => {
  // The review followed round 1. Round 2 changed nothing; round 3 changed the tree.
  const p = run({ checks: ['passed', 'passed', 'passed'], review: [finding()], after: 1 });
  const checkpoints = p.checkpoints.map(item => ({ ...item, tree: item.address.attempt === 'Round3' ? 'c'.repeat(64) : tree }));
  const facts = deliveryFacts({ ...labelled({ ...p, checkpoints }, {}), required: true }, 'completed');
  expect(reviewHistory({ ...p, checkpoints }).map(review => review.round)).toEqual([1]);
  expect(facts.lastReview).toEqual({ round: 1, failures: 1, notes: 0 });
  expect(facts.notes[0]).toContain('(reported on the tree of round 1; not re-checked)');
});

it('names no round for a review whose tree no earlier round left', () => {
  const p = run({ checks: ['passed', 'passed'], review: [finding()], after: 1 });
  const checkpoints = p.checkpoints.map(item => ({ ...item, tree: 'd'.repeat(64) }));
  const facts = deliveryFacts({ ...labelled({ ...p, checkpoints }, {}), required: true }, 'completed');
  expect(reviewHistory({ ...p, checkpoints }).map(review => review.round)).toEqual([undefined]);
  expect(facts.lastReview).toEqual({ failures: 1, notes: 0 });
  expect(facts.notes[0]).toContain('(reported on an earlier tree; not re-checked)');
});

it('reads the attempts a bounded number of times however many reviews answered', () => {
  const p = run({ checks: ['passed'], review: [finding()] });
  const many = Array.from({ length: 64 }, () => p.attempts).flat();
  let reads = 0;
  const attempts = new Proxy(many, { get: (target, key, receiver) => {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  expect(deliveryPaths('/delivery', attempts).reviews).toBe('/delivery/reviews.json');
  expect(reviewHistory({ ...p, attempts })).toHaveLength(64);
  expect(reads).toBeLessThanOrEqual(2 * many.length);
});

it('gives pending guidance a round before delivery; the addressed native delivery releases it', () => {
  const p = run({ checks: ['passed'] }), address = p.attempts[0].address;
  const guide = { id: 'Guide', kind: 'guide' as const, run: p.run, unit: p.launch.unit, expectedCursor: p.cursor,
    intervention: { kind: 'guide' as const, address, content: p.brief.bytes } };
  expect(step({ ...p, intents: [guide] }, 100)).toBe('work');
  expect(step({ ...p, intents: [guide], guideDeliveries: [{ guide: 'Guide', invocation: address }] }, 100)).toBe('deliver');
});

it.each(['quota', 'time_box', 'invalid_answer'] as const)('checks the pinned tree of an author session ending %s and claims nothing for it', ending => {
  // As an attempt records it: only a final answer is an answer.
  const p = run({ checks: ['passed'], claim: 'again' }), receipt = { ...p.attempts[0], ending, answer: undefined };
  expect(step({ ...p, rounds: [], attempts: [receipt] }, 100)).toBe('check');
  const ended = { ...p, attempts: [receipt] };
  expect(step(ended, 100)).toBe('deliver');
  expect(deliveryFacts({ ...labelled(p, {}, [receipt]), required: true }, 'completed')).not.toHaveProperty('authorResult');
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
  ['review', 'provider_unknown', 'dead', undefined],
  ['review', 'quota', 'dead', undefined],
  ['review', 'time_box', 'dead', undefined],
  ['review', 'invalid_answer', 'dead', undefined],
  ['review', 'closure_unknown', 'unknown', { status: 'parked', reason: 'recovery_unknown' }],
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
  ['a failed round landed over an earlier pass', { checks: ['passed', 'failed'] }, 'command_nonzero', 'passed', 'none'],
  ['a review with no findings', { checks: ['passed'], review: [] }, 'completed', 'passed', 'no_failure'],
  ['a review note', { checks: ['passed'], review: [finding('')] }, 'completed', 'passed', 'no_failure'],
  ['a review finding with no required command', { checks: ['none'], review: [finding()] }, 'completed', 'none', 'failures'],
  ['a review timeout', { checks: ['passed'], review: 'time_box' }, 'completed', 'passed', 'unavailable'],
  ['an invalid review answer', { checks: ['passed'], review: 'invalid_answer' }, 'completed', 'passed', 'unavailable'],
  ['a declared review that was never attempted', { checks: ['passed'], review: 'pending' }, 'completed', 'passed', 'none'],
  ['a review the provider could not run', { checks: ['passed'], review: 'quota' }, 'completed', 'passed', 'unavailable'],
  ['a review that was launched and left no receipt', { checks: ['passed'], review: 'lost' }, 'completed', 'passed', 'unavailable'],
  ['a review that was reserved and never launched', { checks: ['passed'], review: 'unlaunched' }, 'cancelled', 'passed', 'none'],
  ['a failed check under a declared review that was never attempted', { checks: ['failed'], review: 'pending' }, 'command_nonzero', 'not_passed', 'none'],
] as const)('labels the delivery of %s', (_name, facts, reason, check, review) => {
  const p = run(facts as unknown as Facts);
  expect(deliveryFacts({ ...labelled(p, facts as unknown as Facts), required: check !== 'none' }, reason).delivery).toEqual({ check, review });
});

it('delivers a passing tree as complete and anything else as incomplete with the check output', () => {
  expect(deliveryConclusion(run({ checks: ['passed', 'failed'] }), preserved, true, failure))
    .toEqual({ status: 'complete', reason: 'completed', detail: 'Run time limit reached. Delivery is the tree of round 1, which passed the check.' });
  expect(deliveryConclusion(run({ checks: ['none'] }), preserved, false, failure))
    .toEqual({ status: 'complete', reason: 'completed', detail: 'Delivery is the tree of round 1; the brief declares no required command.' });
  expect(deliveryConclusion(run({ checks: ['failed'] }), preserved, true, failure)).toEqual({ status: 'incomplete', reason: 'command_nonzero',
    detail: 'Run time limit reached. No round passed the check. Delivery is the current tree.\nCheck: exit 1' });
  expect(deliveryConclusion(run({ checks: ['none'], silent: true }), preserved, true, { reason: 'attempt_failed', detail: 'No command' }))
    .toEqual({ status: 'incomplete', reason: 'attempt_failed',
      detail: 'Run time limit reached. No final answer vouches for the tree. Delivery is the current tree.\nNo command' });
  expect(deliveryConclusion(run({ checks: ['passed'] }), { preserved: false, artifacts: [], detail: 'Output missing: final.json' }, false, failure))
    .toEqual({ status: 'incomplete', reason: 'outputs_unpreserved', detail: 'Output missing: final.json' });
});
