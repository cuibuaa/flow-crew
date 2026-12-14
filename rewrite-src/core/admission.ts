import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { appendEvents } from '../records/state.js';
import { readProjection } from '../records/state.js';
import { validateRecordRef } from '../records/evidence.js';
import { type Brief, type Id, type Result } from '../contract/brief.js';
import type { AdmittedPlan, Plan } from '../contract/plan.js';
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

/** Decide the fixed plan before setup creates resources. */
export function initialPlan(brief: Brief, roles: readonly Role[]): Result<AdmittedPlan> {
  if (brief.decompose) return invalid('Unsupported brief workflow: only the author and an optional review are supported');
  const plan = fixedPlan(brief), configured = roles.map(role => role.id);
  const missing = plan.stages.find(stage => !configured.includes(stage.role));
  if (missing) return invalid(`Unknown role id ${missing.role}; admissible role ids: ${configured.join(', ') || 'none'}`);
  return { ok: true, value: { plan, revision: newId(), digest: hash(JSON.stringify(plan)), executed: [] } };
}


/** The author, then the check over the required commands, then one review when the brief declares it. The roles are the configured
 * roles whose ids are `work` and `review`. Nothing here is written by a model. Non-required declared commands stay available to the
 * author without being run. */
export function fixedPlan(brief: Brief): Plan {
  const required = brief.commands.filter(command => command.required).map(command => command.id);
  return { stages: [
    { id: 'work', role: 'work', purpose: 'work', after: [], commands: required, instruction: 'Deliver the whole brief.' },
    ...(brief.review ? [{ id: 'review', role: 'review', purpose: 'review' as const, after: ['work'], commands: [] }] : []),
  ] };
}
function same(left: unknown, right: unknown): boolean { return isDeepStrictEqual(left, right); }
function hash(value: string | Uint8Array): string { return createHash('sha256').update(value).digest('hex'); }
function newId(): Id { return `r_${randomUUID()}`; }
function invalid(detail: string): Result<never> { return { ok: false, kind: 'invalid', detail }; }
