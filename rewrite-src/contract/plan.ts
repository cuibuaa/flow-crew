import { ignoreRetired } from './retirement.mjs';
import { z } from 'zod';
import { idSchema, parseValue, type Immutable, type Hash, type Id, type Ref, type Result } from './brief.js';

/** Supply finite admissible role/command IDs; membership conveys no scheduling or acceptance decision. */
export interface PlanContext {
  readonly commandIds: readonly Id[];
  readonly roleIds: readonly Id[];
}
const workStage = z.strictObject({
  id: idSchema.describe('A stage id you choose; unique across the plan.'), role: idSchema.describe('The role that runs this stage.'),
  purpose: z.literal('work').describe('work: an author changes the working copy.'),
  after: z.array(idSchema).describe('Ids of the stages whose results this stage needs first; real prerequisites only.'),
  commands: z.array(idSchema).optional().describe('Declared commands to run before this stage.'),
  instruction: z.string().min(1).describe('The goal of this stage, as an outcome.'),
});
const gateStage = workStage.omit({ instruction: true }).extend({
  purpose: z.literal('gate').describe('gate: an independent reviewer judges the work.'), commands: z.array(idSchema)
    .describe('Declared commands whose results the reviewer receives.'),
  repair: z.strictObject({ stage: idSchema.describe('The work stage that runs again when this gate rejects repairably.'),
    returnsTo: idSchema.describe("This gate's own id: the repair returns to it.") }).optional()
    .describe('Where a repairable rejection sends the run.'),
});
/** A work or gate node with dependencies and an explicit repair route. */
export type Stage = Immutable<z.infer<typeof workStage> | z.infer<typeof gateStage>>;
/** Carry a proposed pending DAG; syntax validation and executable admission remain separate owners. */
export interface Plan { readonly stages: readonly Stage[] }
/** Bind an admitted graph revision to its digest and immutable executed evidence; cannot roll history back. */
export interface AdmittedPlan {
  readonly revision: Id; readonly plan: Plan; readonly digest: Hash; readonly executed: readonly Ref[];
}

/** Shared graph relations; structural parsing and executable admission decide their own invariants. */
export function planGraph(plan: Plan) {
  const stages = new Map(plan.stages.map(stage => [stage.id, stage]));
  const ancestors = (id: Id, seen = new Set<Id>()): Set<Id> => {
    if (seen.has(id)) return seen;
    seen.add(id);
    for (const parent of stages.get(id)?.after ?? []) ancestors(parent, seen);
    return seen;
  };
  const gates = plan.stages.filter(stage => stage.purpose === 'gate');
  return {stages, ancestors, gates, get last() {
    return gates.filter(gate => !gates.some(other => other.id !== gate.id && ancestors(other.id).has(gate.id)));
  }};
}

export function validatePlanContext(context: PlanContext): void {
  for (const ids of [context.commandIds, context.roleIds])
    if (new Set(ids).size !== ids.length || ids.some((id) => !idSchema.safeParse(id).success))
      throw new Error('Invalid plan context identity set');
}

/** Build the shared graph/membership schema; refuses graph violations while leaving frontier and delivery topology to core. */
export function planSchema(context: PlanContext) {
  validatePlanContext(context);
  // The refusal names the missing configured identity.
  const member = (kind: string, ids: readonly Id[]) => {
    const error = (issue: { input?: unknown }) => `Unknown ${kind} id ${String(issue.input)}; admissible ${kind} ids: ${ids.join(', ') || 'none'}`;
    return ids.length ? z.enum(ids, { error }) : z.never({ error });
  };
  const common = {
    commands: z.array(member('command', context.commandIds)).optional().describe('Declared commands to run before this stage.'),
    role: member('role', context.roleIds).describe('The role that runs this stage.'),
  };
  const stage = z.discriminatedUnion('purpose', [
    workStage.extend(common), gateStage.extend({ ...common,
      commands: z.array(member('command', context.commandIds)).describe('Declared commands whose results the reviewer receives.') }),
  ]);
  return z.strictObject({ stages: z.array(stage).min(1).describe('One unique last delivery gate must cover all ordinary work through its dependencies. Other stages must belong to a delivery or explicit repair cone. Repairs return to their rejecting gate.') }).superRefine((plan, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    const ids = plan.stages.map((v) => v.id);
    if (new Set(ids).size !== ids.length) fail(`Duplicate stage id: ${ids.join(', ')}`);
    const {stages,ancestors} = planGraph(plan);
    for (const stage of plan.stages) {
      for (const [label, values] of [['dependency', stage.after],
        ['command', stage.commands ?? []]] as const)
        if (new Set(values).size !== values.length) fail(`Duplicate ${label} in stage ${stage.id}: ${values.join(', ')}`);
      for (const predecessor of stage.after) if (!stages.has(predecessor)) fail(`Unknown dependency ${predecessor} in stage ${stage.id}`);
    }
    const visiting = new Set<Id>();
    const visited = new Set<Id>();
    function visit(id: Id): void {
      if (visiting.has(id)) { fail(`Dependency cycle at stage ${id}`); return; }
      if (visited.has(id)) return;
      visiting.add(id);
      for (const parent of stages.get(id)?.after ?? []) visit(parent);
      visiting.delete(id); visited.add(id);
    }
    for (const id of ids) visit(id);
    for (const stage of plan.stages) if (stage.purpose === 'gate' && stage.repair) {
      const target = stages.get(stage.repair.stage);
      if (!target || target?.purpose === 'gate') fail(`Repair target must be work: gate ${stage.id}, target ${stage.repair.stage}, returnsTo ${stage.repair.returnsTo}`);
      if (stage.repair.returnsTo !== stage.id) fail(`Repair must return to its rejecting gate: gate ${stage.id}, target ${stage.repair.stage}, returnsTo ${stage.repair.returnsTo}`);
      if (target && ancestors(target.id).has(stage.id)) fail(`Repair cannot depend on acceptance of its rejecting gate: gate ${stage.id}, target ${stage.repair.stage}, returnsTo ${stage.repair.returnsTo}`);
    }
  });
}
/** Parse one graph using finite context without choosing executable work. */
export function parsePlan(value: unknown, context: PlanContext): Result<Plan> {
  return parseValue(planSchema(context), ignoreRetired(value, 'plan'));
}
