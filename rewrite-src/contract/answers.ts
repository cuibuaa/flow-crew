import { ignoreRetired } from './retirement.mjs';
import { z } from 'zod';
import { idSchema, parseValue, type Id, type Ref, type Result } from './brief.js';
import type { Stage } from './plan.js';

/** The four dispositions of a gate verdict, as recorded by engines whose reviewer decided acceptance. Never produced now. */
export type GateOutcome = 'accepted' | 'accepted_blocked' | 'rejected_repairable' | 'rejected_irreparable';
export type CriterionAnswer = { readonly status: 'pass'; readonly evidence: string }
  | { readonly status: 'fail'; readonly evidence: string; readonly briefQuote?: string };
export interface Finding {
  readonly id: string; readonly paths: readonly string[]; readonly reason: string;
  readonly criterionIds: readonly string[]; readonly class: 'criterion_unmet' | 'regression' | 'advisory';
  readonly briefQuote?: string; readonly commandEvidence?: Ref;
}
export interface GateAnswer {
  readonly outcome: GateOutcome; readonly reason: string;
  readonly criteria: Readonly<Record<Id, CriterionAnswer>>; readonly findings: readonly Finding[];
  readonly remainingWork: readonly string[]; readonly result?: Id;
}
/** The author's own report. `result` is its claim among the brief's declared labels; the engine verifies none of it. */
export interface AuthorAnswer {
  readonly status: 'delivered' | 'blocked' | 'environment_gap'; readonly summary: string;
  readonly caveats: readonly string[]; readonly remainingWork: readonly string[];
  readonly blocks: null | { readonly criterionIds: readonly string[]; readonly paths: readonly string[] };
  readonly result?: Id;
}
/** A finding is a reproducible failure only when it carries both the command and the output that shows it. */
export interface ReviewFinding { readonly reason: string; readonly command: string; readonly output: string }
/** The review reports what it found; it carries no pass or fail. */
export interface ReviewAnswer { readonly summary: string; readonly findings: readonly ReviewFinding[] }
export type StageAnswer = { readonly kind: 'work'; readonly answer: AuthorAnswer }
  | { readonly kind: 'review'; readonly answer: ReviewAnswer }
  | { readonly kind: 'gate'; readonly answer: GateAnswer };
/** Supply engine-owned finite identities; answer text cannot change this context. */
export interface AnswerContext {
  readonly purpose: Stage['purpose']; readonly criterionIds: readonly Id[];
  readonly resultIds: readonly Id[]; readonly revision: Id;
}
/** Expose one generated JSON schema and receiving parser; parsing returns invalid rather than making a product verdict. */
export interface AnswerSchema {
  readonly json: z.core.JSONSchema.JSONSchema;
  parse(value: unknown): Result<StageAnswer>;
}

// Receiving is strict only where the engine acts: work status and result; the review's findings list.
// The rest is only reported and is never refused or converted: a value of the asked shape is kept as sent; anything else is
// replaced without being read into, and the saved answer bytes keep what was sent.
const reported = <T extends z.ZodType>(shape: T, otherwise: z.output<T>) =>
  z.preprocess(value => shape.safeParse(value).success ? value : otherwise, shape);
const NOT_TEXT = '(not sent as text)';
const reportedText = reported(z.string(), NOT_TEXT);
const reportedList = reported(z.array(z.string()), [NOT_TEXT]);

/** Build one purpose-bound generation and receiving grammar; bad context throws, bad answers return invalid, labels stay opaque. */
export function answerSchema(context: AnswerContext): AnswerSchema {
  // Context is engine-owned. Refuse ambiguous or noncanonical contexts before generation.
  for (const ids of [context.criterionIds, context.resultIds]) {
    if (new Set(ids).size !== ids.length || ids.some((id) => !idSchema.safeParse(id).success))
      throw new Error('Invalid answer context identity set');
  }
  if (!context.criterionIds.length || !idSchema.safeParse(context.revision).success)
    throw new Error('Missing criterion or revision context');
  const author = z.strictObject({
    status: z.enum(['delivered', 'blocked', 'environment_gap'])
      .describe('delivered: the brief is met in the working copy and you saw it work. blocked: you could not meet it. environment_gap: a resource you are entitled to use is unavailable.'),
    summary: reportedText.describe('What you delivered, or why you could not: what you tried, the exact error, your suspected cause.'),
    caveats: reportedList.describe('What you skipped or could not verify, and any risk; empty when none.'),
    remainingWork: reportedList.describe('Work still to do; empty when none.'),
    blocks: reported(z.object({
      criterionIds: reportedList.describe('The criteria affected.'), paths: reportedList.describe('Literal paths of the files involved.'),
    }).nullable(), null).describe('null unless status is blocked or environment_gap; then what the obstacle affects.'),
    result: (context.resultIds.length ? z.enum(context.resultIds) : z.never().optional())
      .describe('The brief result label that describes what you delivered. It is reported as your claim.'),
  });
  const review = z.strictObject({
    summary: reportedText.describe('What you checked, what it showed, and what you did not check.'),
    findings: z.array(z.object({
      reason: reportedText.describe('What is wrong and why it matters to the brief.'),
      command: reported(z.string(), '').describe('The command, run from the working copy, that shows the failure; empty when you have none.'),
      output: reported(z.string(), '').describe('What that command printed when you ran it; empty when you have none.'),
    })).describe('Each defect you found; empty when none.'),
  });
  const schema = context.purpose === 'work'
    ? z.strictObject({ kind: z.literal('work'), answer: author })
    : z.strictObject({ kind: z.literal('review'), answer: review });
  return { json: z.toJSONSchema(schema), parse: (value) => parseValue<StageAnswer>(schema, ignoreRetired(value, 'stageAnswer')) };
}
