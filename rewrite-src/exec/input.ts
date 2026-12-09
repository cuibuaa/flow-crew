import { putEvidence } from '../records/state.js';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AnswerSchema } from '../contract/answers.js';
import { parseBrief, idSchema, type Hash, type Ref, type Result } from '../contract/brief.js';
import { commandEvidenceLabel, currentCommandReceipts, gateReview, nextRound, workUsable, type CommandReceipt, type CommandReuse, type AttemptRequest, type AttemptReceipt } from '../contract/runtime.js';
import { changeSince, type ChangeView, type ContentScope } from '../records/content.js';
import { readProjection, roundRows } from '../records/state.js';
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
    const instruction = readPinned(config, resolve(config, 'template', `${stage.purpose}.md`)).trim();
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
    if (declared.results.length) add('Results', list(declared.results, item => `${item.id}: ${item.text}`
      + (item.continue && !state.baseline ? ' (acceptance starts another work round)' : '')));
    if (declared.inputs.length) add('Declared inputs', list(declared.inputs, item => `${item.path} (${item.kind}${item.frozen ? ', frozen' : ''})`));
    if (declared.outputs.length) add('Declared outputs', list(declared.outputs, item => `${item.path} (${item.kind}, ${item.existing})`));
    if (declared.commands.length) add('Declared commands', list(declared.commands, item => `${item.id}${item.required ? ' (required)' : ''}: `
      + [...Object.entries(item.env).map(([key, value]) => `${key}=${word(value)}`), ...item.argv.map(word)].join(' ')
      + (item.score ? ` (score direction ${item.score.direction})` : '')));
    if ('instruction' in stage) add('This stage', stage.instruction);
    if (request.timing) {
      const { elapsedMs, remainingMs, timeBoxMs, reserveMs } = request.timing;
      add('Work time budget', `Elapsed run time ${elapsedMs} ms. Remaining run time ${remainingMs === null ? 'unlimited' : remainingMs + ' ms'}. This invocation has a ${timeBoxMs} ms time box.`
        + (reserveMs === undefined ? '' : ` The run reserves ${reserveMs} ms for evaluation this round.`));
    }

    // Where the model works, and how the task's paths map onto it.
    add('Working copy', `\`${scope.layout.project}\`, a copy of the read-only source \`${state.launch.setup.project}\`; a source path in the task`
      + ` means the same path in the copy. Scratch files go in \`${workspace}\`.`);


    // Command results, as files the model can open.
    const { commands, reusedCommands } = request.commandReview ?? {
      commands: currentCommandReceipts(state.commands, stage, request.brief), reusedCommands: [] as CommandReuse[] };
    const commandLogs = async (receipts: readonly CommandReceipt[], directory: string, reuseEvidence: readonly CommandReuse[] = []) => {
      if (!receipts.length) return '';
      const lines: string[] = [];
      await mkdir(directory);
      for (const receipt of new Map(receipts.map(item => [item.command, item])).values()) {
        const path = resolve(directory, `${receipt.command}.log`);
        await writeFile(path, `exit: ${exitText(receipt)}\n--- stdout ---\n${await read(receipt.stdout)}\n--- stderr ---\n${await read(receipt.stderr)}\n`,
          { flag: 'wx' });
        const reuse = reuseEvidence.find(item => item.receipt.command === receipt.command);
        const earlier = reuse && commandEvidenceLabel(reuse, address).reused ? ` (result of an earlier stage, ${reuse.source.stage})` : '';
        lines.push(`${receipt.command}: ${exitText(receipt)}, log ${path}${earlier}`);
      }
      return list(lines, line => line);
    };
    if (commands.length) add('Command results', await commandLogs(commands, resolve(workspace, 'commands'), reusedCommands));

    const evaluations = state.evaluations ?? [], latest = evaluations.at(-1);
    const workReceipt = (candidate: NonNullable<typeof latest>['candidates'][number]) =>
      state.attempts.find(item => isDeepStrictEqual(item.address, candidate.address));
    if (stage.purpose === 'work' && (declared.branches ?? 1) > 1) {
      const branch = request.invocation.branch?.number ?? latest?.candidates[0].branch ?? 1;
      add('Branch', `Branch ${branch} of ${declared.branches} in round ${nextRound(state)}.`);
    }
    if (stage.purpose === 'work' || state.baseline) {
      const rows = roundRows(evaluations, state.attempts, state.baseline);
      if (rows.length) {
        const reports = [];
        for (const {round, candidates} of stage.purpose === 'work' ? evaluations : []) for (const candidate of candidates) {
          const report = workReceipt(candidate)?.answerRef;
          if (report) reports.push(`Round ${round}, branch ${candidate.branch}\n\n${fenced(await read(report))}`);
        }
        add('Candidate history', ['| Round | Branch | Score | Outcome |', '| --- | --- | --- | --- |',
          ...rows.map(row => `| ${row.round || 'Baseline'} | ${row.branch || '—'} | ${row.score ?? '—'} | ${row.outcome} |`)].join('\n')
          + (reports.length ? '\n\n' + reports.join('\n\n') : ''));
      }
    }
    let boundary = 0;
    if (stage.purpose === 'work' && state.accepted) {
      const required = new Set(declared.commands.filter(item => item.required).map(item => item.id));
      let round = 0;
      for (const output of state.outputs) {
        if (!output.continuedFrom) continue;
        const checkpoint = state.checkpoints.find(item => item.id === output.continuedFrom);
        const index = state.attempts.findIndex(item => isDeepStrictEqual(item.address, checkpoint?.address));
        const gate = state.attempts[index];
        if (index < boundary || gate?.answer?.kind !== 'gate') throw Error('Accepted round is missing its gate receipt');
        const reports = [];
        for (const author of evaluations.length ? [] : state.attempts.slice(boundary, index)) {
          if (delivered(author) && author.answer?.kind === 'work' && author.answerRef) reports.push(fenced(await read(author.answerRef)));
        }
        const receipts = (gate.reusedCommands ?? []).map(item => item.receipt).filter(item => required.has(item.command));
        const logs = await commandLogs(receipts, resolve(workspace, `round-${++round}-commands`));
        add(`Accepted round ${round}`, [`Result ${gate.answer.answer.result}. ${gate.answer.answer.reason}`, ...reports, logs].filter(Boolean).join('\n\n'));
        boundary = index + 1;
      }
    }

    // A gate is also shown the change since the base setup recorded, and what it was shown is recorded in the form settlement compares with
    // the evidence as it stands then.
    let review: Ref | undefined;
    if (stage.purpose === 'gate') {
      const evaluation = evaluations.find(item => item.checkpoint === request.evaluation);
      const candidate = evaluation?.candidates[0];
      const author = candidate ? workReceipt(candidate) : (declared.roundDurationMs || declared.runDurationMs) ? state.attempts.findLast(item =>
        workUsable(item) && request.plan.plan.stages.some(stage => stage.id === item.address.stage && stage.purpose === 'work')) : undefined;
      if (author?.ending === 'time_box') add('Work time box', 'The time box ended the author invocation. The tree it left is under review.');
      if (candidate) add('Selected candidate', `Round ${evaluation!.round}, branch ${candidate.branch}. Score ${candidate.score ?? 'unavailable'}. `
        + (candidate.outcome === 'command_failed' ? 'A required command failed or did not finish.' : '')
        + (author?.answerRef ? `\n\n${fenced(await read(author.answerRef))}` : ''));
      const base = state.launch.setup.tree;
      if (!base) return { ok: false, kind: 'conflict',
        detail: 'This run recorded no base tree at setup, so a gate here cannot show its change. Resume the run with the runtime copy it was started with.' };
      const recorded = await putEvidence(scope.journal, new TextEncoder().encode(JSON.stringify(gateReview(state, commands, reusedCommands))));
      if (!recorded.ok) return recorded;
      review = recorded.value;
      const patch = resolve(workspace, 'change.patch'), baseDirectory = resolve(workspace, 'base');
      const change = await changeSince(scope.journal, base, tree, patch, baseDirectory);
      if (!change.ok) return change;
      add('Change under review', `The base is the project before any stage ran. The change is in \`${change.value.patch}\`:\n\n`
        + showChange(change.value)
        + `\n\nIt covers files tracked at setup, declared outputs, and other files the project's per-directory \`.gitignore\` files do not ignore;`
        + ' the root `.git` stays in the working copy and is not part of it.'
        + `\n\nA copy of the base in \`${baseDirectory}\`:\n\n${fenced(change.value.baseCommand)}`
        + '\n\nThe copy has file bytes, executable bits and symlinks only; a path component named `.git` or starting `.fcrw-` appears as `.fcrw-` and the hex of its name.'
        + showOutputs(change.value));
      // A re-review also sees what changed since the tree this same gate last reviewed, whatever it decided.
      const earlier = state.attempts.findLast(item => item.address.stage === stage.id && delivered(item) && item.answer?.kind === 'gate');
      if (earlier?.answer?.kind === 'gate') {
        const delta = await changeSince(scope.journal, base, tree, resolve(workspace, 'since-review.patch'), resolve(workspace, 'reviewed'), earlier.before);
        if (!delta.ok) return delta;
        const blocking = earlier.answer.answer.findings.filter(item => item.class !== 'advisory');
        add('Since the previous review', `The change from the tree this stage last reviewed to this one is in \`${delta.value.patch}\`:\n\n`
          + showChange(delta.value, true) + showOutputs(delta.value, true)
          + `\n\nA copy of that earlier tree in \`${resolve(workspace, 'reviewed')}\`:\n\n${fenced(delta.value.baseCommand)}`
          + (blocking.length ? `\n\nIts blocking findings are claims, not facts. Say in each criterion's evidence whether its finding still reproduces on this tree.`
            + ` That review's files are in \`${workspaceOf(earlier.address)}\`.\n\n${list(blocking, showFinding)}` : ''));
      }
    }

    // What the previous gate found, for whoever repairs it.
    const rejection = state.transitions.findLast(item => item.outcome === 'rejected_repairable' && item.next === stage.id);
    const verdict = rejection && state.attempts.slice(boundary).findLast(item => item.address.stage === rejection.stage && item.address.attempt === rejection.attempt && delivered(item));
    if (verdict?.answer?.kind === 'gate') {
      const { answer } = verdict.answer;
      add('Findings to address', list(answer.findings.filter(item => item.class !== 'advisory'), showFinding)
        + `\n\nWhat that review saw per criterion:\n\n`
        + list(Object.entries(answer.criteria), ([id, value]) => `${id} (${value.status}): ${value.evidence}`)
        + `\n\nIts files are in \`${workspaceOf(verdict.address)}\`.`);
    }

    // A refused or interrupted earlier answer from this same stage.
    const prior = state.attempts.filter(item => item.address.stage === stage.id).at(-1);
    if (prior && prior.ending !== 'delivered' && prior.ending !== 'time_box') {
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
        + (prior.answerRef ? `\n\nThat answer:\n\n${fenced(await read(prior.answerRef))}` : ''));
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
const showChange = (view: ChangeView, again = false) => fenced(view.stat || 'No change.')
  + (view.unpatched ? `\n\n${again ? `As above, ${view.unpatched} more differences are not in the patch.`
    : `The end of the patch file also lists ${view.unpatched} differences a patch cannot carry (modes, empty directories, special files).`}` : '');
const showOutputs = (view: ChangeView, again = false) => view.otherRoots.length
  ? `\n\n${again ? 'Elsewhere, these declared outputs changed too:' : 'Declared outputs outside the working copy also changed:'} ${view.otherRoots.join(', ')} (not in the patch).` : '';

const exitText = (receipt: CommandReceipt) => receipt.execution.state === 'complete' ? `exit ${receipt.execution.exit}`
  : `${receipt.execution.state} (${receipt.execution.reason})`;
