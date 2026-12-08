import { protectedStatePaths } from '../records/state.js';
import { putEvidence } from '../records/state.js';
import { claim, release, recordOperation } from '../records/state.js';
import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { sourceIndex } from '../records/content.js';
import { resolve, join, dirname, isAbsolute, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseBrief } from '../contract/brief.js';
import type { Writer } from '../contract/runtime.js';
import { publishNoReplace, nativeTool, nativeExec, nativeSpawn, nativeOutput, sourceGit, type Claim } from '../host/process.js';
import { openJournal, openWriter, appendEvents } from '../records/state.js';
import { validateRecordLayout } from '../records/content.js';
import { hashInputs, captureProductBase, type ContentScope } from '../records/content.js';
import { pathSchema, type Brief, type Ref, type Result } from '../contract/brief.js';
import { parseSetupRequest, parseSetupEvidence, parseRunRef, type RunLocation, type SetupEvidence, type SetupRequest,
  type RunRef, type RuntimeConfig, type OutputFact, type RunAuthority, type Template } from '../contract/runtime.js';

export async function resolveTemplate(name: string, userConfig: string, builtInConfig: string): Promise<Result<{
  template: Template; prompts: { work: Buffer; gate: Buffer };
}>> {
  if (name.includes('/') || !pathSchema.safeParse(name).success) return refuse('invalid', 'Template name must be one directory name');
  for (const [source, config] of [['user', userConfig], ['built-in', builtInConfig]] as const) {
    const path = resolve(config, 'templates', name);
    try { await fs.lstat(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; return filesystemFailure(error); }
    const read = async (purpose: string) => {
      const file = join(path, purpose + '.md');
      try {
        if (!(await fs.stat(file)).isFile()) throw Error('expected a regular file');
        const bytes = await fs.readFile(file);
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return bytes;
      } catch (error) {
        const detail = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'file is missing' : String(error);
        throw Error(`Template ${name} needs ${purpose}.md in ${path}: ${detail}`, { cause: error });
      }
    };
    try {
      const work = await read('work'), gate = await read('gate');
      const digest = createHash('sha256').update(work.length + ':').update(work).update(gate).digest('hex');
      return { ok: true, value: { template: { name, source, path, digest }, prompts: { work, gate } } };
    } catch (error) { return refuse('invalid', (error as Error).message); }
  }
  return refuse('invalid', `Unknown template "${name}"`);
}

/**  Explicit original brief bytes, future-run identity and main-supplied config/environment. */
export interface SetupContext {
  readonly briefBytes: Uint8Array;
  readonly location: RunLocation;
  readonly unit: RunRef;
  readonly configRoot: string;
  readonly configuration: RuntimeConfig;
  readonly environment: Readonly<Record<string, string>>;
}

/** Prepare isolated resources and durable originals, record content observations. Commands remain deferred. */
export async function setup(request: SetupRequest, context: SetupContext): Promise<Result<SetupEvidence>> {
  const parsed = parseSetupRequest(request);
  if (!parsed.ok) return parsed;
  request = parsed.value;
  const unit = parseRunRef(context.unit);
  if (!unit.ok) return unit;
  if (context.unit.run !== context.location.run || !isDeepStrictEqual(context.unit.runtime, request.runtime)) return refuse('invalid',
    'Setup unit mismatch');
  const claims: Claim[] = [];
  let writer: Writer | undefined;
  let cleanup: Result<unknown> = { ok: true, value: null };
  const execute = async (): Promise<Result<SetupEvidence>> => {
    const journal = await openJournal(context.location, 'read');
    if (!journal.ok) return journal;
    const project = await claim(resolve(request.target), context.unit, { database: context.location.database,
      holder: journal.value.root });
    if (!project.ok) return project;
    claims.push(project.value);
    const execution = await claim(join(journal.value.root, 'execution'), context.unit, { database: context.location.database,
      holder: join(resolve(context.location.storeRoot), 'runs', context.location.run) });
    if (!execution.ok) return execution;
    claims.push(execution.value);
    const opened = await openWriter(journal.value, execution.value, 'execution');
    if (!opened.ok) return opened;
    writer = opened.value;
    const runtimeRoot = dirname(join(resolve(context.location.storeRoot), request.runtime.path));
    if (resolve(context.configRoot) !== join(runtimeRoot, 'config')) return refuse('invalid', 'Config root does not match verified runtime');
    const bytes = await putEvidence(journal.value, context.briefBytes);
    if (!bytes.ok) return bytes;
    const declaration = parseBrief(context.briefBytes);
    if (!declaration.ok) return declaration;
    if (bytes.value.sha256 !== request.brief.digest || !isDeepStrictEqual(bytes.value, request.brief.bytes)
      || !isDeepStrictEqual(declaration.value, request.brief.declaration)) return refuse('invalid', 'Original approved brief bytes mismatch');
    // The journal already owns the pin and every operation below. Import completes before admission reads any project fact.
    const target = resolve(request.target);
    const imported = await recordOperation(journal.value, 'construct', { module: import.meta.url, method: 'importTask', args: [request.project,
      target, true] }); if (!imported.ok) return imported;
    const admitted = await admitPreparation(request.brief.declaration, context.configuration, {
      source: target, project: target, workRoot: join(resolve(context.location.storeRoot), 'work', context.location.run),
      environment: context.environment,
      protectedRoots: [journal.value.root, runtimeRoot, request.project, ...protectedStatePaths(context.location.database)]
    });
    if (!admitted.ok) return admitted;
    const authority = admitted.value;
    const layout = await validateRecordLayout({ location: context.location, project: target,
      protectedRoots: [journal.value.root, runtimeRoot, ...protectedStatePaths(context.location.database)] });
    if (!layout.ok) return layout;
    const scope: ContentScope = {
      journal: journal.value, layout: layout.value, brief: request.brief,
      inputBaseline: [], outputBaseline: [], projectClaim: project.value, authority
    };
    const inputs = await hashInputs(scope);
    if (!inputs.ok) return inputs;
    const inputBaseline = [...inputs.value];
    const outputBaseline: Ref[] = [];
    for (const output of request.brief.declaration.outputs) {
      // Use the same streaming snapshot owner for originals, without a second baseline format.
      const captured = await hashInputs({
        ...scope, brief: {
          ...request.brief,
          declaration: { ...request.brief.declaration, inputs: [{ id: 'output_baseline', path: output.path, kind: output.kind, frozen: true }] }
        }
      });
      if (!captured.ok) return captured;
      outputBaseline.push(captured.value[0]);
    }
    // The run's base: what every gate's change view compares with. Captured once, here, after the last write setup makes.
    const baseTree = await captureProductBase(scope, target);
    if (!baseTree.ok) return baseTree;
    const baselines = { inputs: inputBaseline, outputs: outputBaseline, tree: baseTree.value };
    const measured = parseSetupEvidence({
      project: request.project, target: request.target, brief: request.brief.digest,
      inputs: inputBaseline, outputs: outputBaseline, tree: baseTree.value, commands: [],
      interpretation: authority.interpretation, ...(request.template ? { template: request.template } : {})
    });
    if (!measured.ok) return measured;
    const completed = await appendEvents(writer, null, [{ type: 'run_authority', authority },
      { type: 'setup_prepared', request, unit: context.unit, baselines, measured: measured.value }]);
    return completed.ok ? measured : completed;
  };
  let result: Result<SetupEvidence>;
  try { result = await execute(); }
  catch (error) { result = filesystemFailure(error); }
  finally {
    for (const held of claims.reverse()) {
      const released = await release(held);
      if (!released.ok) cleanup = released;
    }
  }
  return cleanup.ok ? result : cleanup;
}

function refuse(kind: 'invalid' | 'conflict' | 'unavailable' | 'unknown', detail: string): Result<never> { return { ok: false, kind, detail }; }
function filesystemFailure(error: unknown): Result<never> {
  return refuse((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'unknown',
    error instanceof Error ? error.message : String(error));
}
/** Native selective import into fresh private staging. */
export async function importTask(source: string, target: string, workspace: boolean): Promise<Result<null>> {
  const parent = dirname(target);
  let staging: string | undefined;
  try {
    await fs.mkdir(parent, { recursive: true });
    staging = await fs.mkdtemp(join(parent, '.import-'));
    const stat = await fs.lstat(source);
    // The copier's working directory is the staging directory, so the source operand must not depend on the caller's.
    const operand = resolve(source) + (stat.isDirectory() ? '/' : '');
    // The copier runs inside the staging directory and names its destination relatively. A Unix socket entry is
    // created by binding a path built from the destination operand, and bind(2) accepts at most 104 bytes on macOS
    // (108 on Linux; unix(7) and the macOS sys/un.h). openrsync, the macOS system rsync, fails with EINVAL
    // ("mkstempsock") when the operand is an absolute path past that limit, and run directories under a long
    // home or TMPDIR are. A relative operand is bounded by its own length, not by where the run lives.
    const copy = stat.isDirectory() ? 'content/' : 'content', destination = staging + '/' + copy;
    if (stat.isDirectory()) await fs.mkdir(destination);
    const args = ['--recursive', '--links', '--perms', '--times', '--devices', '--specials', '--super',
      ...(workspace ? ['--exclude=/.git'] : [])];
    const copier = await nativeTool('rsync');
    try { await nativeExec([copier, ...args, '--', operand, copy], { env: {}, cwd: staging }); }
    catch (error) { return refuse('invalid', String(error)); }
    if (workspace && stat.isDirectory()) {
      const git = await nativeTool('git');
      const probe = await sourceGit(source, ['rev-parse', '--show-toplevel']);
      let top = ''; probe.child.stdout.on('data', chunk => top += chunk); probe.child.stderr.resume(); probe.child.stdin.end();
      if (await probe.done === 0 && top === await fs.realpath(source) + '\n') {
        const repository = join(staging, 'repository');
        const run = (args: string[]) => nativeExec([git, ...args], { env: {}, cwd: destination });
        await nativeOutput(await sourceGit(source, ['clone', '--no-checkout', '--no-hardlinks', '--template=', '--dissociate', '--', operand, repository]));
        await fs.rename(join(repository, '.git'), join(destination, '.git'));
        await run(['remote', 'remove', 'origin']);
        await run(['config', 'core.filemode', (await nativeOutput(await sourceGit(source,
          ['config', '--bool', '--default=true', 'core.filemode']))).toString().trim()]);
        // Rebuild the index, including staged/conflicted entries, without source index extensions or worktree links.
        const index = await sourceIndex(source);
        await nativeOutput(nativeSpawn([git, 'update-index', '-z', '--index-info'], { env: {}, cwd: destination }), index);
        // Clone omits staged-only objects in shallow sources; transport only missing index objects.
        const objects = [...new Set(index.toString('latin1').split('\0').filter(Boolean)
          .map(entry => entry.slice(0, entry.indexOf('\t')).split(' ')).filter(([mode]) => mode !== '160000').map(([, oid]) => oid))];
        const checked = await nativeOutput(nativeSpawn([git, 'cat-file', '--batch-check'], { env: {}, cwd: destination }),
          Buffer.from(objects.map(oid => oid + '\n').join('')));
        const missing = checked.toString().split('\n').filter(line => line.endsWith(' missing')).map(line => line.split(' ')[0]);
        if (missing.length) {
          const packed = await sourceGit(source, ['pack-objects', '--stdout']);
          const imported = nativeSpawn([git, 'index-pack', '--stdin'], { env: {}, cwd: destination });
          let errors = '';
          for (const child of [packed.child, imported.child]) {
            child.stderr.on('data', chunk => errors += chunk); child.stdin.on('error', () => undefined);
          }
          packed.child.stdin.end(missing.join('\n') + '\n'); imported.child.stdout.resume();
          packed.child.stdout.pipe(imported.child.stdin);
          const exits = await Promise.all([packed.done, imported.done]);
          if (exits.some(code => code !== 0)) throw Error('Index object import failed: ' + errors);
        }
      }
    }
    await publishNoReplace(destination.replace(/\/$/, ''), target);
    return { ok: true, value: null };
  } catch (error) { return filesystemFailure(error); }
  finally { if (staging) await fs.rm(staging, { recursive: true, force: true }); }
}

import { fileHash } from '../records/content.js';
import { preparePolicy } from '../exec/policy.js';

const within = (root: string, path: string) => path === root || path.startsWith(root + sep);
export async function prospective(path: string): Promise<string> {
  try { return await fs.realpath(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return join(await prospective(dirname(resolve(path))), resolve(path).slice(dirname(resolve(path)).length + 1)); }
}

/** Resolve lifecycle roots without writes; admission observes the imported copy later. */
export async function preparationPaths(paths: { project: string; storeRoot: string; home: string }, run: string): Promise<Result<typeof paths & { target: string }>> {
  const resolved = { project: await prospective(paths.project), storeRoot: await prospective(paths.storeRoot), home: await prospective(paths.home) };
  const target = join(resolved.storeRoot, 'work', run, 'project');
  if (within(resolved.project, target) || within(target, resolved.project)) return { ok: false, kind: 'invalid', detail: 'Source and target overlap' };
  return { ok: true, value: { ...resolved, target } };
}

/** The sole declared-input admission, on the completed copy. */
export async function admitInputs(brief: Brief, source: string): Promise<Result<true>> {
  for (const input of brief.inputs) {
    const path = isAbsolute(input.path) ? input.path : resolve(source, input.path), info = await fs.lstat(path);
    if (info.isSymbolicLink() || (input.kind === 'file' ? !info.isFile() : !info.isDirectory()))
      throw Error('Declared path kind mismatch or symlink');
    if (input.sha256 !== undefined && await fileHash(path) !== input.sha256)
      return { ok: false, kind: 'invalid', detail: 'Declared input hash mismatch' };
    if (!isAbsolute(input.path) && !within(source, await fs.realpath(path)))
      return { ok: false, kind: 'invalid', detail: 'Input escapes source' };
  }
  return { ok: true, value: true };
}

/** Decide preparation once on the imported project, before baselines or workload execution. */
export async function admitPreparation(brief: Brief, configuration: RuntimeConfig, runtime: {
  source: string; project: string; protectedRoots: readonly string[]; workRoot: string;
  environment: Readonly<Record<string, string>>;
}): Promise<Result<RunAuthority>> {
  try {
    runtime = { ...runtime, project: await prospective(runtime.project), source: await fs.realpath(runtime.source),
      workRoot: await prospective(runtime.workRoot), protectedRoots: await Promise.all(runtime.protectedRoots.map(prospective)) };
    const { project, source } = runtime;
    if (!(await fs.lstat(source)).isDirectory()) throw Error('Source is not a directory');
    // A checkpoint records symlinks without following them.
    for (const command of brief.commands) for (const dependency of command.dependsOn ?? []) {
      let path = source;
      for (const component of dependency.split('/')) {
        path = join(path, component);
        try {
          if ((await fs.lstat(path)).isSymbolicLink()) return { ok: false, kind: 'invalid',
            detail: `Command ${command.id} dependsOn ${dependency}: checkpoint trees record symlinks, not their targets` };
        } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error; }
      }
    }
    const inputs = await admitInputs(brief, source);
    if (!inputs.ok) return inputs;
    const fact = async (path: string): Promise<OutputFact> => {
      try { const info = await fs.lstat(path);
        return info.isSymbolicLink() ? 'other' : info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other'; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return 'absent'; }
    };
    const facts = await Promise.all(brief.outputs.map(output => fact(resolve(project, output.path))));
    const parents: { path: string; original: OutputFact; mode: number }[] = [];
    for (const output of brief.outputs) {
      let path = dirname(resolve(project, output.path));
      while (!parents.some(parent => parent.path === path)) {
        const original = await fact(path);
        parents.push({ path, original: original === 'directory' || original === 'absent' ? original : 'other', mode: original === 'absent' ? 0 : (await fs.lstat(path)).mode & 0o7777 });
        if (original !== 'absent') break;
        path = dirname(path);
      }
    }
    const authority = await preparePolicy(brief, configuration, { ...runtime, project, parents }, facts);
    if (!authority.ok) return authority;
    // These destinations are used by engine import/restore/publication; they are not permission grants.
    for (const root of [project, runtime.workRoot, ...runtime.protectedRoots, ...authority.value.outputs.map(output => output.absolute)])
      if (!isAbsolute(root) || resolve(root) !== root || await prospective(root) !== root)
        throw Error('Noncanonical or aliased destination');
    for (const root of runtime.protectedRoots)
      if (within(project, root) || within(root, project))
        return { ok: false, kind: 'conflict', detail: 'Record and project roots overlap' };
    return authority;
  } catch (error) { return { ok: false, kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'invalid',
    detail: error instanceof Error ? error.message : String(error) }; }
}
