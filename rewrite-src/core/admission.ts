import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { appendEvents } from '../records/state.js';
import { readProjection } from '../records/state.js';
import { validateRecordRef } from '../records/evidence.js';
import { type Brief, type Id, type Result } from '../contract/brief.js';
import { planGraph, parsePlan, type AdmittedPlan, type Plan } from '../contract/plan.js';
import { parseLaunch, type Launch, type Role, type RunProjection, type Writer } from '../contract/runtime.js';
import type { ContentScope } from '../records/content.js';

/** Verify the exact approved brief/setup/runtime identities and commit `admitted` plus the initial plan in one transaction. The plan was decided once, before any effect, by `initialPlan`; this records it and decides nothing about it. Whether the project copy still matches the record is the launch's question (`start`/`resume`), not a second admission check. Returns invalid/conflict/unavailable/unknown. */
export async function admitLaunch(launch: Launch, admitted: AdmittedPlan, writer: Writer, scope: ContentScope): Promise<Result<RunProjection>> {
  const parsed = parseLaunch(launch);
  if (!parsed.ok) return parsed;
  launch = parsed.value;
  if (!same(scope.brief, launch.brief) || scope.layout.location.run !== launch.run || scope.layout.project !== launch.project
    || scope.journal.root !== writer.journal.root || !same(scope.inputBaseline, launch.setup.inputs) || !same(scope.outputBaseline, launch.setup.outputs))
    return invalid('Launch scope differs from approved setup');
  for (const ref of [...launch.setup.inputs, ...launch.setup.outputs]) {
    const evidence = await validateRecordRef(writer.journal, ref);
    if (!evidence.ok) return evidence;
  }
  const committed = await appendEvents(writer, null,
    [{ type: 'admitted', launch }, { type: 'plan_committed', plan: admitted }]);
  return committed.ok ? readProjection(writer.journal) : committed;
}

/** Decide the fixed graph before setup creates resources. */
export function initialPlan(brief: Brief, roles: readonly Role[]): Result<AdmittedPlan> {
  if (brief.decompose) return invalid('Unsupported brief workflow: only work, gate and repair are supported');
  return checkPlan(fixedPlan(brief), newId(), { roleIds: roles.map(role => role.id),
    commandIds: brief.commands.map(command => command.id) });
}


/** The fixed graph: one author, one independent gate over the required commands, and one repair stage the gate returns to. The roles are the configured roles whose ids are `work` and `gate`; a missing one is refused by `checkPlan`, which names the id. Nothing here is written by a model. Non-required declared commands stay available to the author and the gate without being run. */
export function fixedPlan(brief: Brief): Plan {
  return { stages: [
    { id: 'work', role: 'work', purpose: 'work', after: [], instruction: 'Deliver the whole brief.' },
    { id: 'gate', role: 'gate', purpose: 'gate', after: ['work'], commands: brief.commands.filter(command => command.required).map(command => command.id),
      repair: { stage: 'repair', returnsTo: 'gate' } },
    { id: 'repair', role: 'work', purpose: 'work', after: [],
      instruction: 'Fix the blocking findings of the gate\'s latest rejection at their cause, keep working what that review saw working, then verify both.' },
  ] };
}

function checkPlan(proposal: Plan, revision: Id, ids: { roleIds: readonly Id[]; commandIds: readonly Id[] }): Result<AdmittedPlan> {
  const parsed = parsePlan(proposal, ids);
  if (!parsed.ok) return parsed;
  const {stages, ancestors, gates, last} = planGraph(parsed.value);
  if (last.length !== 1) return invalid(`Graph requires one unique last delivery gate: last gates [${last.map(gate => gate.id).join(', ')}]; stages [${[...stages.keys()].join(', ')}]`);
  const normal = ancestors(last[0].id);
  const accounted = new Set(normal);
  for (const gate of gates) if (normal.has(gate.id) && gate.purpose === 'gate' && gate.repair)
    for (const id of ancestors(gate.repair.stage)) accounted.add(id);
  if ([...stages.keys()].some(id => !accounted.has(id))) return invalid(`Orphan stage outside delivery or repair cone: ${[...stages.keys()].filter(id => !accounted.has(id)).join(', ')}`);
  return { ok: true, value: { plan: parsed.value, revision, digest: hash(JSON.stringify(parsed.value)), executed: [] } };
}
function same(left: unknown, right: unknown): boolean { return isDeepStrictEqual(left, right); }
function hash(value: string | Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }
function newId(): Id { return `r_${randomUUID()}`; }
function invalid(detail: string): Result<never> { return { ok: false, kind: 'invalid', detail }; }
