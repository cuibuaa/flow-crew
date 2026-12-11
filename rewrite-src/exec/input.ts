import { putEvidence } from '../records/state.js';
import { checkReceipts, passingRound, reviewFailure } from '../contract/delivery.js';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, relative, isAbsolute, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AnswerSchema } from '../contract/answers.js';
import { parseBrief, idSchema, type Hash, type Ref, type Result } from '../contract/brief.js';
import type { CommandReceipt, AttemptRequest } from '../contract/runtime.js';
import { changeSince, type ChangeView, type ContentScope } from '../records/content.js';
import { readProjection } from '../records/state.js';
import { readEvidence } from '../records/evidence.js';

/** What one invocation receives: the role text as the system/developer instruction and everything else as one Markdown user message. */
export interface ComposedInput {
  /** The user message, retained as evidence. */
  readonly input: Ref;
  /** The role text: judgment duties, supplied through the provider's own instruction channel. */
  readonly instruction: string;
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
    return { ok: false, kind: 'conflict', detail: 'Independent review cannot receive guidance' };
  const brief = await readEvidence(scope.journal, request.brief.bytes);
  if (!brief.ok) return brief;
  const declaration = parseBrief(brief.value);
  if (!declaration.ok) return declaration;
  // Exclusive invocation workspace: a paid call cannot be entered twice.
  const workspace = resolve(scope.layout.location.storeRoot, 'work', address.run, 'stages', address.stage, address.attempt, String(address.invocation));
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

    // The task, as written. An author session gets this, the working copy, and only what the round before it failed on.
    const body = declared.body;
    sections.push((declared.title ? `# ${declared.title}\n\n` : '') + body + (body.endsWith('\n') ? '' : '\n'));
    add('Criteria', list(declared.criteria, item => `${item.id}: ${item.text}`));
    if (declared.results.length) add('Results', list(declared.results, item => `${item.id}: ${item.text}`
      + (item.continue && declared.runDurationMs !== undefined ? ' (claiming it asks for another round once the check passes, while time remains)' : '')));
    if (declared.inputs.length) add('Declared inputs', list(declared.inputs, item => `${item.path} (${item.kind}${item.frozen ? ', frozen' : ''})`));
    if (declared.outputs.length) add('Declared outputs', list(declared.outputs, item => `${item.path} (${item.kind}, ${item.existing})`));
    if (declared.commands.length) add('Declared commands', list(declared.commands, item => `${item.id}${item.required ? ' (required)' : ''}: `
      + [...Object.entries(item.env).map(([key, value]) => `${key}=${word(value)}`), ...item.argv.map(word)].join(' ')));
    if (request.timing) add('Remaining time', `${request.timing.remainingMs} ms of run time remain; this session is stopped when they end.`
      + (stage.purpose === 'work' && declared.commands.some(item => item.required)
        ? ' The check runs after it stops and must finish within the same time.' : ''));

    // Where the model works, and how the task's paths map onto it.
    add('Working copy', `\`${scope.layout.project}\`, a copy of the read-only source \`${state.launch.setup.project}\`; a source path in the task`
      + ` means the same path in the copy. Scratch files go in \`${workspace}\`.`);

    // Command results, as files the model can open.
    const commandLogs = async (receipts: readonly CommandReceipt[]) => {
      const directory = resolve(workspace, 'commands'), lines: string[] = [];
      await mkdir(directory);
      for (const receipt of receipts) {
        const path = resolve(directory, `${receipt.command}.log`);
        await writeFile(path, `exit: ${exitText(receipt)}\n--- stdout ---\n${await read(receipt.stdout)}\n--- stderr ---\n${await read(receipt.stderr)}\n`,
          { flag: 'wx' });
        lines.push(`${receipt.command}: ${exitText(receipt)}, log ${path}`);
      }
      return list(lines, line => line);
    };
    // The author answers the round before it; the review sees the check of the tree it reads.
    const round = stage.purpose === 'work' ? state.rounds?.at(-1) : passingRound(state.rounds ?? []);
    const checked = round ? checkReceipts(state.reservations, round.address) : [];

    if (stage.purpose === 'work') {
      if (round?.check === 'failed') add('The previous check failed', 'The check is every required command; it passes only when each exits 0.'
        + (round.detail ? ` ${round.detail}` : '') + `\n\n${await commandLogs(checked)}`);
      else {
        const failures = reviewFailure(state);
        if (failures.length) add('The review reported a reproducible failure',
          failures.map(item => `${item.reason}\n\nCommand:\n\n${fenced(item.command)}\n\nOutput:\n\n${fenced(item.output)}`).join('\n\n'));
      }
    } else {
      // The review is shown the check it follows and the change since the base setup recorded.
      if (checked.length) add('Command results', await commandLogs(checked));
      const base = state.launch.setup.tree;
      if (!base) return { ok: false, kind: 'conflict',
        detail: 'This run recorded no base tree at setup, so a review here cannot show its change. Resume the run with the runtime copy it was started with.' };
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
    }

    if (guides.length) add('Operator guidance', guides.join('\n\n'));
    const text = sections.join('\n\n');
    const input = await putEvidence(scope.journal, new TextEncoder().encode(text));
    if (!input.ok) return input;
    return { ok: true, value: { input: input.value, instruction, workspace, schema, chars: instruction.length + text.length } };
  } catch (error) {
    return { ok: false, kind: 'unavailable', detail: error instanceof Error ? error.message : String(error) };
  }
}

const showChange = (view: ChangeView) => fenced(view.stat || 'No change.')
  + (view.unpatched ? `\n\nThe end of the patch file also lists ${view.unpatched} differences a patch cannot carry (modes, empty directories, special files).` : '');
const showOutputs = (view: ChangeView) => view.otherRoots.length
  ? `\n\nDeclared outputs outside the working copy also changed: ${view.otherRoots.join(', ')} (not in the patch).` : '';

const exitText = (receipt: CommandReceipt) => receipt.execution.state === 'complete' ? `exit ${receipt.execution.exit}`
  : `${receipt.execution.state} (${receipt.execution.reason})`;
