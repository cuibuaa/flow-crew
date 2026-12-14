import { putEvidence } from './state.js';
import type { RunAuthority, RunLocation } from '../contract/runtime.js';
import type { AdmittedBrief, Hash, Ref, Result } from '../contract/brief.js';
import { type AcceptedUnmetCriterion, type AttemptAddress, type Checkpoint, type CheckpointId, type Journal, type JournalPayload, type OutputReceipt, type Writer } from '../contract/runtime.js';
import { inOperation, probeOwner, nativeTool, nativeExec, nativeSpawn, nativeOutput, sourceGit, publishNoReplace, type Claim } from '../host/process.js';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { lstat, realpath, rm, open, appendFile } from 'node:fs/promises';
import { constants, createReadStream, type PathLike } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, relative, sep } from 'node:path';
import { idSchema } from '../contract/brief.js';
import { REVIEWS_FILE, reviewHistory } from '../contract/delivery.js';
import { deliveryDirectory } from './held.js';
import { recordOperation, committedCheckpoint, readProjection, readClosure, appendEvents, deliveryFallback } from './state.js';
import { readEvidence, validateRecordRef, evidenceRepository, publishObject, evidenceOid, git, syncPath } from './evidence.js';
/** Hash the exact bytes of a declared file. */
export async function fileHash(path: PathLike): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/**  Physical scope plus immutable brief and original setup baselines. */
export interface ContentScope {
  readonly journal: Journal;
  readonly layout: RecordLayout;
  readonly brief: AdmittedBrief;
  readonly inputBaseline: readonly Ref[];
  readonly outputBaseline: readonly Ref[];
  readonly projectClaim: Claim;
  readonly authority: RunAuthority;
}

/** The baseline manifest authenticates the declaration path as part of its content identity. */
async function baselineManifest(journal: Journal, ref: Ref) {
  const manifest = decodeJSON(known(await readEvidence(journal, ref))) as { format: string; path: string; snapshot: Snapshot };
  if (manifest?.format !== 'flowcrew-baseline-v2' || typeof manifest.path !== 'string') fail('invalid', 'Baseline manifest identity mismatch');
  return { path: manifest.path, snapshot: checkedSnapshot(manifest.snapshot) };
}
async function inputIdentities(journal: Journal, refs: readonly Ref[]) {
  const byPath = new Map<string, { ref: Ref; snapshot: Snapshot }>();
  for (const ref of refs) {
    const manifest = await baselineManifest(journal, ref);
    byPath.set(manifest.path, { ref, snapshot: manifest.snapshot });
  }
  return byPath;
}
function originalInput<T>(byPath: Map<string, T>, path: string): T {
  const original = byPath.get(path);
  if (!original) return fail('invalid', 'Missing input baseline for declared path: ' + path);
  return original;
}
/**  Narrow frozen-byte audit, including proven restoration. */
export interface FrozenSettlement {
  readonly state: 'unchanged' | 'restored' | 'quarantined';
  readonly evidence: readonly Ref[];
  readonly inputs: readonly Ref[];
}

type Snapshot = {
  tree: string; kind: 'absent' | 'file' | 'directory' | 'symlink' | 'special'; mode: number;
  leaf: string; modes: [string, number][]; empty: string[]; specials: [string, number, number, number][]; sha256?: string
};
type Tree = { format: 'flowcrew-tree-v3'; roots: { path: string; snapshot: Snapshot }[] };
function failResult(kind: 'invalid' | 'conflict' | 'unavailable' | 'unknown', detail: string): Result<never> { return { ok: false, kind, detail }; }
/** Only the native observer produces output_changed: a declared output changed during capture. */
class Refusal extends Error {
  constructor(readonly kind: Extract<Result<never>, { ok: false }>['kind'], detail: string) { super(detail); }
}
const fail = (kind: Refusal['kind'], detail: string): never => { throw new Refusal(kind, detail); };
const digest = (bytes: Uint8Array | string): Hash => createHash('sha256').update(bytes).digest('hex');
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));
function decodeJSON(content: Uint8Array): unknown {
  try { return JSON.parse(Buffer.from(content).toString('utf8')); }
  catch { return fail('invalid', 'Malformed content manifest'); }
}
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
async function result<T>(operation: () => Promise<T>): Promise<Result<T>> {
  try { return { ok: true, value: await operation() }; }
  catch (error) {
    if (error instanceof Refusal) return { ok: false, kind: error.kind, detail: error.message };
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, kind: code === 'ENOENT' ? 'unavailable' : 'unknown', detail: String(error) };
  }
}
function known<T>(value: Result<T>): T {
  if (!value.ok) return fail(value.kind, value.detail);
  return value.value;
}
function location(scope: ContentScope, path: string) {
  return isAbsolute(path) ? path : resolve(scope.layout.project, path);
}
async function canonical(path: string, missing = false): Promise<void> {
  const absolute = resolve(path);
  const parent = dirname(absolute);
  if (parent !== absolute) await canonical(parent, missing);
  try {
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink() || await realpath(absolute) !== absolute) fail('invalid', 'Aliased content path');
  } catch (error) {
    if (missing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
async function safeScope(scope: ContentScope): Promise<void> {
  known(await validateRecordLayout(scope.layout));
  if (resolve(scope.projectClaim.resource) !== scope.layout.project) fail('conflict', 'Project claim names another resource');
  const owner = await probeOwner(scope.projectClaim.owner);
  if (owner === 'unknown') fail('unknown', 'Project owner is unknown');
  if (owner !== 'live') fail('conflict', 'Project claim owner is not live');
}
async function quiescent(scope: ContentScope): Promise<void> {
  await safeScope(scope);
  known(await readClosure(scope.journal, [scope.projectClaim.owner]));
}
/**  Canonical run/project/record layout. */
export interface RecordLayout {
  readonly location: RunLocation;
  readonly project: string;
  readonly protectedRoots: readonly string[];
}

/** Observe current carrier canonicality and physical identity; preparation admission owns lexical root overlap. */
export async function validateRecordLayout(layout: RecordLayout): Promise<Result<RecordLayout>> {
  const held: import('node:fs/promises').FileHandle[] = [];
  try {
    if (!idSchema.safeParse(layout.location.run).success || !layout.protectedRoots.length)
      return failResult('invalid', 'Missing run identity or protected roots');
    const store = await canonicalDirectory(layout.location.storeRoot);
    const run = await canonicalDirectory(join(store, 'runs', layout.location.run));
    if (!layout.protectedRoots.some(root => contains(root, run))) return failResult('invalid', 'Journal destination is not declared');
    const roots = [layout.project, ...layout.protectedRoots];
    const identities = new Set<string>();
    for (const [index, root] of roots.entries()) {
      if (!isAbsolute(root) || resolve(root) !== root) throw Error('Noncanonical record destination');
      await canonical(root, index > 0);
      try {
        // SQLite WAL/SHM names can disappear between observations. Hold the
        // compared inode alive so a later file cannot recycle its identity.
        const handle = await open(root, constants.O_RDONLY | constants.O_NOFOLLOW);
        held.push(handle);
        const info = await handle.stat();
        if (index === 0 && !info.isDirectory()) throw Error('Project is not a directory');
        const inode = `${info.dev}:${info.ino}`;
        if (identities.has(inode)) return failResult('invalid', 'Physically aliased record destinations');
        identities.add(inode);
      } catch (error) { if (index === 0 || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return { ok: true, value: layout };
  } catch (error) { return { ok: false, kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'unavailable' : 'invalid',
    detail: String(error) }; }
  finally { await Promise.all(held.map(handle => handle.close())); }
}

function contains(root: string, target: string): boolean { return target === root || target.startsWith(root + sep); }
async function canonicalDirectory(path: string): Promise<string> {
  await canonical(path);
  if (!(await lstat(path)).isDirectory()) throw Error('Root is not a directory');
  return path;
}

/** The source's index entries, read once through the single source-read owner; Git's own read-time housekeeping applies. */
export async function sourceIndex(source: string): Promise<Buffer> {
  return nativeOutput(await sourceGit(source, ['ls-files', '--stage', '-z'])).catch(error => fail('invalid', String(error)));
}

export function copyProject(journal: Journal, source: string, target: string): Promise<Result<null>> {
  return recordOperation(journal, 'construct', {module: import.meta.url, method: 'importTask', args: [source, target, true]});
}

/** Native selective import into fresh private staging. */
export async function importTask(source: string, target: string, workspace: boolean): Promise<Result<null>> {
  return result(async () => {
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
      catch (error) { return fail('invalid', String(error)); }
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
      return null;
    } finally { if (staging) await fs.rm(staging, { recursive: true, force: true }); }
  });
}

/** Native exit 75 is a content conflict; 76 means a declared output changed during capture. */
async function nativeContent(journal: Journal, action: 'capture' | 'restore' | 'append' | 'changed' | 'decoded' | 'membership' | 'members' | 'products', root: string, value?: unknown): Promise<Buffer> {
  if (action === 'membership') {
    try {
      if ((await nativeOutput(await sourceGit(root, ['rev-parse', '--is-inside-work-tree']))).toString().trim() !== 'true')
        throw Error('Source is not a work tree');
    }
    catch (error) {
      if (await lstat(join(root, '.git')).then(() => true, () => false)) fail('invalid', String(error));
      return nativeContent(journal, 'members', root);
    }
    const entries = (await sourceIndex(root)).toString('latin1').split('\0').filter(Boolean);
    return bytes(entries.map(entry => Buffer.from(entry.slice(entry.indexOf('\t') + 1), 'latin1').toString('hex')));
  }
  const { child, done: closed } = await nativeSpawn([await nativeTool('python3'), '-I', '-S', '-B', '-c', gitContentPython,
  evidenceRepository(journal), action, root, await nativeTool('git')], { env: {} });
  const chunks: Buffer[] = []; let error = '';
  child.stdout.on('data', bytes => chunks.push(Buffer.from(bytes))); child.stderr.on('data', bytes => { error += bytes; });
  child.stdin.on('error', () => undefined); child.stdin.end(value ? JSON.stringify(value) : undefined);
  const code = await closed;
  if (code !== 0) fail(code === 76 ? 'output_changed' : code === 75 ? 'conflict' : 'invalid', error);
  return Buffer.concat(chunks);
}
function checkedSnapshot(value: unknown): Snapshot {
  const snapshot = value as Snapshot;
  if (!snapshot || !/^[a-f0-9]{40}$/.test(snapshot.tree) || !['absent', 'file', 'directory', 'symlink', 'special'].includes(snapshot.kind)
    || !Number.isInteger(snapshot.mode) || snapshot.mode < 0 || snapshot.mode > 0o7777 || typeof snapshot.leaf !== 'string'
    || !Array.isArray(snapshot.modes) || !Array.isArray(snapshot.empty) || !Array.isArray(snapshot.specials)) fail('invalid',
      'Invalid Git content metadata');
  // Metadata paths describe observed byte names, independently of authored path syntax.
  const path = (hex: unknown) => {
    if (typeof hex !== 'string' || !/^(?:[a-f0-9]{2})*$/.test(hex)) fail('invalid', 'Invalid raw metadata path');
    const parts = Buffer.from(hex as string, 'hex').toString('latin1').split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\0'))) fail('invalid', 'Escaping metadata path');
  };
  if (snapshot.leaf) path(snapshot.leaf);
  for (const name of snapshot.empty) path(name);
  for (const row of [...snapshot.modes, ...snapshot.specials]) { if (!Array.isArray(row)) fail('invalid', 'Invalid metadata row'); path(row[0]); }
  return snapshot;
}
/** A project selection is absent for exact roots and null for the setup comparison base. */
export async function snapshotTask(journal: Journal, root: string, declared: readonly string[] = [], project?: readonly string[] | null): Promise<Result<Snapshot>> {
  return result(async () => { const captured = checkedSnapshot(decodeJSON(await nativeContent(journal, 'capture', root, { declared, project })));
    await publishObject(journal, captured.tree, 'content/' + captured.tree); return captured; });
}
async function snapshot(journal: Journal, root: string, declared: readonly string[] = [], project?: readonly string[] | null): Promise<Snapshot> {
  return known(await recordOperation<Snapshot>(journal, 'construct', { module: import.meta.url, method: 'snapshotTask', args: [journal, root, declared, project] }));
}
export function restoreTask(journal: Journal, root: string, captured: Snapshot, project?: readonly string[]): Promise<Result<true>> { return result(async () => {
  await canonical(dirname(root)); await nativeContent(journal, 'restore', root, { captured, project }); return true as const; }); }
async function input(scope: ContentScope, index: number): Promise<Ref> {
  const declaration = scope.brief.declaration.inputs[index], path = location(scope, declaration.path);
  await canonical(path, true);
  const captured = await snapshot(scope.journal, path);
  return known(await putEvidence(scope.journal, bytes({ format: 'flowcrew-baseline-v2', path: declaration.path, snapshot: captured })));
}
async function baselineSnapshot(scope: ContentScope, ref: Ref, path: string): Promise<Snapshot> {
  const manifest = await baselineManifest(scope.journal, ref);
  if (manifest.path !== path) fail('invalid', 'Baseline manifest identity mismatch');
  return manifest.snapshot;
}
function projectPaths(project: string, brief: AdmittedBrief): string[] {
  const { inputs, outputs, commands } = brief.declaration;
  return [...inputs.map(input => input.path), ...outputs.map(output => output.path), ...commands.flatMap(command => command.dependsOn ?? [])]
    .map(path => resolve(project, path)).filter(path => inside(project, path)).map(path => relative(project, path));
}
async function tree(scope: ContentScope, project: readonly string[] | null = projectPaths(scope.layout.project, scope.brief)): Promise<Tree> {
  known(await validateRecordLayout(scope.layout));
  const roots: Tree['roots'] = [{ path: PROJECT, snapshot: await snapshot(scope.journal, scope.layout.project,
    scope.authority.outputs.filter(output => output.write === 'project').map(output => output.absolute), project) }];
  const external = scope.authority.outputs.filter(output => output.write === 'exact').map(output => output.absolute).sort();
  for (const path of external) {
    if (external.some(other => other !== path && inside(other, path))) continue;
    await canonical(dirname(path)); roots.push({ path, snapshot: await snapshot(scope.journal, path, [path]) });
  }
  return { format: 'flowcrew-tree-v3', roots };
}

/** The root every generation has and `decodeTree` guarantees: the project, first and named by its path. */
const PROJECT = 'project';
const projectRoot = (tree: Tree) => tree.roots.find(root => root.path === PROJECT)!;

async function decodeTree(journal: Journal, manifest: Ref): Promise<Tree> {
  const parsed = decodeJSON(known(await readEvidence(journal, manifest))) as Tree;
  if (parsed?.format !== 'flowcrew-tree-v3' || Object.keys(parsed).some(key => !['format', 'roots'].includes(key)) ||
    !Array.isArray(parsed.roots) || !parsed.roots.length || parsed.roots[0].path !== PROJECT) fail('invalid', 'Invalid checkpoint manifest');
  const seen = new Set<string>();
  for (const root of parsed.roots) {
    if (!root || typeof root.path !== 'string' || seen.has(root.path) || (root.path !== PROJECT && !isAbsolute(root.path))) fail('invalid',
      'Invalid checkpoint root');
    seen.add(root.path); checkedSnapshot(root.snapshot);
    await git(journal, ['cat-file', '-e', root.snapshot.tree + '^{tree}']);
  }
  return parsed;
}
async function install(journal: Journal, root: string, captured: Snapshot, project?: readonly string[]): Promise<void> {
  known(await recordOperation(journal, 'restore', { module: import.meta.url, method: 'restoreTask', args: [journal, root, captured, project] }));
}
const flushDirectory = syncPath;
/**  Hash exactly declared inputs, including ignored/external paths and kind checks. `only` names declaration positions; the
 * result follows its order (default: every declared input). */
export function hashInputs(scope: ContentScope, only?: readonly number[]): Promise<Result<readonly Ref[]>> {
  return result(async () => {
    known(await validateRecordLayout(scope.layout));
    const refs: Ref[] = [];
    for (const index of only ?? scope.brief.declaration.inputs.keys()) {
      const ref = await input(scope, index);
      refs.push(ref);
    }
    return refs;
  });
}

/** Identify the selected project and exact external outputs. */
export function captureTree(scope: ContentScope): Promise<Result<Hash>> {
  return result(async () => known(await captureGeneration(scope)).sha256);
}

export function captureGeneration(scope: ContentScope): Promise<Result<Ref>> {
  return result(async () => known(await putEvidence(scope.journal, bytes(await tree(scope)))));
}

/** Native Git delta plus exact metadata generations; observed byte names stay in raw evidence. */
export function contentDelta(journal: Journal, before: Ref, after: Ref): Promise<Result<Ref>> {
  return result(async () => {
    const prior = await decodeTree(journal, before), next = await decodeTree(journal, after);
    const deltas = [];
    for (const root of prior.roots) {
      const following = next.roots.find(item => item.path === root.path);
      if (!following) fail('conflict', 'Generation roots changed');
      const raw = await git(journal, ['diff-tree', '--no-commit-id', '--raw', '-z', '-r', root.snapshot.tree, following!.snapshot.tree]);
      deltas.push({ root: root.path, git: raw.toString('base64'), before: root.snapshot, after: following!.snapshot });
    }
    return known(await putEvidence(journal, bytes({ before, after, deltas })));
  });
}

export { verifyRuntime } from './pin.js';

async function recordedTree(journal: Journal, sha256: Hash): Promise<Tree> {
  return decodeTree(journal, { sha256, path: 'git/objects/' + (await git(journal, ['rev-parse', 'refs/evidence/' + sha256])).toString().trim() });
}

/** Keep the setup bytes for comparison if an author changes ignore rules. Checkpoints use the frozen index membership. */
export function captureProductBase(scope: ContentScope, source: string): Promise<Result<Hash>> {
  return result(async () => {
    const base = known(await putEvidence(scope.journal, bytes(await tree(scope, null)))).sha256;
    const tracked = await nativeContent(scope.journal, 'membership', source);
    const ref = known(await putEvidence(scope.journal, tracked));
    await publishObject(scope.journal, evidenceOid(ref), 'products/' + base);
    return base;
  });
}

/** One product projection. Exact declarations override ignores; raw snapshots and output refs never change meaning. */
export function selectProducts(journal: Journal, base: Hash | undefined, snapshots: readonly Snapshot[], declared: readonly string[], prefix = '', context?: Snapshot, project?: string): Promise<Result<Snapshot[]>> {
  if (!inOperation && !(base === undefined && declared.includes(''))) return recordOperation(journal, 'construct', { module: import.meta.url,
    method: 'selectProducts', args: [journal, base, snapshots, declared, prefix, context, project] });
  return result(async () => {
    if (base === undefined && declared.includes('')) return [...snapshots];
    if (!base) return fail('invalid', 'Product selection needs a setup base');
    const original = projectRoot(await recordedTree(journal, base)).snapshot;
    const ref = (await git(journal, ['for-each-ref', '--format=%(objectname)', 'refs/products/' + base])).toString().trim();
    const tracked = ref ? decodeJSON(await git(journal, ['cat-file', 'blob', ref])) : null;
    // Both sides use current membership, so ignore edits cannot manufacture file changes.
    const selected = decodeJSON(await nativeContent(journal, 'products', journal.root, { original, snapshots, tracked, declared, prefix, context: context ?? snapshots.at(-1), project }));
    if (!Array.isArray(selected) || selected.length !== snapshots.length) fail('invalid', 'Invalid product selection');
    const products = (selected as unknown[]).map(checkedSnapshot);
    for (const snapshot of products) await publishObject(journal, snapshot.tree, 'content/' + snapshot.tree);
    return products;
  });
}
async function projectProducts(journal: Journal, base: Hash, snapshots: readonly Snapshot[], prefix = '', context?: Snapshot): Promise<Snapshot[]> {
  const state = known(await readProjection(journal));
  const project = state.launch.project;
  const declared = state.launch.brief.declaration.outputs.map(output => resolve(project, output.path))
    .filter(path => inside(project, path)).map(path => relative(project, path));
  return known(await selectProducts(journal, base, snapshots, declared, prefix, context, project));
}

type Root = Tree['roots'][number];
type Recorded = { readonly path: string; readonly what: string; readonly before: string; readonly after: string };
const octal = (mode: number) => '0' + mode.toString(8);
const fileType = (format: number) => ({ [constants.S_IFIFO]: 'fifo', [constants.S_IFSOCK]: 'socket', [constants.S_IFCHR]: 'character device',
  [constants.S_IFBLK]: 'block device' })[format] ?? 'special file';
/** How a changed name under `root` is shown: the project's own relative names, an exact output directory's children under its path. */
const displayPath = (root: Root, following: Root, name: string) => root.path === PROJECT ? name
  : root.snapshot.kind === 'directory' && following.snapshot.kind === 'directory' ? root.path + '/' + name : root.path;
/** What differs between two captures of one root beside its Git tree: the root's own mode and kind, and the snapshot's rows for
 * unusual modes, empty directories and special files, which Git cannot hold. */
function recordedDifferences(root: Root, following: Root): Recorded[] {
  const rows: Recorded[] = [];
  // A file root's mode is also one of the snapshot's mode rows below; only a directory root's own mode is recorded nowhere else.
  if (root.snapshot.kind === 'directory' && root.snapshot.mode !== following.snapshot.mode) rows.push({ path: root.path, what: 'mode', before: octal(root.snapshot.mode), after: octal(following.snapshot.mode) });
  if (root.snapshot.kind !== following.snapshot.kind) rows.push({ path: root.path, what: 'kind', before: root.snapshot.kind, after: following.snapshot.kind });
  const fields: { what: string; none: string; rows: (snapshot: Snapshot) => [string, string][] }[] = [
    { what: 'mode', none: 'default', rows: snapshot => snapshot.modes.map(([name, mode]) => [name, octal(mode)]) },
    { what: 'empty directory', none: 'no', rows: snapshot => snapshot.empty.map(name => [name, 'yes']) },
    { what: 'special file', none: 'none', rows: snapshot => snapshot.specials.map(([name, format, mode, device]) =>
      [name, `${fileType(format)} ${octal(mode)}${device ? ` device ${device}` : ''}`]) },
  ];
  for (const { what, none, rows: entries } of fields) {
    const left = new Map(entries(root.snapshot)), right = new Map(entries(following.snapshot));
    for (const name of [...new Set([...left.keys(), ...right.keys()])].sort()) if (left.get(name) !== right.get(name))
      rows.push({ path: displayPath(root, following, Buffer.from(name, 'hex').toString()), what, before: left.get(name) ?? none, after: right.get(name) ?? none });
  }
  return rows;
}
/** The captured roots of two generations, paired by root path. The one rule for a root the next generation lacks: it is `gone`, and counts as
 * changed wherever changes are listed. */
function pairedRoots(prior: Tree, next: Tree) {
  const pairs: { root: Root; following: Root }[] = [], gone: Root[] = [];
  for (const root of prior.roots) {
    const following = next.roots.find(item => item.path === root.path);
    if (following) pairs.push({ root, following }); else gone.push(root);
  }
  return { pairs, gone };
}

/** Write one recorded generation's project root into a fresh directory outside the project. This reads records only; it
 * replaces nothing the run owns, so it is record construction, not restoration. */
export function materializeProject(journal: Journal, tree: Hash, destination: string): Promise<Result<true>> {
  return result(async () => {
    const project = projectRoot(await recordedTree(journal, tree));
    return known(await recordOperation<true>(journal, 'construct', { module: import.meta.url, method: 'restoreTask',
      args: [journal, destination, project.snapshot] }));
  });
}

/** Explain a rejected non-author write using the already captured generations. */
export function changedTreePaths(journal: Journal, before: Hash, after: Hash): Promise<Result<readonly string[]>> {
  return result(async () => {
    const prior = await recordedTree(journal, before), next = await recordedTree(journal, after), changed = new Set<string>();
    const { pairs, gone } = pairedRoots(prior, next);
    for (const root of gone) changed.add(root.path);
    for (const { root, following } of pairs) {
      const names = await nativeContent(journal, 'changed', journal.root, {before:root.snapshot.tree,after:following.snapshot.tree});
      for (const name of names.toString().split('\0').filter(Boolean)) changed.add(displayPath(root, following, name));
      for (const row of recordedDifferences(root, following)) changed.add(row.path);
    }
    return [...changed].sort();
  });
}

/** What a reviewer needs to compare two captured generations without the engine's object store: the project change as one patch file,
 * its diffstat, the roots outside the project that changed, how many differences the Git patch cannot carry, and a command that extracts
 * the base project on demand. */
export interface ChangeView { readonly patch: string; readonly stat: string; readonly otherRoots: readonly string[];
  readonly unpatched: number; readonly baseCommand: string }

const shellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Write the `since` → `current` project change to `patchPath` (always, even when empty). A snapshot also records what Git cannot hold (see
 * `recordedDifferences`): those differences, in every root, follow the patch as a list of `path: what base → now`.
 * `base` is setup's tree, which owns what counts as a product. `since` stays in the object store; `baseCommand` materializes its Git tree under `baseDirectory` only when the reviewer runs it, so cost
 * follows use rather than tree size. That tree has file bytes, the executable bit and symlinks; it has no other mode, empty directory or
 * special file, and a component named `.git` or starting `.fcrw-` appears as `.fcrw-` plus the hex of its name. */
export function changeSince(journal: Journal, base: Hash, current: Hash, patchPath: string, baseDirectory: string,
  since = base): Promise<Result<ChangeView>> {
  return result(async () => {
    const prior = await recordedTree(journal, since), next = await recordedTree(journal, current);
    const { pairs, gone } = pairedRoots(prior, next), project = { root: projectRoot(prior), following: projectRoot(next) };
    const others = pairs.filter(({ root }) => root.path !== PROJECT);
    const diff = ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff'];
    const selected = await projectProducts(journal, base, [project.root.snapshot, project.following.snapshot]);
    project.root = { ...project.root, snapshot: selected[0] }; project.following = { ...project.following, snapshot: selected[1] };
    const trees = selected.map(snapshot => snapshot.tree);
    await git(journal, [...diff, '--binary', '--output=' + patchPath, ...trees]);
    const stat = (await git(journal, [...diff, '--stat', ...trees])).toString().trimEnd();
    const recorded = [project, ...others].flatMap(({ root, following }) => recordedDifferences(root, following));
    if (recorded.length) await appendFile(patchPath, '\n# Differences the patch above cannot carry (path: what, base -> now)\n'
      + recorded.map(row => `# ${JSON.stringify(row.path)}: ${row.what}, ${row.before} -> ${row.after}\n`).join(''));
    const otherRoots = [...gone, ...others.filter(({ root, following }) => root.snapshot.tree !== following.snapshot.tree
      || recordedDifferences(root, following).length).map(({ root }) => root)].map(root => root.path);
    const baseCommand = `mkdir -p ${shellWord(baseDirectory)} && ${shellWord(await nativeTool('git'))} --git-dir=${shellWord(evidenceRepository(journal))}`
      + ` archive ${projectRoot(prior).snapshot.tree} | tar -x -C ${shellWord(baseDirectory)}`;
    return { patch: patchPath, stat, otherRoots, unpatched: recorded.length, baseCommand };
  });
}

/** Capture settled bytes after closure; the caller commits the checkpoint with settlement. The tree is always read again. Whether the
 * checkpoint is safe is the caller's decision (settlement makes it from its frozen-input audit) and is recorded as given, with the
 * identities of the inputs that audit read. Evidence refs must already be authenticated by the settlement caller. */
export function captureCheckpoint(scope: ContentScope, address: AttemptAddress, parent: CheckpointId | null, state: Checkpoint['state'],
  evidence: readonly Ref[], audited: readonly Ref[]): Promise<Result<Checkpoint>> {
  return result(async () => {
    await quiescent(scope);
    if (address.run !== scope.layout.location.run || !idSchema.safeParse(address.stage).success || !idSchema.safeParse(address.attempt).success
      || !Number.isSafeInteger(address.invocation) || address.invocation < 1 || !['safe', 'quarantined'].includes(state)) fail('invalid',
        'Checkpoint identity mismatch');
    if (parent) known(await readCheckpoint(scope.journal, parent));
    const manifest = known(await putEvidence(scope.journal, bytes(await tree(scope))));
    return {
      id: 'checkpoint_' + randomUUID().replaceAll('-', ''), address, parent, state, manifest,
      tree: manifest.sha256, brief: scope.brief.digest, inputHashes: audited, evidence
    };
  });
}

export function readCheckpoint(journal: Journal, id: CheckpointId): Promise<Result<Checkpoint>> {
  return result(async () => (await selectedCheckpoint(journal, id)).checkpoint);
}
async function selectedCheckpoint(journal: Journal, id: CheckpointId) {
    const checkpoint = known(committedCheckpoint(journal, id));
    const manifest = await decodeTree(journal, checkpoint.manifest);
    if (digest(bytes(manifest)) !== checkpoint.tree || checkpoint.tree !== checkpoint.manifest.sha256) fail('invalid', 'Checkpoint tree mismatch');
    for (const ref of [...checkpoint.inputHashes, ...checkpoint.evidence]) known(await validateRecordRef(journal, ref));
    return {checkpoint, manifest};
}

/** Make the project and every exact output equal one recorded generation and return the tree read last, which authenticates it. Installing
 * rewrites every byte (staged copy, per-file flush, replace); reading the tree is far cheaper, so a tree that already is the generation is
 * left as it is. The owner of "these bytes are the ones the record names": checkpoint materialization and settlement of a stage that must
 * not change the work both restore through it. */
export function restoreTree(scope: ContentScope, tree: Hash): Promise<Result<Hash>> {
  return result(async () => {
    await quiescent(scope);
    const captured = await recordedTree(scope.journal, tree);
    return restoreCaptured(scope, tree, captured);
  });
}
async function restoreCaptured(scope: ContentScope, tree: Hash, captured: Tree): Promise<Hash> {
    const allowed = scope.authority.outputs.filter(output => output.write === 'exact').map(output => output.absolute);
    let current = known(await captureTree(scope));
    if (current !== tree) {
      await install(scope.journal, scope.layout.project, projectRoot(captured).snapshot, projectPaths(scope.layout.project, scope.brief));
      for (const root of captured.roots.slice(1)) await install(scope.journal, root.path, root.snapshot);
      for (const path of allowed) if (!captured.roots.some(root => inside(root.path, path))) await rm(path, { recursive: true, force: true });
      current = known(await captureTree(scope));
    }
    if (current !== tree) fail('conflict', 'Restored tree failed authentication');
    return current;
}

/**  Restore only safe checkpoint bytes under exclusive project claim, retired owners and observed group quiescence, recording materialization. */
export function materializeCheckpoint(scope: ContentScope, writer: Writer, checkpoint: Checkpoint): Promise<Result<Hash>> {
  return result(async () => {
    await quiescent(scope);
    const {checkpoint: committed, manifest: captured} = await selectedCheckpoint(scope.journal, checkpoint.id);
    if (!same(committed, checkpoint) || checkpoint.state !== 'safe' || checkpoint.brief !== scope.brief.digest
      || writer.journal.root !== scope.journal.root) fail('conflict', 'Checkpoint is not an admitted safe base');
    const allowed = scope.authority.outputs.filter(output => output.write === 'exact').map(output => output.absolute);
    for (const path of allowed) if (scope.layout.protectedRoots.some(root => inside(root, path) || inside(path, root))) fail('invalid',
      'Output overlaps protected records');
    for (const root of captured.roots.slice(1)) if (!allowed.includes(root.path)) fail('invalid', 'Undeclared checkpoint root');
    // Originals remain an independent authority, never a second renderer over the
    // selected Git generation. Authenticate supplied original refs before replacement.
    for (const [index, ref] of scope.outputBaseline.entries()) {
      const output = scope.authority.outputs[index];
      if (!output) fail('invalid', 'Unknown original output baseline');
      await baselineSnapshot(scope, ref, output.path);
    }
    // Refresh CAS before any destructive operation; callers must reconcile an unknown append.
    const events = known(await readProjection(scope.journal));
    if (events.status === 'cancelled' && deliveryFallback(events) !== checkpoint.id) fail('conflict',
      'Cancelled run cannot materialize an execution base');
    // Retain and journal current outputs before replacing any content, so an old base cannot erase later delivery bytes.
    const retained = known(await retainOutputs(scope));
    known(await appendEvents(writer, events.cursor, [{
      type: 'outputs_preserved', receipt: {
        preserved: false, artifacts: retained.artifacts,
        detail: ['Bytes retained before checkpoint materialization; final output obligations remain unchecked.', retained.detail].filter(Boolean).join('\n'),
      }
    }]));
    const boundary = known(await readProjection(scope.journal));
    if (boundary.status === 'cancelled' && deliveryFallback(boundary) !== checkpoint.id) fail('conflict',
      'Cancelled run cannot materialize an execution base');
    known(await appendEvents(writer, boundary.cursor, [{ type: 'checkpoint_restore_started', checkpoint: checkpoint.id }]));
    await quiescent(scope);
    const current = await restoreCaptured(scope, checkpoint.tree, captured);
    known(await settleFrozenInputs(scope, false));
    const completion = known(await readProjection(scope.journal));
    known(await appendEvents(writer, completion.cursor, [{ type: 'checkpoint_materialized', checkpoint: checkpoint.id }]));
    return current;
  });
}

/** Only attempt settlement may repair a changed frozen input. Admission uses the same comparison. */
export function settleFrozenInputs(scope: ContentScope, restore = true): Promise<Result<FrozenSettlement>> {
  return result(async () => {
    await safeScope(scope);
    let state: FrozenSettlement['state'] = 'unchanged';
    const evidence: Ref[] = [];
    const inputs: Ref[] = [];
    const baselines = scope.brief.declaration.inputs.some(input => input.frozen)
      ? await inputIdentities(scope.journal, scope.inputBaseline) : new Map();
    for (let index = 0; index < scope.brief.declaration.inputs.length; index++) {
      const declaration = scope.brief.declaration.inputs[index];
      if (!restore && !declaration.frozen) continue;
      const current = await input(scope, index);
      if (!declaration.frozen) { inputs.push(current); continue; }
      const baseline = originalInput(baselines, declaration.path);
      if (current.sha256 === baseline.ref.sha256) { inputs.push(current); continue; }
      if (!restore) fail('conflict', 'Frozen input identity changed');
      evidence.push(known(await putEvidence(scope.journal, bytes({ input: declaration.id, baseline: baseline.ref, observed: current }))));
      if (!inside(scope.layout.project, location(scope, declaration.path))) { state = 'quarantined';
        inputs.push(current); continue; }
      const restored = await result(async () => {
        const entries = baseline.snapshot;
        const path = location(scope, declaration.path);
        await canonical(dirname(path));
        if (entries.kind !== 'absent') await install(scope.journal, path, entries);
        else { await rm(path, { recursive: true, force: true }); await flushDirectory(dirname(path)); }
        const observed = await input(scope, index);
        if (observed.sha256 !== baseline.ref.sha256) fail('invalid', 'Restored input digest mismatch');
        return observed;
      });
      if (!restored.ok) fail(restored.kind, `${restored.detail}; frozen input ${declaration.id} differs from its baseline; mismatch evidence: ${evidence.at(-1)!.path} (${evidence.at(-1)!.sha256})`);
      inputs.push(known(restored));
      if (state !== 'quarantined') state = 'restored';
    }
    return { state, evidence, inputs };
  });
}
/** Retention observes actual declared bytes independently of publication obligations. */
export function retainOutputs(scope: ContentScope): Promise<Result<OutputReceipt>> {
  return result(async () => {
    await quiescent(scope);
    const projection = known(await readProjection(scope.journal));
    const artifacts: Ref[] = [], problems: string[] = [];
    for (const output of scope.authority.outputs) {
      try {
        const released = projection.outputs.findLast(receipt => receipt.released?.includes(output.path));
        const artifact = released ? (await retainedOutput(scope.journal, released.artifacts, output.path))!
          : await captureOutput(scope.journal, output.path, location(scope, output.path));
        artifacts.push(artifact);
      } catch (error) { problems.push('Output preservation failed: ' + output.path + ': ' + String(error)); }
    }
    const reviewed = projection.outputs.find(receipt => receipt.disposition === 'reviewed');
    let disposition: OutputReceipt['disposition'];
    if (reviewed && projection.launch.setup.tree && !same(reviewed.artifacts, artifacts)) {
      const current = await snapshot(scope.journal, scope.layout.project, [], projectPaths(scope.layout.project, scope.brief));
      const products = async (refs: readonly Ref[]) => Promise.all(refs.map(async ref => {
        const output = decodeJSON(known(await readEvidence(scope.journal, ref))) as { path: string; snapshot: Snapshot };
        return outputProduct(scope.journal, projection.launch.setup.tree, scope.layout.project, current, output);
      }));
      disposition = same(await products(reviewed.artifacts), await products(artifacts)) ? 'reviewed' : 'unreviewed';
    }
    return { preserved: problems.length === 0, artifacts, detail: problems.join('\n'), ...(disposition ? { disposition } : {}) };
  });
}
/** Delivery and disposition use the same projection of a retained output in the final project context. */
async function outputProduct(journal: Journal, base: Hash | undefined, project: string, current: Snapshot | undefined,
  output: { path: string; snapshot: Snapshot }): Promise<Snapshot> {
  const absolute = resolve(project, output.path), observed = checkedSnapshot(output.snapshot);
  return current && inside(project, absolute)
    ? (await projectProducts(journal, base!, [observed],
      relative(project, observed.kind === 'directory' ? absolute : dirname(absolute)), current))[0]
    : known(await selectProducts(journal, undefined, [observed], ['']))[0];
}
/** The caller puts the delivered tree in place; this owner checks declared delivery obligations. */
export async function preserveOutputs(scope: ContentScope): Promise<Result<OutputReceipt>> {
  return result(async () => {
    const receipt = known(await retainOutputs(scope)), problems: string[] = [];
    for (const artifact of receipt.artifacts) {
      const {path, snapshot: current} = decodeJSON(known(await readEvidence(scope.journal, artifact))) as {path: string; snapshot: Snapshot};
      const output = scope.authority.outputs.find(output => output.path === path)!;
      try {
        if (current.kind !== output.kind) problems.push('Output kind mismatch: ' + output.path);
        const baseline = scope.outputBaseline[scope.authority.outputs.indexOf(output)];
        if (!baseline) { problems.push('Missing original output: ' + output.path); continue; }
        const prior = await baselineSnapshot(scope, baseline, output.path);
        if ((output.delivery.original === 'absent' && prior.kind !== 'absent')
          || (output.delivery.original === 'present' && prior.kind === 'absent'))
          problems.push('Original output disposition mismatch: ' + output.path);
        if (output.delivery.append && !known(await recordOperation<boolean>(scope.journal, 'construct', {
          module: import.meta.url, method: 'appendTask', args: [scope.journal, prior, current] })))
          problems.push('Append prefix changed: ' + output.path);
      } catch (error) { problems.push(String(error)); }
    }
    return {...receipt, preserved: receipt.preserved && !problems.length, detail: [receipt.detail, ...problems].filter(Boolean).join('\n')};
  });
}
async function captureOutput(journal: Journal, path: string, absolute: string): Promise<Ref> {
  await canonical(absolute, true);
  const current = await snapshot(journal, absolute);
  return known(await putEvidence(journal, bytes({ format: 'flowcrew-output-v2', path, snapshot: current })));
}
async function retainedOutput(journal: Journal, artifacts: readonly Ref[], path: string): Promise<Ref | undefined> {
  for (const ref of artifacts) {
    const output = decodeJSON(known(await readEvidence(journal, ref))) as {path: string};
    if (output.path === path) return ref;
  }
}
/** Called while execution extents are still held, inside the existing record operation. */
export async function captureExecutionOutputs(journal: Journal, outputs: readonly RunAuthority['outputs'][number][]): Promise<Result<OutputReceipt>> {
  return result(async () => {
    const artifacts: Ref[] = [];
    for (const output of outputs) artifacts.push(await captureOutput(journal, output.path, output.absolute));
    return {preserved: false, artifacts, released: outputs.map(output => output.path), detail: 'Execution extent observation'};
  });
}

export interface DeliveryManifest {
  readonly outputs: readonly { path: string; archive: string; ref: Ref; absent?: true }[];
  /** Declared outputs that could not be captured, for example a symlink, and so have no copy here. */
  readonly unreadable?: readonly string[];
  /** Filled only by earlier versions, which wrote the delivery at land; acceptance now lives in the journal. */
  readonly acceptedUnmet: readonly AcceptedUnmetCriterion[];
}

/** Write what the run delivers while its tree is in place, and return the facts that record it. The caller commits them; without
 * them the directory is an unfinished attempt that no reader is told about. */
export async function writeDelivery(scope: ContentScope, outputs: OutputReceipt, base: Hash | undefined): Promise<Result<readonly JournalPayload[]>> {
  const delivery = deliveryDirectory(scope.journal.root);
  const written = await recordOperation<readonly AcceptedUnmetCriterion[]>(scope.journal, 'construct', {
    module: import.meta.url, method: 'materializeDelivery', args: [scope.journal, outputs.artifacts, delivery, base] });
  if (!written.ok) return written;
  return { ok: true, value: [{ type: 'outputs_preserved', receipt: outputs }, { type: 'delivery_preserved', at: new Date().toISOString(), delivery },
    ...(written.value.length ? [{ type: 'unmet_accepted' as const, entries: written.value }] : [])] };
}
/** A run that goes on has not delivered: what an interrupted end left at the delivery address goes before the tree changes again. */
export async function discardUnrecordedDelivery(scope: ContentScope): Promise<void> {
  await rm(deliveryDirectory(scope.journal.root), { recursive: true, force: true });
}

/** Build privately, then publish the complete archive without replacing a delivery.
 * A retry authenticates an already published archive against the same artifacts. */
export function materializeDelivery(journal: Journal, artifacts: readonly Ref[], destination: string,
  base?: Hash): Promise<Result<readonly AcceptedUnmetCriterion[]>> {
  return result(async () => {
    const fs = await import('node:fs/promises');
    let existing: DeliveryManifest | undefined;
    try { existing = JSON.parse(await fs.readFile(join(destination, 'manifest.json'), 'utf8')) as DeliveryManifest; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const acceptedUnmet = existing?.acceptedUnmet ?? [];
    const staging = join(dirname(dirname(journal.root)), 'work', basename(journal.root), 'delivery');
    await fs.mkdir(dirname(staging), { recursive: true });
    await fs.rm(staging, { recursive: true, force: true });
    await fs.mkdir(staging);
    const outputs: {path: string; snapshot: Snapshot; ref: Ref}[] = [];
    for (const ref of artifacts) outputs.push({...decodeJSON(known(await readEvidence(journal, ref))) as {path: string; snapshot: Snapshot}, ref});
    const state = known(await readProjection(journal)), project = state.launch.project;
    const original = base === undefined ? undefined : projectRoot(await recordedTree(journal, base)).snapshot;
    const current = base === undefined ? undefined : await snapshot(journal, project, [], projectPaths(project, state.brief));
    const selected = original && current ? await projectProducts(journal, base!, [original, current]) : undefined;
    const manifest: DeliveryManifest['outputs'][number][] = [];
    const unreadable = state.brief.declaration.outputs.map(output => output.path).filter(path => !outputs.some(output => output.path === path));
    for (const [index, output] of outputs.entries()) {
      const archive = isAbsolute(output.path) ? join('external', String(index)) : join('project', output.path);
      const captured = await outputProduct(journal, base, project, current, output);
      const ref = same(captured, output.snapshot) ? output.ref
        : known(await putEvidence(journal, bytes({ format: 'flowcrew-output-v2', path: output.path, snapshot: captured })));
      manifest.push({path: output.path, archive, ref, ...(output.snapshot.kind === 'absent' ? { absent: true } : {})});
      const target = resolve(staging, archive);
      if (!inside(staging, target)) fail('invalid', 'Delivery escapes its destination');
      if (captured.kind === 'absent') continue;
      await fs.mkdir(dirname(target), { recursive: true });
      known(await restoreTask(journal, target, checkedSnapshot(captured)));
    }
    await fs.writeFile(join(staging, 'manifest.json'), bytes({ outputs: manifest, ...(unreadable.length ? { unreadable } : {}), acceptedUnmet }),
      {flag: 'wx', flush: true});
    const reviews = reviewHistory(state);
    if (reviews.length) await fs.writeFile(join(staging, REVIEWS_FILE), JSON.stringify(reviews, null, 2) + '\n', {flag: 'wx', flush: true});
    const patch = join(staging, 'changes.patch');
    if (selected) {
      const trees = JSON.parse((await nativeContent(journal, 'decoded', journal.root, selected.map(snapshot => snapshot.tree))).toString()) as string[];
      // Inside a larger Git work tree, git apply reads patch paths from that tree's top and silently skips all others.
      const prefix = await sourceGit(state.launch.setup.project, ['rev-parse', '--show-prefix']).then(nativeOutput)
        .then(output => output.toString().replace(/\n$/, ''), () => '');
      await git(journal, ['-c', 'core.quotepath=off', 'diff', '--no-color', '--no-ext-diff', '--binary', '--output=' + patch,
        ...(prefix ? ['--no-renames', `--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`] : []), ...trees]);
    }
    else await fs.writeFile(patch, '# Base unknown: no project patch is available. Retained outputs are listed in manifest.json.\n');
    await syncPath(patch);
    await syncPath(staging);
    await fs.mkdir(dirname(destination), { recursive: true });
    try {
      await fs.lstat(destination);
      await canonical(destination);
      if (!same(await snapshot(journal, destination), await snapshot(journal, staging)))
        fail('conflict', 'Existing delivery differs from preserved bytes');
      await fs.rm(staging, { recursive: true });
    } catch (error) {
      if (existing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await publishNoReplace(staging, destination);
    }
    await syncPath(destination);
    await syncPath(dirname(destination));
    await syncPath(dirname(dirname(destination)));
    return acceptedUnmet;
  });
}

const gitContentPython = String.raw`import os, sys, json, stat, subprocess, hashlib, shutil, tempfile, socket, fcntl, contextlib
repo, action, root = map(os.fsencode, sys.argv[1:4])
git_binary=os.fsencode(sys.argv[4])
declared=[]
env = {b'PATH': b'/usr/bin', b'GIT_CONFIG_NOSYSTEM': b'1', b'GIT_CONFIG_GLOBAL': b'/dev/null', b'GIT_DIR':repo,
       b'GIT_WORK_TREE': os.path.dirname(root)}
def git(*args, data=None, exits=(0,)):
    r=subprocess.run([git_binary,b'-c',b'core.fsyncObjectFiles=false',b'-c',b'pack.compression=1',
      b'-c',b'gc.auto=0',b'-c',b'core.autocrlf=false',b'-c',b'core.filemode=true',*args],
      env=env,cwd=env[b'GIT_WORK_TREE'],input=data,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    if r.returncode not in exits: raise RuntimeError(r.stderr.decode('utf8','replace'))
    return r.stdout
prefix=b'.fcrw-'
def mapped(path):
    return b'/'.join(prefix+c.hex().encode() if c==b'.git' or c.startswith(prefix) else c for c in path.split(b'/'))
def decoded(path):
    return b'/'.join(bytes.fromhex(c[len(prefix):].decode()) if c.startswith(prefix) else c for c in path.split(b'/'))
def stamp(s):return (s.st_dev,s.st_ino,s.st_mode,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
def sync(path):
    fd=os.open(path,os.O_RDONLY|os.O_CLOEXEC|os.O_NOFOLLOW)
    try:os.fsync(fd)
    finally:os.close(fd)
# One capture stores its new objects in one pack: written into a private object directory (nothing in it is durable), packed by
# git pack-objects, which fsyncs the pack and its index once, then the pack directory is fsynced. A capture therefore costs a
# constant number of flushes, however many objects it stores; no object is visible to the journal before that returns.
def seal(quarantine):
    fan=[d for d in os.listdir(quarantine) if len(d)==2]
    names=[d+n for d in fan for n in os.listdir(quarantine+b'/'+d)]
    if names:git(b'pack-objects',b'-q',b'--window=0',repo+b'/objects/pack/pack',data=b''.join(n+b'\n' for n in names))
    packs=quarantine+b'/pack'
    # A file above core.bigFileThreshold is streamed into a pack of its own; adopt it whole, index last.
    if os.path.isdir(packs):
        for n in sorted(os.listdir(packs),key=lambda n:n.endswith(b'.idx')):
            if n.endswith((b'.pack',b'.idx')):os.rename(packs+b'/'+n,repo+b'/objects/pack/'+n)
    sync(repo+b'/objects/pack')
# A capture or a restore owns everything it writes into the evidence repository: its index, and for a capture its new objects, live in
# one private directory that is removed with it, so a process killed at any point blocks no later one. Every live user holds
# capture.lock shared; the kernel drops a killed one's hold. A process that can take it exclusive therefore knows every private-*
# directory left in the repository is dead, and removes them.
@contextlib.contextmanager
def private(objects):
    guard=os.open(repo+b'/capture.lock',os.O_RDWR|os.O_CREAT|os.O_CLOEXEC,0o600)
    try:
        try:fcntl.flock(guard,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:pass
        else:
            for n in os.listdir(repo):
                if n.startswith(b'private-'):shutil.rmtree(repo+b'/'+n,ignore_errors=True)
        fcntl.flock(guard,fcntl.LOCK_SH)
        directory=os.fsencode(tempfile.mkdtemp(prefix='private-',dir=os.fsdecode(repo)))
        names=(b'GIT_INDEX_FILE',b'GIT_OBJECT_DIRECTORY',b'GIT_ALTERNATE_OBJECT_DIRECTORIES');outer=[env.get(n) for n in names]
        env[names[0]]=directory+b'/index'
        if objects:env[names[1]]=directory;env[names[2]]=repo+b'/objects'
        try:yield directory
        finally:
            for n,v in zip(names,outer):
                if v is None:env.pop(n,None)
                else:env[n]=v
            shutil.rmtree(directory,ignore_errors=True)
    finally:os.close(guard)
def ignored(work, paths):
    previous=env[b'GIT_WORK_TREE'];env[b'GIT_WORK_TREE']=work
    try:
        raw=git(b'-c',b'core.bare=false',b'-c',b'core.excludesFile=/dev/null',b'check-ignore',
            b'--no-index',b'--stdin',b'-z',data=b''.join(b'./'+name+b'\0' for name in paths),exits=(0,1))
        return {name[2:] for name in raw.split(b'\0') if name}
    finally:env[b'GIT_WORK_TREE']=previous
def parents(names):
    result={b''}
    for name in names:
        parent=os.path.dirname(name)
        while parent not in result:
            result.add(parent);parent=os.path.dirname(parent)
    return result
def project_entries(root, declared, context=None):
    refs=git(b'for-each-ref',b'--format=%(objectname)',b'refs/products/').splitlines()
    tracked={bytes.fromhex(name) for oid in refs for name in json.loads(git(b'cat-file',b'blob',oid)) or []}
    declared={os.fsencode(name) for name in declared};ancestors=parents(tracked|declared)
    selected=set();directories=set();excluded=set();dirs=[(b'',b'' in declared)]
    while dirs:
        rows=[]
        for parent,forced in dirs:
            for entry in os.scandir(os.path.join(root,parent)):
                name=os.path.join(parent,entry.name)
                if name==b'.git':continue
                directory=entry.is_dir(follow_symlinks=False)
                if context and directory:
                    try:os.makedirs(os.path.join(context,name),exist_ok=True)
                    except (FileExistsError,NotADirectoryError):pass
                rows.append((name,directory,forced or name in declared))
        hidden=ignored(context or root,[name for name,directory,forced in rows
            if not forced and name not in tracked]) if rows else set()
        excluded.update(hidden);dirs=[]
        for name,directory,forced in rows:
            admitted=name not in hidden
            if admitted and (not directory or forced or name in tracked):selected.add(name)
            if directory:
                directories.add(name)
                if admitted or name in ancestors:dirs.append((name,forced))
    return selected,directories,excluded
def bind_socket(path):
    # bind(2) takes at most 104 bytes on macOS and 108 on Linux (unix(7), sys/un.h), and a restored path under a long
    # run directory is longer. Bind a short name in a fresh directory beside it, then rename the entry into place.
    back=os.open('.',os.O_RDONLY)
    try:
        os.chdir(os.path.dirname(path))
        holder=os.path.relpath(tempfile.mkdtemp(prefix=b'.sock-',dir=b'.'))
        sock=socket.socket(socket.AF_UNIX)
        try:sock.bind(holder+b'/s')
        finally:sock.close()
        os.rename(holder+b'/s',os.path.basename(path));os.rmdir(holder)
    finally:
        os.fchdir(back);os.close(back)
def capture(root, project=False):
    with private(True) as quarantine:
        value=observe(root,project);seal(quarantine);return value
def observe(root, project):
    files=[]; modes=[]; empty=[]; specials=[]; stamps={}
    # A declared output that does not exist yet is not in the stamps, so its appearing is checked by name.
    absent=[d for d in declared if not os.path.lexists(d)]
    try:rs=os.lstat(root)
    except FileNotFoundError:rs=None
    kind=('absent' if rs is None else 'directory' if stat.S_ISDIR(rs.st_mode) else
      'file' if stat.S_ISREG(rs.st_mode) else 'symlink' if stat.S_ISLNK(rs.st_mode) else 'special')
    # Classify once with lstat: a symlink to a directory must never become Git's worktree.
    env[b'GIT_WORK_TREE']=root if kind=='directory' else repo if kind=='absent' else os.path.dirname(root)
    children=None
    if project is not False and project is not None:
        children={}
        selected,_,_=project_entries(root,project)
        for name in sorted((selected|parents(selected))-{b''}):
            children.setdefault(os.path.dirname(name),[]).append(os.path.basename(name))
    def visit(path, name):
        s=os.lstat(path);stamps[path]=stamp(s);mode=stat.S_IMODE(s.st_mode)
        if stat.S_ISDIR(s.st_mode):
            names=children.get(name,[]) if children is not None else sorted(os.listdir(path))
            if project is None and not name:names=[child for child in names if child!=b'.git']
            if not names and name:empty.append(name.hex())
            if mode!=0o755 and name:modes.append([name.hex(),mode])
            for n in names:visit(path+b'/'+n,name+b'/'+n if name else n)
        elif stat.S_ISREG(s.st_mode) or stat.S_ISLNK(s.st_mode):
            files.append(name)
            normal=0o777 if stat.S_ISLNK(s.st_mode) else 0o755 if mode & 0o111 else 0o644
            if mode!=normal:modes.append([name.hex(),mode])
        else:specials.append([name.hex(),stat.S_IFMT(s.st_mode),mode,s.st_rdev])
    if rs:visit(root,b'' if kind=='directory' else os.path.basename(root))
    def check_stamps():
        def moved(path):
            try:return stamp(os.lstat(path))!=stamps[path]
            except FileNotFoundError:return True
        changed=[p for p in stamps if moved(p)]
        # Only a changed path that is a declared output, or inside one, is the declared output changing.
        late=[p for p in changed if any(p==d or p.startswith(d+b'/') for d in declared)]+[d for d in absent if os.path.lexists(d)]
        if changed or late:
            print('Content changed during Git capture: '+os.fsdecode((late or changed)[0]),file=sys.stderr);sys.exit(76 if late else 75)
    try:
        # Every capture reads current bytes; filesystem stats are not content identity.
        git(b'read-tree',b'--empty')
        normal=[f for f in files if mapped(f)==f]
        if normal:git(b'update-index',b'--add',b'--remove',b'-z',b'--stdin',data=b'\0'.join(normal)+b'\0')
        for f in files:
            if mapped(f)==f:continue
            path=root+b'/'+f if kind=='directory' else root
            s=os.lstat(path)
            if stat.S_ISLNK(s.st_mode):oid=git(b'hash-object',b'--no-filters',b'-w',b'--stdin',data=os.readlink(path)).strip();mode=b'120000'
            else:oid=git(b'hash-object',b'--no-filters',b'-w',b'--',path).strip();mode=b'100755' if s.st_mode & 0o111 else b'100644'
            git(b'update-index',b'--add',b'--cacheinfo',mode,oid,mapped(f))
        tree=git(b'write-tree').strip().decode()
        # write-tree stores nothing for a tree git already knows, and git knows the empty tree without holding it; the capture's pack is
        # made from what the private directory holds, so the root tree is written here, whatever it is, to make the ref that names it safe.
        git(b'hash-object',b'-t',b'tree',b'-w',b'--stdin',data=git(b'cat-file',b'tree',tree))
        value={'tree':tree,'kind':kind,'mode':stat.S_IMODE(rs.st_mode) if rs else 0,'leaf':os.path.basename(root).hex() if rs and kind!='directory' else '',
               'modes':modes,'empty':empty,'specials':specials}
        if kind=='file':
            oid=git(b'ls-files',b'--stage',b'-z').split()[1]
            child=subprocess.Popen([git_binary,b'cat-file',b'blob',oid],env=env,stdout=subprocess.PIPE)
            h=hashlib.sha256()
            for chunk in iter(lambda:child.stdout.read(65536),b''):h.update(chunk)
            if child.wait():raise RuntimeError('Cannot authenticate root file')
            value['sha256']=h.hexdigest()
        return value
    # A failed Git read can itself be evidence of a moving source. Classify it
    # with the same stamps before propagating any otherwise unchanged failure.
    finally:check_stamps()
if action==b'capture':
    options=json.load(sys.stdin);declared=[os.fsencode(p) for p in options['declared']]
    print(json.dumps(capture(root,options.get('project',False)),separators=(',',':')))
elif action==b'members':
    selected,_,_=project_entries(root,[])
    print(json.dumps([name.hex() for name in sorted(selected)]))
elif action==b'restore':
    options=json.load(sys.stdin);value=options['captured'];project=options.get('project')
    # Restore uses a distinct protected index, in a private directory.
    held=contextlib.ExitStack();private_dir=held.enter_context(private(False))
    staging=os.fsencode(tempfile.mkdtemp(prefix='.restore-',dir=os.fsdecode(os.path.dirname(root))))
    try:
        git(b'read-tree',value['tree'].encode())
        git(b'checkout-index',b'--all',b'--prefix='+staging+b'/')
        # Rename byte-name gaps deepest first; no symlink is traversed.
        for directory,dirs,files in os.walk(staging,topdown=False,followlinks=False):
            for name in dirs+files:
                actual=decoded(name)
                if actual!=name:os.rename(directory+b'/'+name,directory+b'/'+actual)
        for name in value['empty']:os.makedirs(staging+b'/'+bytes.fromhex(name),exist_ok=True)
        # Git's executable bit does not encode full permissions; checkout obeys umask.
        # Normalize the Git defaults before applying the explicitly retained mode gaps.
        for directory,dirs,files in os.walk(staging,followlinks=False):
            os.chmod(directory,0o755)
            for name in files:
                path=directory+b'/'+name;s=os.lstat(path)
                if stat.S_ISREG(s.st_mode):os.chmod(path,0o755 if s.st_mode & 0o111 else 0o644)
        for name,kind,mode,rdev in value['specials']:
            path=staging+b'/'+bytes.fromhex(name)
            os.makedirs(os.path.dirname(path),exist_ok=True)
            if kind==stat.S_IFSOCK:bind_socket(path)
            else:os.mknod(path,kind|mode,rdev)
            os.chmod(path,mode)
        for name,mode in reversed(value['modes']):
            path=staging+b'/'+bytes.fromhex(name)
            if not os.path.islink(path):os.chmod(path,mode)
        payload=staging if value['kind']=='directory' else staging+b'/'+bytes.fromhex(value['leaf'])
        if value['kind'] not in ('absent','symlink'):os.chmod(payload,value['mode'])
        if value['kind']!='absent':
            observed=capture(payload)
            # The staged reconstruction is authenticated before replacing any live bytes.
            if observed!=value:raise RuntimeError('Git materialization differs from selected snapshot: '+json.dumps({'expected':value,'observed':observed}))
            for directory,dirs,files in os.walk(staging,topdown=False,followlinks=False):
                for name in files:
                    path=directory+b'/'+name
                    if stat.S_ISREG(os.lstat(path).st_mode):sync(path)
                sync(directory)
        if project is not None:
            # Evaluate deletions under the rules being restored, so temporarily unignored files survive.
            rules=private_dir+b'/rules';os.mkdir(rules);desired={}
            for directory,dirs,files in os.walk(staging,followlinks=False):
                for name in dirs+files:
                    path=directory+b'/'+name;relative=os.path.relpath(path,staging)
                    desired[relative]=os.stat(path,follow_symlinks=False)
                    if name==b'.gitignore' and stat.S_ISREG(desired[relative].st_mode):
                        rule=rules+b'/'+relative;os.makedirs(os.path.dirname(rule),exist_ok=True);shutil.copyfile(path,rule)
            current,directories,excluded=project_entries(root,project,rules)
            keep=excluded|parents(excluded)
            for name in sorted(desired.keys() & keep):
                if name not in directories or not stat.S_ISDIR(desired[name].st_mode):
                    print('Checkpoint path conflicts with ignored content: '+os.fsdecode(name),file=sys.stderr);sys.exit(75)
            for name in sorted((current|directories)-desired.keys()-keep,reverse=True):
                path=root+b'/'+name
                if name in directories:os.rmdir(path)
                else:os.unlink(path)
            for name,s in sorted(desired.items()):
                target=root+b'/'+name;directory=name in directories
                if stat.S_ISDIR(s.st_mode):
                    if os.path.lexists(target) and not directory:os.unlink(target)
                    os.makedirs(target,exist_ok=True)
                else:
                    if directory:os.rmdir(target)
                    os.replace(staging+b'/'+name,target)
            for name,s in sorted(desired.items(),reverse=True):
                if stat.S_ISDIR(s.st_mode):os.chmod(root+b'/'+name,stat.S_IMODE(s.st_mode));sync(root+b'/'+name)
            os.chmod(root,value['mode']);sync(root)
        elif os.path.lexists(root):
            if os.path.isdir(root) and not os.path.islink(root):shutil.rmtree(root)
            else:os.unlink(root)
        if project is None and value['kind']!='absent':
            os.rename(payload,root)
            if value['kind']!='symlink':os.chmod(root,value['mode'])
        sync(os.path.dirname(root))
    finally:
        if os.path.exists(staging):shutil.rmtree(staging)
        held.close()
elif action==b'products':
    value=json.load(sys.stdin)
    def select(snapshot,tracked,declared,prefix=b'',context=None,within=None):
        with private(True) as directory:
            work=directory+b'/work';os.mkdir(work);env[b'GIT_WORK_TREE']=work
            rows=[row.split(b'\t',1) for row in git(b'ls-tree',b'-r',b'-t',b'-z',snapshot['tree'].encode()).split(b'\0') if row]
            entries=[(header,name) for header,name in rows if header.split()[1]!=b'tree']
            def full(name):return prefix+b'/'+name if prefix else name
            declared_dirs={decoded(name) for header,name in rows if header.split()[1]==b'tree' and full(decoded(name)) in declared}
            names={decoded(name) for header,name in entries}
            # Git reads only these captured ignore files, never the source's private excludes or host preferences.
            ignores=[row.split(b'\t',1) for row in git(b'ls-tree',b'-r',b'-z',(context or snapshot)['tree'].encode()).split(b'\0') if row]
            for header,name in ignores:
                path=decoded(name)
                if path.split(b'/')[-1]==b'.gitignore' and header.startswith(b'100'):
                    target=work+b'/'+path;os.makedirs(os.path.dirname(target),exist_ok=True)
                    with open(target,'wb') as f:f.write(git(b'cat-file',b'blob',header.split()[2]))
            directories={bytes.fromhex(name) for name in snapshot['empty']} | declared_dirs
            for name,mode in snapshot['modes']:
                path=bytes.fromhex(name)
                if path not in names:directories.add(path)
            names.update(directories)
            names.update(bytes.fromhex(row[0]) for field in ('modes','specials') for row in snapshot[field])
            for name in directories:
                try:os.makedirs(work+b'/'+full(name),exist_ok=True)
                # The final ignore context owns the scratch layout when an earlier directory became a file.
                except (FileExistsError,NotADirectoryError):pass
            hidden=ignored(work,sorted(full(name) for name in names))
            def metadata(name):return full(name)==b'.git' or full(name).startswith(b'.git/')
            admitted={name for name in names if not metadata(name) and (full(name) not in hidden or full(name) in tracked or full(name) in declared)
                and (within is None or name in within)}
            def selected(name):return name in admitted or any(child.startswith(name+b'/') for child in admitted)
            git(b'read-tree',snapshot['tree'].encode())
            removed=[name for header,name in entries if decoded(name) not in admitted]
            if removed:git(b'update-index',b'--force-remove',b'-z',b'--stdin',data=b'\0'.join(removed)+b'\0')
            tree=git(b'write-tree').strip()
            git(b'hash-object',b'-t',b'tree',b'-w',b'--stdin',data=git(b'cat-file',b'tree',tree))
            result=dict(snapshot,tree=tree.decode())
            if metadata(b'' if snapshot['kind']=='directory' else bytes.fromhex(snapshot['leaf'])):
                result.update(kind='absent',mode=0,leaf='');result.pop('sha256',None)
            for field in ('modes','empty','specials'):
                result[field]=[row for row in snapshot[field] if selected(bytes.fromhex(row if field=='empty' else row[0]))]
            result['empty']=sorted(set(result['empty']) | {name.hex() for name in directories if name in admitted and not any(child.startswith(name+b'/') for child in admitted)})
            seal(directory)
            return result,{full(name) for name in admitted}
    original=value['original'];snapshots=value['snapshots'];context=value['context'];tracked=value['tracked']
    if tracked is not None:
        if not isinstance(tracked,list) or any(not isinstance(name,str) for name in tracked):raise ValueError('Invalid tracked membership')
        tracked={bytes.fromhex(name) for name in tracked}
    declared=[os.fsencode(path) for path in value['declared']];within=None
    if tracked is None or original in snapshots:
        final={decoded(name) for name in git(b'ls-tree',b'-r',b'--name-only',b'-z',context['tree'].encode()).split(b'\0')}
        hidden=project_entries(os.fsencode(value['project']),value['declared'])[2] if value.get('project') else set()
        _,own=select(original,tracked or set(),declared)
        # The final view omits an ignore file that ignores itself. A setup path it lacks was deleted only if neither setup's rules nor the copy's hide it.
        within={name for name in own if name in declared or name in (tracked or ()) or not ({name}|parents({name}))&hidden}|final
        if tracked is None:tracked=own
    print(json.dumps([select(snapshot,tracked,declared,os.fsencode(value['prefix']),context,within if snapshot==original else None)[0] for snapshot in snapshots]))
elif action==b'decoded':
    def decode_tree(oid):
        rows=[]
        for row in git(b'ls-tree',b'-z',oid).split(b'\0'):
            if not row:continue
            header,name=row.split(b'\t',1);mode,kind,child=header.split()
            if kind==b'tree':child=decode_tree(child)
            rows.append(mode+b' '+kind+b' '+child+b'\t'+decoded(name)+b'\0')
        return git(b'mktree',b'-z',data=b''.join(rows)).strip()
    print(json.dumps([decode_tree(oid.encode()).decode() for oid in json.load(sys.stdin)]))
elif action==b'changed':
    pair=json.load(sys.stdin)
    names=git(b'diff-tree',b'--no-commit-id',b'--name-only',b'-z',b'-r',pair['before'].encode(),pair['after'].encode())
    sys.stdout.buffer.write(b'\0'.join(decoded(name) for name in names.split(b'\0') if name))
elif action==b'append':
    pair=json.load(sys.stdin);original=pair['original'];current=pair['current']
    def entries(value):
        result={}
        for row in git(b'ls-tree',b'-r',b'-t',b'-z',value['tree'].encode()).split(b'\0'):
            if row:
                header,path=row.split(b'\t',1);result[path]=header.split()
        return result
    def prefix_equal(before,after):
        sizes=[git(b'cat-file',b'-s',oid).strip() for oid in (before,after)]
        children=[subprocess.Popen([git_binary,b'cat-file',b'blob',oid],env=env,stdout=subprocess.PIPE) for oid in (before,after)]
        hashes=[hashlib.sha1(b'blob '+size+b'\0') for size in sizes];ok=True
        while True:
            a=children[0].stdout.read(65536)
            if not a:break
            b=children[1].stdout.read(len(a));hashes[0].update(a);hashes[1].update(b)
            if a!=b:ok=False
        for b in iter(lambda:children[1].stdout.read(65536),b''):hashes[1].update(b)
        codes=[child.wait() for child in children]
        if any(codes) or any(h.hexdigest().encode()!=oid for h,oid in zip(hashes,(before,after))):raise RuntimeError('Append evidence authentication failed')
        return ok
    ok=original['kind']=='absent' or original['kind']==current['kind']
    prior=entries(original);after=entries(current)
    for path,row in prior.items():
        next=after.get(path)
        if next is None or row[1]!=next[1] or row[0][:3]!=next[0][:3]:ok=False;break
        if row[1]==b'tree' or row[2]==next[2]:continue
        if row[0]==b'120000' or not prefix_equal(row[2],next[2]):ok=False;break
    for raw in original['empty']:
        next=after.get(mapped(bytes.fromhex(raw)))
        if raw not in current['empty'] and (next is None or next[1]!=b'tree'):ok=False
    for row in original['specials']:
        if row not in current['specials']:ok=False
    print('true' if ok else 'false')
else:raise ValueError('unknown content operation')
`;

export function appendTask(journal: Journal, original: Snapshot, current: Snapshot): Promise<Result<boolean>> {
  return result(async () => (await nativeContent(journal, 'append', journal.root, { original, current })).toString().trim() === 'true'); }
