import { countFindings, isFailure, reviewResult } from './status.mjs';
import type { ReviewFinding } from './answers.js';
import type { Id } from './brief.js';
import type { Stage } from './plan.js';
import type { AttemptReceipt, Checkpoint, CommandReceipt, Reservation, RunProjection, StopReason } from './runtime.js';

// Facts read from the round records. The loop, the author input, the journal reducer and status share these; none keeps its own copy.

/** What the delivered tree is known to be, as two independent facts: whether it passed the required commands (`none` when the
 * brief declares none), and whether the review reported a failure (`none` when no review was attempted; `unavailable` when one was
 * and gave no usable answer). It is the last review that answered; its tree can be an earlier one (`LastReview.round`). */
export interface Delivery {
  readonly check: 'passed' | 'not_passed' | 'none';
  readonly review: 'none' | 'no_failure' | 'failures' | 'unavailable';
}
/** Where a written delivery is. `directory` holds changes.patch, manifest.json, the declared outputs and, when a review answered,
 * `reviews`: what every answered review reported. */
export interface DeliveryPaths { readonly directory: string; readonly patch: string; readonly reviews?: string }
export const REVIEWS_FILE = 'reviews.json';
export const deliveryPaths = (directory: string, attempts: readonly AttemptReceipt[]): DeliveryPaths => ({ directory, patch: directory + '/changes.patch',
  ...(answeredReviews(attempts).length ? { reviews: `${directory}/${REVIEWS_FILE}` } : {}) });
export type Check = 'passed' | 'failed' | 'none';
/** One checked round: the author attempt, the tree it and the check left, and whether every required command exited zero.
 * `none` means the brief declares no required command. `detail` notes what the exit codes alone do not say. */
export interface RoundCheck {
  readonly round: number; readonly address: AttemptReceipt['address']; readonly checkpoint: Id;
  readonly check: Check; readonly detail?: string;
}

type Address = AttemptReceipt['address'];
export const addressKey = ({ run, stage, attempt, invocation }: Address): string => JSON.stringify([run, stage, attempt, invocation]);
const sameAddress = (a: Address, b: Address): boolean => addressKey(a) === addressKey(b);

/** The one delivery choice, for every path that delivers: the tree of the last round that passed the check; with none, the current
 * tree. */
export const passingRound = (rounds: readonly RoundCheck[]): RoundCheck | undefined =>
  rounds.filter(round => round.check === 'passed').at(-1);

/** What lets a run deliver a round's tree by itself: its check passed or, with no required command, its author gave a final answer. */
export const vouched = (check: Check, author: AttemptReceipt | undefined): boolean =>
  check === 'passed' || check === 'none' && author?.answer !== undefined;

/** The session left the tree it started from. The first checkpoint of its attempt is the one settlement pinned, before any command
 * wrote to the tree. */
export const leftUnchanged = (checkpoints: readonly Checkpoint[], author: AttemptReceipt): boolean =>
  checkpoints.find(item => sameAddress(item.address, author.address))?.tree === author.before;

/** The latest receipt of each command the check of this author attempt ran. */
export function checkReceipts(reservations: readonly Reservation[], address: AttemptReceipt['address']): CommandReceipt[] {
  return [...new Map(reservations.flatMap(item => item.state === 'committed' && item.invocation.address.kind === 'stage'
    && sameAddress(item.invocation.address, address) ? [[item.identity, item.receipt] as const] : [])).values()];
}

export interface CheckResult { readonly id: Id; readonly exit: number | null }
/** Each required command's exit code on the tree a stopped run stands for: an ended run's passing round, otherwise the
 * latest session of the stage that declares the commands. */
export function checkResults(run: { readonly required: readonly Id[]; readonly final: boolean; readonly rounds: readonly RoundCheck[];
  readonly sessions: readonly Address[]; readonly reservations: readonly Reservation[] }): CheckResult[] {
  const address = (run.final ? passingRound(run.rounds) : undefined)?.address ?? run.sessions.at(-1);
  const receipts = address ? checkReceipts(run.reservations, address) : [];
  return run.required.map(id => {
    const execution = receipts.find(receipt => receipt.command === id)?.execution;
    return { id, exit: execution?.state === 'complete' ? execution.exit : null };
  });
}

export const reproducible = (findings: readonly ReviewFinding[]): ReviewFinding[] => findings.filter(isFailure);

/** The author's claim among the brief's result labels. A receipt holds an answer only when the session returned a valid final one,
 * whatever settlement then made of its ending. */
export const claimedResult = (receipt: AttemptReceipt | undefined): Id | undefined =>
  receipt?.answer?.kind === 'work' ? receipt.answer.answer.result : undefined;

const verdictOf = (receipt: AttemptReceipt | undefined) => receipt?.answer?.kind === 'review' ? receipt.answer.answer : undefined;

/** Every review that answered, in order: the tree it saw, its place among the attempts and the round it saw: the latest
 * round checked before it that left that tree. A later round that changed nothing was not reviewed; no such round, none. */
export function answeredReviews(attempts: readonly AttemptReceipt[], rounds: readonly RoundCheck[] = [],
  checkpoints: readonly { readonly id: Id; readonly tree: string }[] = []) {
  const treeOf = new Map(checkpoints.map(item => [item.id, item.tree]));
  const checked = new Map(rounds.map(item => [addressKey(item.address), item]));
  const before: RoundCheck[] = [];
  return attempts.flatMap((receipt, index) => {
    const item = checked.get(addressKey(receipt.address)); if (item) before.push(item);
    const verdict = verdictOf(receipt);
    const round = verdict && before.filter(item => treeOf.get(item.checkpoint) === receipt.before).at(-1)?.round;
    return verdict ? [{ receipt, index, round, tree: receipt.before, findings: verdict.findings }] : [];
  });
}

/** What every answered review reported, each with the round it saw. */
export const reviewHistory = (run: Pick<RunProjection, 'attempts' | 'rounds' | 'checkpoints'>) =>
  answeredReviews(run.attempts, run.rounds, run.checkpoints).map(({ round, findings }) => ({ round, findings }));

/** The delivery facts an ended run recorded. Earlier recordings called any finding `findings`; the answers they stand on are kept. */
export function recordedDelivery(run: { readonly conclusion?: { readonly delivery?: Delivery }; readonly attempts: readonly AttemptReceipt[] }): Delivery | undefined {
  const recorded = run.conclusion?.delivery, last = answeredReviews(run.attempts).at(-1);
  return recorded && last ? { ...recorded, review: reviewResult(countFindings(last.findings)) } : recorded;
}

/** The reproducible failures the review reported that no author session has answered yet. */
export function reviewFailure(run: Pick<RunProjection, 'attempts' | 'plan'>): ReviewFinding[] {
  const review = answeredReviews(run.attempts).at(-1);
  const author = run.plan.plan.stages.find(stage => stage.purpose === 'work')?.id;
  return !review || run.attempts.slice(review.index + 1).some(receipt => receipt.address.stage === author && receipt.closure === 'dead')
    ? [] : reproducible(review.findings);
}

/** The latest review session reported a reproducible failure and an author session changed the tree since. */
export function reviewAgain(run: Pick<RunProjection, 'attempts' | 'plan' | 'checkpoints'>): boolean {
  const reviewer = run.plan.plan.stages.find(stage => stage.purpose === 'review')?.id;
  const review = answeredReviews(run.attempts).at(-1);
  if (!review || !reproducible(review.findings).length) return false;
  const later = run.attempts.slice(review.index + 1);
  return !later.some(receipt => receipt.address.stage === reviewer) && later.some(receipt => !leftUnchanged(run.checkpoints, receipt));
}

export interface ReviewedFinding { readonly text: string; readonly command: string; readonly output: string }
/** The last review that answered: the round whose tree it saw, how many failures it sent back to the author, and how many notes it left. */
export interface LastReview { readonly round?: number; readonly failures: number; readonly notes: number }
export interface DeliveryFacts {
  readonly delivery?: Delivery;
  readonly lastReview?: LastReview;
  /** The delivered round's author claim among the brief's result labels. */
  readonly authorResult?: Id;
  /** What the last review that answered reported, failures first; `text` says which it is, where and why. */
  readonly findings: readonly ReviewedFinding[];
  /** Those findings on one line each, or why there are none. */
  readonly notes: readonly string[];
}

/** Describe the delivered tree. `reason` is given only for an ended run. */
export function deliveryFacts(run: { readonly stages: readonly Stage[]; readonly rounds: readonly RoundCheck[];
  readonly attempts: readonly AttemptReceipt[]; readonly checkpoints: readonly { readonly id: Id; readonly tree: string }[];
  /** The attempts the host recorded a provider launch for. */
  readonly launched: readonly Address[];
  /** The brief declares a required command. */
  readonly required: boolean }, reason: StopReason | undefined): DeliveryFacts {
  const passing = passingRound(run.rounds);
  const shown = passing ?? run.rounds.at(-1);
  const reviewer = run.stages.find(stage => stage.purpose === 'review');
  const last = run.attempts.filter(receipt => receipt.address.stage === reviewer?.id).at(-1);
  const review = answeredReviews(run.attempts, run.rounds, run.checkpoints).at(-1);
  const attempted = run.launched.filter(address => address.stage === reviewer?.id).at(-1);
  const delivery: Delivery = { check: !run.required ? 'none' : passing ? 'passed' : 'not_passed',
    review: review ? reviewResult(countFindings(review.findings)) : attempted ? 'unavailable' : 'none' };
  if (!shown) return { ...(reason ? { delivery } : {}), findings: [], notes: [] };
  const treeOf = (round: RoundCheck) => run.checkpoints.find(item => item.id === round.checkpoint)?.tree;
  const authorResult = claimedResult(run.attempts.find(receipt => sameAddress(receipt.address, shown.address)));
  const round = review?.round, lastReview = review && { ...(round ? { round } : {}), ...countFindings(review.findings) };
  const seen = review?.tree === treeOf(shown) ? '' : ` (reported on ${round ? `the tree of round ${round}` : 'an earlier tree'}; not re-checked)`;
  const findings = (review?.findings ?? []).map(finding => ({ text: `Review ${isFailure(finding) ? 'failure' : 'note'}${seen}: ${finding.reason}`,
    command: finding.command, output: finding.output })).sort((a, b) => Number(isFailure(b)) - Number(isFailure(a)));
  const notes = findings.map(({ text, command, output }) => text + (command.trim() ? ` Command: ${command} Output: ${output}` : ''));
  const unanswered = !review ? `The brief asks for a review; ${attempted ? 'it gave no usable answer' : 'none was attempted'}`
    : attempted && !sameAddress(attempted, review.receipt.address) ? 'A later review gave no usable answer' : undefined;
  if (reviewer && reason && unanswered) notes.push(`${unanswered}${last === review?.receipt ? '' : ` (${last!.ending})`}.`);
  return { ...(reason ? { delivery } : {}), ...(lastReview ? { lastReview } : {}), ...(authorResult ? { authorResult } : {}), findings, notes };
}
