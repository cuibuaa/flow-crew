import { ignoreRetired } from './retirement.mjs';
import { z } from 'zod';
import { idSchema, parseValue, type Id, type Ref, type Result } from './brief.js';
import { validatePlanContext, type PlanContext, type Stage } from './plan.js';

/** Name the four reviewer dispositions; core routes them without reclassifying narrative evidence. */
export type GateOutcome = 'accepted' | 'accepted_blocked' | 'rejected_repairable' | 'rejected_irreparable';
/** Carry pass/fail evidence; stored failures may carry the retired briefQuote. */
export type CriterionAnswer = { readonly status: 'pass'; readonly evidence: string }
  | { readonly status: 'fail'; readonly evidence: string; readonly briefQuote?: string };
/** Carry reported review evidence; only `class` is acted on, and findings never create a second routing channel. */
export interface Finding {
  readonly id: string; readonly paths: readonly string[]; readonly reason: string;
  readonly criterionIds: readonly string[]; readonly class: 'criterion_unmet' | 'regression' | 'advisory';
  /** Retired: stored findings may carry a brief quote or command evidence; new answers carry neither. */
  readonly briefQuote?: string; readonly commandEvidence?: Ref;
}
/** Report work delivery or declared obstacles; author claims cannot override the independent gate. */
export interface AuthorAnswer {
  readonly status: 'delivered' | 'blocked' | 'environment_gap'; readonly summary: string;
  readonly caveats: readonly string[]; readonly remainingWork: readonly string[];
  readonly blocks: null | { readonly criterionIds: readonly string[]; readonly paths: readonly string[] };
}
/** Report full-brief disposition and context-permitted result ID; schema enforces label presence/membership without interpreting it. */
export interface GateAnswer {
  readonly outcome: GateOutcome; readonly reason: string;
  readonly criteria: Readonly<Record<Id, CriterionAnswer>>; readonly findings: readonly Finding[];
  readonly remainingWork: readonly string[]; readonly result?: Id;
}
/** Bind an answer to its work or gate purpose. */
export type StageAnswer = { readonly kind: 'work'; readonly answer: AuthorAnswer }
  | { readonly kind: 'gate'; readonly answer: GateAnswer };
/** Supply engine-owned finite identities and topology-derived final scope; answer text cannot change this context. */
export interface AnswerContext extends PlanContext {
  readonly purpose: Stage['purpose']; readonly criterionIds: readonly Id[];
  readonly resultIds: readonly Id[]; readonly allowBlocked: boolean;
  readonly final: boolean; readonly revision: Id;
}
/** Expose one generated JSON schema and receiving parser; parsing returns invalid rather than making a product verdict. */
export interface AnswerSchema {
  readonly json: z.core.JSONSchema.JSONSchema;
  parse(value: unknown): Result<StageAnswer>;
}

const GATE_OUTCOMES: Record<GateOutcome, string> = {
  accepted: 'Every criterion passes and no blocking finding exists.',
  accepted_blocked: 'Accepted with an obstacle the brief allows.',
  rejected_repairable: 'A criterion fails or a regression exists, and the author can fix it.',
  rejected_irreparable: 'No repair can meet the brief.',
};

// Receiving is strict only where the engine acts: work status; gate outcome, criterion statuses, finding classes and result.
// The rest is only reported and is never refused or converted: a value of the asked shape is kept as sent; anything else is
// replaced without being read into, and the saved answer bytes keep what was sent.
const reported = <T extends z.ZodType>(shape: T, otherwise: z.output<T>) =>
  z.preprocess(value => shape.safeParse(value).success ? value : otherwise, shape);
const NOT_TEXT = '(not sent as text)';
const reportedText = reported(z.string(), NOT_TEXT);
const reportedList = reported(z.array(z.string()), [NOT_TEXT]);

/** Build one purpose/scope-bound generation and receiving grammar; bad context throws, bad answers return invalid, labels stay opaque. */
export function answerSchema(context: AnswerContext): AnswerSchema {
  // Context is engine-owned. Refuse ambiguous or noncanonical contexts before generation.
  validatePlanContext(context);
  for (const ids of [context.criterionIds, context.resultIds]) {
    if (new Set(ids).size !== ids.length || ids.some((id) => !idSchema.safeParse(id).success))
      throw new Error('Invalid answer context identity set');
  }
  if (!context.criterionIds.length || !idSchema.safeParse(context.revision).success)
    throw new Error('Missing criterion or revision context');
  const member = (ids: readonly Id[]) => ids.length ? z.enum(ids) : z.never();
  const evidenceText = reportedText.describe('What you ran or read and what it showed.');
  const pass = z.strictObject({ status: z.literal('pass'), evidence: evidenceText });
  const fail = z.strictObject({ status: z.literal('fail'), evidence: evidenceText });
  const paths = reportedList.describe('Literal paths of the files involved.');
  const criterionIds = reportedList.describe('The criteria affected.');
  const findingFields = z.object({
    id: reportedText.describe('A short identifier you choose.'), paths,
    reason: reportedText.describe('What is wrong and how you showed it.'), criterionIds,
  });
  const advisory = findingFields.extend({ class: z.literal('advisory').describe('Worth knowing; does not block acceptance.') });
  const finding = z.union([advisory, findingFields.extend({
    class: z.enum(['criterion_unmet', 'regression'])
      .describe('criterion_unmet: a criterion fails. regression: behaviour that worked before the change now breaks.'),
  })]);
  const author = z.strictObject({
    status: z.enum(['delivered', 'blocked', 'environment_gap'])
      .describe('delivered: the stage goal is met in the working copy and you saw it work. blocked: you could not meet it. environment_gap: a resource you are entitled to use is unavailable.'),
    summary: reportedText.describe('What you delivered, or why you could not: what you tried, the exact error, your suspected cause.'),
    caveats: reportedList.describe('What you skipped or could not verify, and any risk; empty when none.'),
    remainingWork: reportedList.describe('Work still to do; empty when none.'),
    blocks: reported(z.object({ criterionIds, paths }).nullable(), null)
      .describe('null unless status is blocked or environment_gap; then what the obstacle affects.'),
  });
  const gateBranch = (outcome: GateOutcome) => {
    const accepted = outcome === 'accepted' || outcome === 'accepted_blocked';
    const criterion = accepted ? pass : z.union([pass, fail]);
    const criteria = z.strictObject(Object.fromEntries(context.criterionIds.map((id) => [id, criterion])))
      .describe('One verdict per criterion.');
    const result = !context.final || !context.resultIds.length ? z.never().optional()
      : (accepted ? member(context.resultIds) : member(context.resultIds).optional()).describe('The brief result label that describes what was delivered.');
    const object = z.strictObject({
      outcome: z.literal(outcome), reason: reportedText.describe('The decisive evidence for the outcome, and what you did not check.'), criteria,
      findings: z.array(accepted ? advisory : finding).describe('Each defect, regression or advisory you found; empty when none.'),
      remainingWork: reportedList.describe('What must still happen before the brief is met; empty when none.'), result,
    }).describe(GATE_OUTCOMES[outcome]);
    // Receive-side only: the wire schema does not show it.
    return outcome !== 'rejected_repairable' ? object : object.refine(value => value.findings.some(item => item.class !== 'advisory'),
      { message: 'A repairable rejection must list at least one criterion_unmet or regression finding.', path: ['findings'] });
  };
  const branches = [gateBranch('accepted'), gateBranch('rejected_repairable'), gateBranch('rejected_irreparable')];
  if (context.allowBlocked) branches.push(gateBranch('accepted_blocked'));
  const schema = context.purpose === 'work'
    ? z.strictObject({ kind: z.literal('work'), answer: author })
    : z.strictObject({ kind: z.literal('gate'), answer: z.union(branches) });
  return { json: z.toJSONSchema(schema), parse: (value) => parseValue<StageAnswer>(schema, ignoreRetired(value, 'stageAnswer')) };
}
