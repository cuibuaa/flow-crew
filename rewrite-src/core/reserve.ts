import { isDeepStrictEqual } from 'node:util';
import { appendEvents, intervalOpen, reservationOpen, nextLifecycle } from '../records/state.js';
import { readCommand, reserveCommand } from '../records/state.js';
import type { Id, Result } from '../contract/brief.js';
import { type InvocationSite, type CommandKey, type CommandReceipt, type Conclusion, type Invocation, type Reservation, type RunProjection, type Writer } from '../contract/runtime.js';

/** Invocation ownership read from committed state; no numeric prepayment or allowance. */
export type InvocationAccount = Pick<RunProjection, 'run' | 'cursor' | 'status' | 'reservations' | 'intervals'>;

/** One identified invocation request; elapsed time is observation only. Value only; uncertain prior intervals block reservation. */
export type InvocationRequest = {
  readonly activeInterval: Id;
} & (
  | { readonly charge: Exclude<Invocation['charge'], 'command'>; readonly address: Extract<InvocationSite, { kind: 'stage' }>;
      readonly command?: never }
  | { readonly charge: 'command'; readonly address: InvocationSite; readonly command: { readonly id: Id; readonly key: CommandKey } }
);

/** Invocation reservation outcome, including committed reuse of an already committed command; never treats reservation uncertainty as absence. Value only. */
export type InvocationDecision =
  | { readonly kind: 'reserved'; readonly invocation: Invocation; readonly reservation: Reservation | null }
  | { readonly kind: 'reused'; readonly receipt: CommandReceipt }
  | { readonly kind: 'stop'; readonly conclusion: Conclusion };

/** Atomically identify one model invocation or command reservation; committed reuse never reexecutes. Retired numeric provenance is not enforced. Returns typed stop, or invalid/conflict/unavailable/unknown. */
export async function reserveInvocation(request: InvocationRequest, projection: InvocationAccount, writer: Writer): Promise<Result<InvocationDecision>> {
  if (request.address.run !== projection.run) return { ok: false, kind: 'invalid', detail: 'Invocation address mismatch' };
  if (projection.status === 'cancelled') return { ok: true, value: { kind: 'stop', conclusion: conclusion('cancelled', 'cancelled') } };
  if (nextLifecycle(projection.status, 'run') === null) return { ok: false, kind: 'conflict', detail: 'Inactive invocation' };
  const interval = projection.intervals.find(item => item.id === request.activeInterval);
  if (!interval || !intervalOpen(interval) || !isDeepStrictEqual(interval.owner, writer.owner))
    return { ok: false, kind: 'conflict', detail: 'No current owned execution interval' };
  const cursor = projection.cursor;
  if (request.charge === 'command') {
    const existing = await readCommand(writer.journal, request.command.key);
    if (!existing.ok) return existing;
    if (existing.value) return existing.value.state === 'committed'
      ? { ok: true, value: { kind: 'reused', receipt: existing.value.receipt } }
      : { ok: false, kind: 'unknown', detail: 'Command reservation unresolved' };
  }
  if (projection.reservations.some(reservationOpen))
    return { ok: false, kind: 'unknown', detail: 'Unsettled command reservation' };
  const invocation: Invocation = request.charge === 'command'
    ? { charge: 'command', address: request.address }
    : { charge: request.charge, address: request.address };
  if (request.charge === 'command') {
    const reserved = await reserveCommand(writer, cursor, request.command.id, request.command.key, invocation);
    if (!reserved.ok) return reserved;
    return reserved.value.state === 'committed'
      ? { ok: true, value: { kind: 'reused', receipt: reserved.value.receipt } }
      : reserved.value.state === 'uncertain' ? { ok: false, kind: 'unknown', detail: 'Uncertain command reservation' }
        : { ok: true, value: { kind: 'reserved', invocation: reserved.value.invocation, reservation: reserved.value } };
  }
  const committed = await appendEvents(writer, cursor, [{ type: 'invocation_reserved', invocation }]);
  return committed.ok ? { ok: true, value: { kind: 'reserved', invocation, reservation: null } } : committed;
}

function conclusion(status: Conclusion['status'], reason: Conclusion['reason']): Conclusion {
  return { status, reason, detail: reason };
}
