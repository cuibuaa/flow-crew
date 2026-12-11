import { nextLifecycle, reservationOpen, attemptOpen, pendingGuidance } from '../records/state.js';
import { readEvidence } from '../records/evidence.js';
import { isDeepStrictEqual } from 'node:util';
import type { AnswerContext } from '../contract/answers.js';
import type { Result } from '../contract/brief.js';
import type { Stage } from '../contract/plan.js';
import { claimedResult, leftUnchanged, passingRound, reviewFailure, vouched } from '../contract/delivery.js';
import type { RoundCheck } from '../contract/delivery.js';
import type { SettledFacts } from './settlement.js';
import type { AttemptReceipt, CommandReceipt, Conclusion, Journal, OutputReceipt, RunProjection } from '../contract/runtime.js';

// The run is a sequence of rounds: a fresh author session, then the check. Everything here reads typed facts only.

/** What the run does next. `check` runs the required commands on the tree an author session left. */
export type Next =
  | { readonly kind: 'check'; readonly receipt: AttemptReceipt }
  | { readonly kind: 'stage'; readonly stage: Stage; readonly context: AnswerContext }
  | { readonly kind: 'deliver' }
  | { readonly kind: 'stop'; readonly conclusion: Conclusion };

export function stageContext(projection: RunProjection, stage: Stage): AnswerContext {
  return {purpose:stage.purpose,revision:projection.plan.revision,
    criterionIds:projection.brief.declaration.criteria.map(item=>item.id),resultIds:projection.brief.declaration.results.map(item=>item.id)};
}

/** The one owner of round routing. `remainingMs` is what is left of `runDurationMs`, or null when the brief declares none. A round
 * the operator has to look at parks the run when it is recorded, so reaching this with one means the operator asked to go on.
 * Keeping on after a pass needs a run duration to bound it; without one, a pass delivers. */
export function decideNext(projection: RunProjection, remainingMs: number | null): Result<Next> {
  if (projection.status === 'cancelled' || projection.intents.some(intent => intent.kind === 'cancel'))
    return ok({ kind: 'stop', conclusion: { status: 'cancelled', reason: 'cancelled', detail: 'cancelled' } });
  if (projection.conclusion && nextLifecycle(projection.status, 'run') === null) return ok({ kind: 'stop', conclusion: projection.conclusion });
  if (projection.reservations.some(reservationOpen) || projection.attempts.some(receipt => attemptOpen(projection, receipt)))
    return { ok: false, kind: 'unknown', detail: `Unresolved execution facts; run flowcrew resume ${projection.run} to reconcile owned processes and accounting` };
  const author = projection.plan.plan.stages.find(stage => stage.purpose === 'work');
  const review = projection.plan.plan.stages.find(stage => stage.purpose === 'gate');
  if (!author) return { ok: false, kind: 'invalid', detail: 'The plan has no author stage' };
  const rounds = projection.rounds ?? [];
  const run = (stage: Stage): Result<Next> => ok({ kind: 'stage', stage, context: stageContext(projection, stage) });
  const latest = projection.attempts.findLast(receipt => receipt.address.stage === author.id);
  // Time is up: deliver by the one delivery choice; a command started now could only be cut at once.
  if (remainingMs !== null && remainingMs <= 0) return ok({ kind: 'deliver' });
  // However a session ended, once settlement has pinned the tree it left, that tree is checked.
  if (latest && projection.checkpoints.some(item => item.state === 'safe' && isDeepStrictEqual(item.address, latest.address))
    && !rounds.some(round => isDeepStrictEqual(round.address, latest.address))) return ok({ kind: 'check', receipt: latest });
  const round = rounds.at(-1);
  if (!round || !vouched(round.check, authorOf(projection, round)) || pendingGuidance(projection).length
    || remainingMs !== null && keepsImproving(projection)) return run(author);
  // The review runs once: one paid invocation, whatever became of it.
  if (review && !projection.invocations.some(item => item.address.kind === 'stage' && item.address.stage === review.id)) return run(review);
  if (reviewFailure(projection).length) return run(author);
  return ok({ kind: 'deliver' });
}

const authorOf = (projection: RunProjection, round: RoundCheck): AttemptReceipt | undefined =>
  projection.attempts.find(receipt => isDeepStrictEqual(receipt.address, round.address));

/** A passing round that changed the tree and whose author claimed a result declared with `continue: true`. Without a check there is
 * nothing to keep passing. */
function keepsImproving(projection: RunProjection): boolean {
  const round = projection.rounds?.at(-1);
  const author = round?.check === 'passed' ? authorOf(projection, round) : undefined;
  if (!author || leftUnchanged(projection.checkpoints, author)) return false;
  return projection.brief.declaration.results.some(item => item.id === claimedResult(author) && item.continue);
}

/** What a settled attempt does to the run; undefined means the rounds go on. How a session ended or what it answered never stops a
 * run: an author's tree goes to the check, and after the review the passing tree is still delivered. A session whose closure or
 * settlement is not proven parks for the operator. */
export function attemptStop(projection: RunProjection, receipt: AttemptReceipt,
  settlement: Result<SettledFacts>): Conclusion | undefined {
  const stop = (status: Conclusion['status'], reason: Conclusion['reason'], detail: string = reason): Conclusion => ({ status, reason, detail });
  if (projection.status === 'cancelled' || projection.intents.some(intent => intent.kind === 'cancel') || receipt.ending === 'cancelled')
    return stop('cancelled', 'cancelled');
  if (!settlement.ok) return stop('parked', 'recovery_unknown', `${settlement.kind}: ${settlement.detail}`);
  if (settlement.value.frozen.state === 'quarantined') return stop('failed', 'isolation_refused', 'Frozen restoration not proven');
  if (attemptOpen(projection, receipt)) return stop('parked', 'recovery_unknown');
  if (receipt.ending === 'isolation_failure' && !projection.checkpoints.some(checkpoint => checkpoint.state === 'safe'
    && isDeepStrictEqual(checkpoint.address, receipt.address))) return stop('failed', 'isolation_refused');
}

export const commandPassed = (receipt: CommandReceipt) => receipt.execution.state === 'complete' && receipt.execution.exit === 0;
const exitText = (receipt: CommandReceipt) => receipt.execution.state === 'complete' ? `exit ${receipt.execution.exit}`
  : `${receipt.execution.state} (${receipt.execution.reason})`;
/** The end of each stream is where a failing program says why; the whole streams stay in the records. */
const SHOWN = 2000;

type Failure = { reason: 'command_missing' | 'command_nonzero' | 'command_unfinished' | 'attempt_failed'; detail: string };

/** Why a round did not pass, with what the failing commands printed. With no required command the only failure is the author's. */
export async function checkFailure(journal: Journal, projection: RunProjection, receipts: readonly CommandReceipt[],
  detail?: string): Promise<Failure> {
  const required = projection.brief.declaration.commands.filter(command => command.required);
  const lines: string[] = detail ? [detail] : [];
  if (!required.length) lines.push('The brief declares no required command.');
  for (const command of required) {
    const receipt = receipts.find(item => item.command === command.id);
    if (!receipt) { lines.push(`${command.id}: no result`); continue; }
    if (commandPassed(receipt)) continue;
    const streams: string[] = [];
    for (const ref of [receipt.stdout, receipt.stderr]) {
      const bytes = await readEvidence(journal, ref);
      const text = bytes.ok ? new TextDecoder().decode(bytes.value).trimEnd() : `(unreadable: ${bytes.detail})`;
      if (text) streams.push(text.slice(-SHOWN));
    }
    lines.push([`${command.id}: ${exitText(receipt)}`, ...streams].join('\n'));
  }
  const reason: Failure['reason'] = !required.length ? 'attempt_failed'
    : receipts.some(item => item.execution.state === 'complete' && item.execution.exit !== 0) ? 'command_nonzero'
      : receipts.length < required.length ? 'command_missing' : 'command_unfinished';
  return { reason, detail: lines.join('\n') };
}

/** How a run with no further round ends. `failure` describes the last round and is used when nothing vouches for the delivery. */
export function deliveryConclusion(projection: RunProjection, outputs: OutputReceipt, timeUp: boolean, failure: Failure): Conclusion {
  const passing = passingRound(projection.rounds ?? []), last = projection.rounds?.at(-1), limit = timeUp ? 'Run time limit reached. ' : '';
  // With no required command nothing passes, so the current tree is delivered: the last round's, if its author vouched for it.
  const delivered = passing ?? (last && vouched(last.check, authorOf(projection, last)) ? last : undefined);
  if (!delivered) return { status: 'incomplete', reason: failure.reason, detail: limit
    + (failure.reason === 'attempt_failed' ? 'No final answer vouches for the tree.' : 'No round passed the check.')
    + ` Delivery is the current tree.\n${failure.detail}` };
  if (!outputs.preserved) return { status: 'incomplete', reason: 'outputs_unpreserved', detail: outputs.detail };
  return { status: 'complete', reason: 'completed', detail: `${limit}Delivery is the tree of round ${delivered.round}`
    + (delivered.check === 'none' ? '; the brief declares no required command.' : ', which passed the check.') };
}

/** The one owner of "this command's result stops the run for an operator": a receipt whose after-tree could not be pinned because
 * something outside its containment kept writing a declared output. The receipt, streams and the tree it left are kept; resume runs
 * the check again and cancel keeps the evidence. Every other receipt continues the run; a command that passes its time limit is not
 * stopped at all (see `onLimit`). */
export function commandPause(run: string, receipt: CommandReceipt): Conclusion | undefined {
  if (receipt.after !== undefined) return undefined;
  const ended = receipt.execution.state === 'complete' ? `exit ${receipt.execution.exit}` : receipt.execution.reason;
  return { status: 'parked', reason: 'command_unfinished',
    detail: `${receipt.command} ended (${ended}) but its outputs could not be pinned (${receipt.unpinned?.detail.trim()}); something outside its containment may still be writing to a declared output. Its receipt and streams are kept; stop the writer, then flowcrew resume ${run} runs the check again, or flowcrew cancel ${run} keeps the evidence.` };
}

function ok<T>(value: T): Result<T> { return { ok: true, value }; }
