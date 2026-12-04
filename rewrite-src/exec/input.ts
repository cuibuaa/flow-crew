import { putEvidence } from '../records/state.js';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AnswerSchema } from '../contract/answers.js';
import { parseBrief, idSchema, type Hash, type Ref, type Result } from '../contract/brief.js';
import { commandEvidenceLabel, currentCommandReceipts, gateReview, type CommandReceipt, type CommandReuse, type AttemptRequest, type AttemptReceipt } from '../contract/runtime.js';
import { changeSince, type ChangeView, type ContentScope } from '../records/content.js';
import { readProjection } from '../records/state.js';
import { readEvidence, decodeRefusal } from '../records/evidence.js';

/** What one invocation receives: the role text as the system/developer instruction and everything else as one Markdown user message. */
export interface ComposedInput {
  readonly reusedCommands: readonly CommandReuse[];
  /** The user message, retained as evidence. */
  readonly input: Ref;
  /** The role text: judgment duties, supplied through the provider's own instruction channel. */
  readonly instruction: string;
  /** A gate's engine record of what it was supplied: the command receipts it was shown and the command history at that moment.
   * Settlement binds an accepted verdict to it. It is evidence, not model input. */
  readonly review?: Ref;
  /** The invocation's exclusive scratch directory; also holds the files the message points to. */
  readonly workspace: string;
  readonly schema: AnswerSchema;
  /** Characters the model receives, instruction plus message; the native schema is not counted. */
  readonly chars: number;
}

const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
/** A code fence longer than any backtick run inside `text`, so the text cannot close it. */
function fenced(text: string): string {
  const fence = '`'.repeat(Math.max(2, ...(text.match(/`+/g) ?? []).map(run => run.length)) + 1);
  return `${fence}\n${text.trimEnd()}\n${fence}`;
}
const word = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : JSON.stringify(value);
const list = <T>(values: readonly T[], line: (value: T) => string) => values.map(value => `- ${line(value)}`).join('\n');

/** The instruction an invocation receives: the shipped role text, then the role's own prompt, each trimmed and an empty one left out. */
export const roleInstruction = (shipped: string, prompt: string): string => [shipped, prompt].map(text => text.trim()).filter(Boolean).join('\n\n');

/** Compose the invocation's input. Machine records (hashes, refs, ids, receipts) stay in the records; the model gets prose, paths and files. */
export async function composeInput(request: AttemptRequest, schema: AnswerSchema, scope: ContentScope,
  configRoot: string, tree: Hash): Promise<Result<ComposedInput>> {
  const { address, stage, context, guidance } = request;
  if (![address.run, address.stage, address.attempt].every(id => idSchema.safeParse(id).success)
    || !Number.isSafeInteger(address.invocation) || address.invocation <= 0)
    return { ok: false, kind: 'invalid', detail: 'Invalid invocation identity' };
  if (address.run !== scope.layout.location.run || address.stage !== stage.id
    || stage.role !== request.role.id || context.purpose !== stage.purpose
    || context.revision !== request.plan.revision || request.brief.digest !== scope.brief.digest
    || !isDeepStrictEqual(request.brief, scope.brief)
    || !request.plan.plan.stages.some(value => isDeepStrictEqual(value, stage)))
    return { ok: false, kind: 'conflict', detail: 'Input address/context mismatch' };
  if (guidance?.length && stage.purpose === 'gate')
    return { ok: false, kind: 'conflict', detail: 'Independent gate cannot receive guidance' };
  const brief = await readEvidence(scope.journal, request.brief.bytes);
  if (!brief.ok) return brief;
  const declaration = parseBrief(brief.value);
  if (!declaration.ok) return declaration;
  // Exclusive invocation workspace: a paid call cannot be entered twice.
  const workspaceOf = (at: { stage: string; attempt: string; invocation: number }) =>
    resolve(scope.layout.location.storeRoot, 'work', address.run, 'stages', at.stage, at.attempt, String(at.invocation));
  const workspace = workspaceOf(address);
  try { await mkdir(dirname(workspace), { recursive: true }); await mkdir(workspace); }
  catch (error) { return { ok: false, kind: (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'conflict' : 'unavailable', detail: String(error) }; }
  try {
    const config = realpathSync(configRoot);
    const readPinned = (root: string, path: string) => {
      const physical = realpathSync(path);
      const rel = relative(root, physical);
      if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Pinned input escapes its root');
      return decode(readFileSync(physical));
    };
    const read = async (ref: Ref) => {
      const bytes = await readEvidence(scope.journal, ref);
      if (!bytes.ok) throw new Error(bytes.detail);
      return decode(bytes.value);
    };
    const instruction = roleInstruction(readPinned(config, resolve(config, 'roles', `${stage.purpose}.md`)), request.role.prompt);
    const guides: string[] = [];
    for (const guide of guidance ?? []) guides.push(await read(guide.intervention.content));
    const projection = await readProjection(scope.journal);
    if (!projection.ok) return projection;
    const state = projection.value;
    const declared = declaration.value;
    const sections: string[] = [];
    const add = (heading: string, body: string) => sections.push(`## ${heading}\n\n${body}`);

    // The task, as written.
    const body = declared.body;
    sections.push((declared.title ? `# ${declared.title}\n\n` : '') + body + (body.endsWith('\n') ? '' : '\n'));
    add('Criteria', list(declared.criteria, item => `${item.id}: ${item.text}`));
    if (declared.results.length) add('Results', list(declared.results, item => `${item.id}: ${item.text}`));
    if (declared.inputs.length) add('Declared inputs', list(declared.inputs, item => `${item.path} (${item.kind}${item.frozen ? ', frozen' : ''})`));
    if (declared.outputs.length) add('Declared outputs', list(declared.outputs, item => `${item.path} (${item.kind}, ${item.existing})`));
    if (declared.commands.length) add('Declared commands', list(declared.commands, item => `${item.id}${item.required ? ' (required)' : ''}: `
      + [...Object.entries(item.env).map(([key, value]) => `${key}=${word(value)}`), ...item.argv.map(word)].join(' ')));
    if ('instruction' in stage) add('This stage', stage.instruction);

    // Where the model works, and how the task's paths map onto it.
    add('Working copy', `You work in \`${scope.layout.project}\`, a copy of the read-only source \`${state.launch.setup.project}\`; a path under the source`
      + ` in the task means the same relative path under the copy. Write scratch files only in \`${workspace}\`.`);


    // Command results, as files the model can open.
    const { commands, reusedCommands } = request.commandReview ?? {
      commands: currentCommandReceipts(state.commands, stage, request.brief), reusedCommands: [] as CommandReuse[] };
    if (commands.length) {
      const lines: string[] = [];
      await mkdir(resolve(workspace, 'commands'));
      for (const receipt of new Map(commands.map(item => [item.command, item])).values()) {
        const path = resolve(workspace, 'commands', `${receipt.command}.log`);
        await writeFile(path, `exit: ${exitText(receipt)}\n--- stdout ---\n${await read(receipt.stdout)}\n--- stderr ---\n${await read(receipt.stderr)}\n`,
          { flag: 'wx' });
        const reuse = reusedCommands.find(item => item.receipt.command === receipt.command);
        const earlier = reuse && commandEvidenceLabel(reuse, address).reused ? ` (result of an earlier stage, ${reuse.source.stage})` : '';
        lines.push(`${receipt.command}: ${exitText(receipt)}, log ${path}${earlier}`);
      }
      add('Command results', list(lines, line => line));
    }

    // A gate is also shown the change since the base setup recorded, and what it was shown is recorded in the form settlement compares with
    // the evidence as it stands then.
    let review: Ref | undefined;
    if (stage.purpose === 'gate') {
      const base = state.launch.setup.tree;
      if (!base) return { ok: false, kind: 'conflict',
        detail: 'This run recorded no base tree at setup, so a gate here cannot show its change. Resume the run with the runtime copy it was started with.' };
      const recorded = await putEvidence(scope.journal, new TextEncoder().encode(JSON.stringify(gateReview(state, commands, reusedCommands))));
      if (!recorded.ok) return recorded;
      review = recorded.value;
      const patch = resolve(workspace, 'change.patch'), baseDirectory = resolve(workspace, 'base');
      const change = await changeSince(scope.journal, base, tree, patch, baseDirectory);
      if (!change.ok) return change;
      add('Change under review', `The base is the project as it was before any stage ran. Selected changes are in \`${change.value.patch}\`:\n\n`
        + "The working copy has an ordinary root Git repository cloned from the source when the source is the top of a work tree (including a linked worktree), with source HEAD, history, tags, index and filemode, no source remotes or hooks, and all setup working bytes. Other projects have no repository. Root `.git` is checkpointed and restored with the project but never selected for review or delivery. Provider invocations and declared commands use normal Git discovery and any explicitly supplied Git variables, without an invocation-private synthetic Git environment. Internal evidence operations retain their own Git environment. Files tracked at setup remain selected even when ignored; other files follow only the project's per-directory `.gitignore` rules, with every declared output selected even if ignored. Directory outputs contain selected children. Without Git metadata, setup's tracked set is the base minus those ignores. Host global excludes and `.git/info/exclude` do not apply.\n\n"
        + showChange(change.value)
        + `\n\nTo get a copy of the base in \`${baseDirectory}\`, run:\n\n${fenced(change.value.baseCommand)}`
        + '\n\nThe copy has file bytes, executable bits and symlinks only: other modes, empty directories and special files are missing, and a path component'
        + ' named `.git` or starting `.fcrw-` appears as `.fcrw-` followed by the hex of its name.'
        + showOutputs(change.value));
      // A re-review also sees what changed since the tree this same gate last reviewed, whatever it decided.
      const earlier = state.attempts.findLast(item => item.address.stage === stage.id && delivered(item) && item.answer?.kind === 'gate');
      if (earlier?.answer?.kind === 'gate') {
        const delta = await changeSince(scope.journal, base, tree, resolve(workspace, 'since-review.patch'), resolve(workspace, 'reviewed'), earlier.before);
        if (!delta.ok) return delta;
        const blocking = earlier.answer.answer.findings.filter(item => item.class !== 'advisory');
        add('Since the previous review', `An earlier review of this stage judged an earlier tree. The change from that tree to this one is in \`${delta.value.patch}\`:\n\n`
          + showChange(delta.value) + showOutputs(delta.value)
          + `\n\nTo get a copy of that earlier tree in \`${resolve(workspace, 'reviewed')}\`, run:\n\n${fenced(delta.value.baseCommand)}`
          + (blocking.length ? '\n\nThat review\'s blocking findings follow. They are claims about the earlier tree, and any of them may be wrong. Recheck each on this tree;'
            + ' in the criterion evidence say whether it still reproduces, is fixed, or was not a defect, and list any that still reproduces as a finding.'
            + ` The whole change from the base is still under review. That review's files are in \`${workspaceOf(earlier.address)}\`.\n\n${list(blocking, showFinding)}` : ''));
      }
    }

    // What the previous gate found, for whoever repairs it.
    const rejection = state.transitions.findLast(item => item.outcome === 'rejected_repairable' && item.next === stage.id);
    const verdict = rejection && state.attempts.findLast(item => item.address.stage === rejection.stage && item.address.attempt === rejection.attempt && delivered(item));
    if (verdict?.answer?.kind === 'gate') {
      const { answer } = verdict.answer;
      add('Findings to address', `The independent review rejected the work for these blocking findings. Fix each at its cause:\n\n`
        + list(answer.findings.filter(item => item.class !== 'advisory'), showFinding)
        + `\n\nWhat that review ran and saw on the tree it rejected, per criterion. Keep working what it saw working:\n\n`
        + list(Object.entries(answer.criteria), ([id, value]) => `${id} (${value.status}): ${value.evidence}`)
        + `\n\nThe review's own files (probes, logs) are in \`${workspaceOf(verdict.address)}\`.`);
    }

    // A refused or interrupted earlier answer from this same stage.
    const prior = state.attempts.filter(item => item.address.stage === stage.id).at(-1);
    if (prior && prior.ending !== 'delivered') {
      const refusals: string[] = [];
      for (const ref of prior.evidence.filter(ref => request.evidence.some(item => isDeepStrictEqual(item, ref)))) {
        const bytes = await readEvidence(scope.journal, ref);
        if (!bytes.ok) return bytes;
        const refusal = decodeRefusal(bytes.value);
        if (refusal) refusals.push(refusal.detail);
      }
      add('Your previous answer was not accepted',
        `Your previous attempt on this stage ended as ${prior.ending}.`
        + (refusals.length ? ` The refusal:\n\n${refusals.map(fenced).join('\n\n')}` : '')
        + (prior.answerRef ? `\n\nThat answer:\n\n${fenced(await read(prior.answerRef))}` : '')
        + '\n\nReturn a corrected answer.');
    }

    if (guides.length) add('Operator guidance', guides.join('\n\n'));
    const text = sections.join('\n\n');
    const input = await putEvidence(scope.journal, new TextEncoder().encode(text));
    if (!input.ok) return input;
    return { ok: true, value: { input: input.value, instruction, workspace, schema, chars: instruction.length + text.length, reusedCommands,
      ...(review ? { review } : {}) } };
  } catch (error) {
    return { ok: false, kind: 'unavailable', detail: error instanceof Error ? error.message : String(error) };
  }
}

const delivered = (receipt: AttemptReceipt) => receipt.ending === 'delivered' && receipt.closure === 'dead';
const showFinding = (item: { class: string; paths: readonly string[]; reason: string; criterionIds: readonly string[] }) =>
  `${item.class}${item.paths.length ? ` in ${item.paths.join(', ')}` : ''}: ${item.reason}${item.criterionIds.length ? ` (criteria: ${item.criterionIds.join(', ')})` : ''}`;
const showChange = (view: ChangeView) => fenced(view.stat || 'No change.')
  + (view.unpatched ? `\n\nThe end of that file also lists ${view.unpatched} differences a patch cannot carry (modes, empty directories, special files).` : '');
const showOutputs = (view: ChangeView) => view.otherRoots.length
  ? `\n\nDeclared outputs outside the working copy also changed: ${view.otherRoots.join(', ')} (not in the patch).` : '';

const exitText = (receipt: CommandReceipt) => receipt.execution.state === 'complete' ? `exit ${receipt.execution.exit}`
  : `${receipt.execution.state} (${receipt.execution.reason})`;
