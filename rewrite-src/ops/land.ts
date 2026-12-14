import { grantOwner, observeController, waitForControllerExit } from '../host/process.js';
import { readPreparation, endPreparation, reconcileClaims, reclaimRecordOperations } from '../records/state.js';
import { reconcileRun } from './reconcile.js';
import { underControl } from './run.js';
import { recordOperation, claim, isFinal } from '../records/state.js';
import * as fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { idSchema, executionBoundary, parseValue } from '../contract/brief.js';
import { z } from 'zod';
import { openJournal, appendEvents } from '../records/state.js';
import { readProjection } from '../records/state.js';
import { deliveryDirectory, rawEvidence, reclaimTargets } from '../records/held.js';
import { checkFailure } from '../core/decisions.js';
import { checkReceipts, deliveryPaths, passingRound, recordedDelivery, type Delivery, type DeliveryPaths } from '../contract/delivery.js';
import type { Ref, Result } from '../contract/brief.js';
import { type AcceptedUnmetCriterion, type OutputReceipt, type RunLocation } from '../contract/runtime.js';
import type { ProcessPortsFactory, RunContext } from '../host/process.js';

/** Landing facts independent of product acceptance or any launcher ledger. */
export interface LandReport {
  readonly location: RunLocation;
  readonly state: 'reclaimed';
  readonly outputs: OutputReceipt;
  readonly executionBoundary: string;
  readonly evidence: readonly Ref[];
  readonly delivery?: string;
  readonly deliveryPaths?: DeliveryPaths;
  /** What the delivered tree is known to be; `delivery` is where it is. */
  readonly verification?: Delivery;
  readonly acceptedUnmet: readonly AcceptedUnmetCriterion[];
}

export interface UnmetAcceptance { readonly criterionId: string; readonly reason: string }

/** Free an ended run's bytes once its delivery is recorded. A run must be terminal, closed and held under its epochs; a run parked on a
 * round is ended here, and reconciliation writes the delivery an ended run still lacks, or land fails and nothing is deleted. */
export async function land(location: RunLocation, processFactory: ProcessPortsFactory,
  unitContext: RunContext, acceptUnmet: readonly UnmetAcceptance[] = []): Promise<Result<LandReport>> {
  if (!idSchema.safeParse(location.run).success) return refuse('invalid', 'Invalid land request');
  const requested = parseValue<readonly UnmetAcceptance[]>(z.array(z.strictObject({
    criterionId: idSchema, reason: z.string().refine(value => value.trim().length > 0, 'Acceptance needs a reason')
  })), acceptUnmet);
  if (!requested.ok) return requested;
  const initial = await openJournal(location, 'read'); if (!initial.ok) return initial;
  const current = await readProjection(initial.value); if (!current.ok) return current;
  return underControl(location, current.value.launch.unit, async ({journal, writer, claims}): Promise<Result<LandReport>> => {
    const unit = current.value.launch.unit;
    const process = processFactory(writer);
    const refreshed = await readProjection(journal);
    if (!refreshed.ok) return refreshed;
    let projection = refreshed.value;
    for (const entry of requested.value) if (!projection.brief.declaration.criteria.some(criterion => criterion.id === entry.criterionId))
      return refuse('invalid', 'Unknown frozen criterion: ' + entry.criterionId);
    const round = projection.rounds?.at(-1);
    if (projection.status === 'parked' && projection.conclusion?.reason === 'attempt_failed' && round) {
      const exited = await waitForControllerExit(unit, unitContext); if (!exited.ok) return exited;
      const failure = await checkFailure(journal, projection, checkReceipts(projection.reservations, round.address), round.detail);
      const passing = passingRound(projection.rounds ?? []);
      const concluded = await appendEvents(writer, projection.cursor, [{ type: 'lifecycle', conclusion: { status: 'incomplete',
        reason: failure.reason, detail: 'Landed a parked round. Delivery is '
          + (passing ? `the tree of round ${passing.round}, which passed the check.` : 'the current tree.') + `\n${failure.detail}` } }]);
      if (!concluded.ok) return concluded;
      const ended = await readProjection(journal); if (!ended.ok) return ended;
      projection = ended.value;
    }
    // A terminal controller can still flush review receipts. Judge acceptance before anything is written or deleted.
    if (requested.value.length && !projection.reclaimed && isFinal(projection.status)) {
      const exited = await waitForControllerExit(unit, unitContext); if (!exited.ok) return exited;
      const settled = await readProjection(journal); if (!settled.ok) return settled;
      projection = settled.value;
    }
    const gate = projection.attempts.map(attempt => attempt.answer).filter(answer => answer?.kind === 'gate').at(-1);
    const entries: AcceptedUnmetCriterion[] = [];
    for (const entry of requested.value) {
      const judged = gate?.answer.criteria[entry.criterionId];
      if (judged?.status === 'pass') return refuse('invalid', 'The latest recorded review passed criterion: ' + entry.criterionId);
      entries.push({ ...entry, status: judged?.status ?? 'not_assessed', evidence: judged?.evidence ?? 'not assessed', at: new Date().toISOString() });
    }
    if (!isFinal(projection.status)) return refuse('conflict',
      `Run is ${projection.status}, not finished; run flowcrew cancel ${location.run} first, then land it`);
    if (!projection.reclaimed) {
      // A recorded delivery does not prove closure: the run writes it before its controller exits. This also writes a missing one.
      const observed = await reconcileRun(writer, process, unitContext, claims, false); if (!observed.ok) return observed;
      const reconciled = await readProjection(journal); if (!reconciled.ok) return reconciled;
      projection = reconciled.value;
    }
    if (entries.length && (projection.reclaimed || projection.acceptedUnmet)) return refuse('conflict',
      'Acceptance is recorded once, on the first land. Repeat land without --accept-unmet to finish cleanup');
    if (!projection.reclaimed) {
      const targets = reclaimTargets(location.storeRoot, location.run, projection.launch);
      for (const path of [targets.project, join(journal.root, 'execution')]) {
        const held = await claim(path, unit, { database: location.database, holder: journal.root }); if (!held.ok) return held;
        claims.push(held.value);
      }
      if (entries.length) {
        const accepted = await appendEvents(writer, null, [{ type: 'unmet_accepted', entries }]); if (!accepted.ok) return accepted;
      }
      const deleted = await recordOperation<true>(journal, 'gc', { module: import.meta.url, method: 'reclaimTask',
        args: [journal, targets.project, targets.pin, targets.work] });
      if (!deleted.ok) return deleted;
      const completed = await appendEvents(writer, null, [{ type: 'reclaim_completed' }]); if (!completed.ok) return completed;
      const freed = await readProjection(journal); if (!freed.ok) return freed;
      projection = freed.value;
    }
    // Released external extents are recorded after the delivery and describe no delivery.
    const outputs = projection.outputs.findLast(receipt => !receipt.released)!, delivery = projection.delivery?.delivery,
      verification = recordedDelivery(projection);
    return { ok: true, value: { location, state: 'reclaimed', executionBoundary, outputs,
      evidence: [],
      ...(delivery ? { delivery, deliveryPaths: deliveryPaths(delivery, projection.attempts) } : {}),
      ...(verification ? { verification } : {}),
      acceptedUnmet: projection.acceptedUnmet ?? [] } };
  });
}
function refuse(kind: 'invalid' | 'conflict' | 'unavailable' | 'unknown', detail: string): Result<never> { return { ok: false, kind, detail }; }

export async function reclaimTask(journal: import('../contract/runtime.js').Journal, path: string, pin: string,
  workRoot: string): Promise<Result<true>> {
  try {
    const preparation = readPreparation(journal); if (!preparation.ok) return preparation;
    const current = preparation.value && !preparation.value.admitted ? { ok: true as const, value: preparation.value } : await readProjection(journal);
    if (!current.ok) return current;
    if (!current.value.delivery) return refuse('conflict', 'Reclaim requires a durable delivery');
    for (const target of [path, pin, workRoot]) {
      if (!lstatSync(target, { throwIfNoEntry: false })) continue;
      if (await fs.realpath(target) !== target) return refuse('invalid', 'Aliased path cannot be reclaimed: ' + target);
      // A directory a session or test left without owner write would stop the removal halfway.
      await grantOwner(target, 'rwx');
      const directory = await fs.open(dirname(target), 'r');
      try { await fs.rm(target, { recursive: true, force: true }); await directory.sync(); }
      finally { await directory.close(); }
    }
    // All raw evidence lives beneath the addressed journal; SQLite history and its status view stay.
    for (const target of rawEvidence(journal.root)) await fs.rm(target, { recursive: true, force: true });
    const directory = await fs.open(journal.root, 'r'); try { await directory.sync(); } finally { await directory.close(); }
    return { ok: true, value: true };
  } catch (error) { return refuse('unknown', 'Partial reclaim requires reconciliation: ' + String(error)); }
}

export const stillPreparing = (run: string) => `Run ${run} is still being prepared: setup has not finished. `
  + `Try again when flowcrew status ${run} shows pending; if setup was interrupted, flowcrew cancel ${run} ends the run`;

/** Non-admitted runs own only private preparation bytes; they never acquired permission to execute or deliver external outputs. */
export async function controlPreparation(location: RunLocation, command: string): Promise<Result<LandReport | { state: 'acknowledged' }>> {
  return underControl(location, null, async ({journal, writer, claims}): ReturnType<typeof controlPreparation> => {
    const state = readPreparation(journal); if (!state.ok) return state;
    if (!state.value || state.value.admitted) return refuse('conflict', 'Preparation already admitted; repeat the control');
    const { preparation, status, delivery: preserved } = state.value;
    if (status === 'preparing') {
      const owner = await observeController(preparation.owner);
      if (owner !== 'inactive') return refuse(owner === 'active' ? 'conflict' : 'unknown', stillPreparing(location.run));
    }
    if (!['cancel', 'land'].includes(command)) return refuse('conflict',
      `Run is ${status}: ${state.value.reason ?? 'setup has not completed'}; cancel and land it before a new setup`);
    const operations = await reclaimRecordOperations(journal); if (!operations.ok) return operations;
    const reconciled = await reconcileClaims(journal, claims); if (!reconciled.ok) return reconciled;
    const ended = await endPreparation(writer, 'cancelled', state.value.reason ?? 'Preparation cancelled');
    if (!ended.ok) return ended;
    if (command === 'cancel') return { ok: true, value: { state: 'acknowledged' } };
    const delivery = preserved?.delivery ?? deliveryDirectory(journal.root);
    if (!preserved) {
      await fs.mkdir(delivery, { recursive: true });
      const recorded = await appendEvents(writer, null,
        [{ type: 'delivery_preserved', at: new Date().toISOString(), delivery }]);
      if (!recorded.ok) return recorded;
    }
    const targets = reclaimTargets(location.storeRoot, location.run);
    const deleted = await recordOperation(journal, 'gc', { module: import.meta.url, method: 'reclaimTask',
      args: [journal, targets.project, targets.pin, targets.work] });
    if (!deleted.ok) return deleted;
    const completed = await appendEvents(writer, null, [{ type: 'reclaim_completed' }]);
    if (!completed.ok) return completed;
    return { ok: true, value: { location, state: 'reclaimed', executionBoundary,
      outputs: { preserved: true, artifacts: [], detail: 'Preparation never admitted; no workload outputs' }, evidence: [], delivery, acceptedUnmet: [] } };
  });
}
