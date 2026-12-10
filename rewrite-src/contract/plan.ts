import type { Hash, Id, Immutable, Ref } from './brief.js';

/** One node of the admitted plan: the author (`work`) or the review (`gate`). `repair` appears only in plans recorded by earlier engines. */
export type Stage = Immutable<{ id: Id; role: Id; after: Id[]; commands?: Id[] } & (
  | { purpose: 'work'; instruction: string }
  | { purpose: 'gate'; commands: Id[]; repair?: { stage: Id; returnsTo: Id } })>;
export interface Plan { readonly stages: readonly Stage[] }
/** Bind an admitted plan revision to its digest and immutable executed evidence; cannot roll history back. */
export interface AdmittedPlan {
  readonly revision: Id; readonly plan: Plan; readonly digest: Hash; readonly executed: readonly Ref[];
}
