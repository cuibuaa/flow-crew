import type { ReviewFinding } from './answers.js';
import type { Id } from './brief.js';
import type { Stage } from './plan.js';
import type { AttemptReceipt, CommandReceipt, Invocation, Reservation, RunProjection, StopReason } from './runtime.js';

// Facts read from the round records. The loop, the author input, the journal reducer and status share these; none keeps its own copy.

/** What the delivered tree is known to be, as two independent facts: whether it passed the required commands (`none` when the
 * brief declares none), and what the review said (`none` when no review was attempted; `unavailable` when one was and gave no
 * usable answer). Review findings may be about an earlier tree: nothing re-checks them. */
export interface Delivery {
  readonly check: 'passed' | 'not_passed' | 'none';
  readonly review: 'none' | 'clean' | 'findings' | 'unavailable';
}
export type Check = 'passed' | 'failed' | 'none';
/** One checked round: the author attempt, the tree it and the check left, and whether every required command exited zero.
 * `none` means the brief declares no required command. `unchanged` means the author left the tree it was given. `detail` notes what
 * the exit codes alone do not say. */
export interface RoundCheck {
  readonly round: number; readonly address: AttemptReceipt['address']; readonly checkpoint: Id;
  readonly check: Check; readonly unchanged?: true; readonly detail?: string;
}

type Address = AttemptReceipt['address'];
const sameAddress = (a: Address, b: Address): boolean =>
  a.run === b.run && a.stage === b.stage && a.attempt === b.attempt && a.invocation === b.invocation;

/** The round whose tree is delivered when the run ends by itself: the last one whose check passed or, with no required command, whose
 * author changed the tree. */
export const passingRound = (rounds: readonly RoundCheck[]): RoundCheck | undefined =>
  rounds.filter(round => round.check === 'passed' || round.check === 'none' && !round.unchanged).at(-1);

/** The latest receipt of each command the check of this author attempt ran. */
export function checkReceipts(reservations: readonly Reservation[], address: AttemptReceipt['address']): CommandReceipt[] {
  return [...new Map(reservations.flatMap(item => item.state === 'committed' && item.invocation.address.kind === 'stage'
    && sameAddress(item.invocation.address, address) ? [[item.identity, item.receipt] as const] : [])).values()];
}

export const reproducible = (findings: readonly ReviewFinding[]): ReviewFinding[] =>
  findings.filter(finding => finding.command.trim() !== '' && finding.output.trim() !== '');

/** The author's claim among the brief's result labels: only a session that returned a valid final answer made one. */
export const claimedResult = (receipt: AttemptReceipt | undefined): Id | undefined =>
  receipt?.ending === 'delivered' && receipt.answer?.kind === 'work' ? receipt.answer.answer.result : undefined;

/** A review is attempted once its invocation is reserved, whatever became of it. */
export const reviewAttempted = (invocations: readonly Invocation[], stage: Id): boolean => invocations.some(invocation =>
  invocation.charge !== 'command' && invocation.address.kind === 'stage' && invocation.address.stage === stage);

const verdictOf = (receipt: AttemptReceipt | undefined) =>
  receipt?.ending === 'delivered' && receipt.answer?.kind === 'review' ? receipt.answer.answer : undefined;

/** The reproducible failures the review reported that no author session has answered yet. */
export function reviewFailure(run: Pick<RunProjection, 'attempts' | 'plan'>): ReviewFinding[] {
  const review = run.attempts.filter(receipt => verdictOf(receipt) !== undefined).at(-1);
  const author = run.plan.plan.stages.find(stage => stage.purpose === 'work')?.id;
  if (!review || run.attempts.slice(run.attempts.indexOf(review) + 1)
    .some(receipt => receipt.address.stage === author && receipt.closure === 'dead')) return [];
  return reproducible(verdictOf(review)!.findings);
}

export interface DeliveryFacts {
  readonly delivery?: Delivery;
  /** The delivered round's author claim among the brief's result labels. */
  readonly authorResult?: Id;
  /** What the review reported, or why it reported nothing. */
  readonly notes: readonly string[];
}

/** Describe the delivered tree. `reason` is given only for an ended run; a required-command reason there means no passing tree
 * stands behind the delivery, so the current tree goes out as it is. */
export function deliveryFacts(run: { readonly stages: readonly Stage[]; readonly rounds: readonly RoundCheck[];
  readonly attempts: readonly AttemptReceipt[]; readonly invocations: readonly Invocation[]; readonly checkpoints: readonly { readonly id: Id; readonly tree: string }[];
  /** The brief declares a required command. */
  readonly required: boolean }, reason: StopReason | undefined): DeliveryFacts {
  const unchecked = reason === 'command_missing' || reason === 'command_nonzero' || reason === 'command_unfinished';
  const passing = unchecked ? undefined : passingRound(run.rounds);
  const shown = passing ?? run.rounds.at(-1);
  const gate = run.stages.find(stage => stage.purpose === 'gate');
  const review = gate && run.attempts.filter(receipt => receipt.address.stage === gate.id).at(-1);
  const verdict = verdictOf(review);
  const attempted = gate !== undefined && reviewAttempted(run.invocations, gate.id);
  const delivery: Delivery = { check: !run.required ? 'none' : passing ? 'passed' : 'not_passed',
    review: verdict ? verdict.findings.length ? 'findings' : 'clean' : attempted ? 'unavailable' : 'none' };
  if (!shown) return { ...(unchecked ? { delivery } : {}), notes: [] };
  const tree = run.checkpoints.find(item => item.id === shown.checkpoint)?.tree;
  const authorResult = claimedResult(run.attempts.find(receipt => sameAddress(receipt.address, shown.address)));
  const same = review?.before === tree;
  const notes = verdict ? verdict.findings.map(finding => `Review finding${same ? '' : ' (reported on an earlier tree; not re-checked)'}: ${finding.reason}`
    + (finding.command.trim() ? ` Command: ${finding.command} Output: ${finding.output}` : ''))
    : gate && reason ? [`The brief asks for a review; ${attempted ? 'it gave no usable answer' : 'none was attempted'}`
      + `${review ? ` (${review.ending})` : ''}.`] : [];
  return { ...(reason ? { delivery } : {}), ...(authorResult ? { authorResult } : {}), notes };
}
