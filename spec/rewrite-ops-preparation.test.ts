import { beforeEach, afterEach, expect, it } from 'vitest';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { admitInputs, admitPreparation, preparationPaths } from '../dist-rewrite/ops/setup.js';
import { fixture, hash, ok, type Fixture } from './rewrite-ops-fixture.js';
let f: Fixture;
beforeEach(async () => { f = await fixture(); });
afterEach(async () => { await f.clean(); });

it('preparation refuses dependencies through symlinks and allows future project paths', async () => {
  await symlink(f.root,join(f.source,'alias'));
  const runtime = {source:f.source,project:join(f.root,'work','Dependencies','project'),
    workRoot:join(f.root,'work','Dependencies'),protectedRoots:[f.source],backend:'codex' as const,environment:{}};
  const command = {id:'Check',argv:['/synthetic/check'],env:{},inputs:[],required:true};
  const declaration = {...f.brief.declaration,commands:[{...command,dependsOn:['alias/target']}]};
  expect(await admitPreparation(declaration,f.configuration,runtime)).toMatchObject({ok:false,kind:'invalid',detail:expect.stringContaining('checkpoint trees record symlinks')});
  expect((await admitPreparation({...declaration,commands:[{...command,dependsOn:['future/file']}]},f.configuration,runtime)).ok).toBe(true);
});

it('preparation owns raw root identities and refuses engine destination overlap', async () => {
  const storeAlias = join(f.root, 'store-alias'), sourceAlias = join(f.root, 'source-alias');
  await symlink(f.root, storeAlias); await symlink(f.source, sourceAlias);
  const canonical = { project: f.source, storeRoot: f.root, home: join(f.root, 'future-state') };
  expect(await preparationPaths({ project: sourceAlias, storeRoot: storeAlias,
    home: join(storeAlias, 'future-state') }, 'Parity')).toEqual(ok({ ...canonical, target: join(f.root, 'work', 'Parity', 'project') }));
  const runtime = { source: f.source, project: join(f.root, 'work', 'Parity', 'project'),
    workRoot: join(f.root, 'work', 'Parity'), protectedRoots: [f.source], backend: 'codex' as const, environment: {} };
  const configuration = { ...f.configuration, devices: [] };
  const physical = await admitPreparation(f.brief.declaration, configuration, runtime);
  expect(physical.ok).toBe(true);
  const aliased = await admitPreparation(f.brief.declaration, configuration, { ...runtime,
    source: sourceAlias, project: join(storeAlias, 'work', 'Parity', 'project'),
    workRoot: join(storeAlias, 'work', 'Parity'), protectedRoots: [sourceAlias] });
  expect(aliased).toEqual(physical);
  // Canonicalization must expose this overlap, never turn it into writable authority.
  expect(await admitPreparation(f.brief.declaration, configuration, { ...runtime,
    project: sourceAlias, protectedRoots: [f.source] })).toMatchObject({ ok: false, kind: 'conflict' });
});

it.each(['missing', 'kind', 'symlink', 'digest', 'valid'] as const)('input admission owns the %s observation without a full setup', async mode => {
  const path = join(f.source, 'operand');
  if (mode === 'kind') await mkdir(path);
  else if (mode === 'symlink') await symlink(join(f.source, 'ordinary'), path);
  else if (mode !== 'missing') await writeFile(path, 'copied bytes');
  const brief = { ...f.brief.declaration, inputs: [{ id: 'input', path: 'operand', kind: 'file' as const, frozen: false,
    sha256: hash(mode === 'digest' ? 'different bytes' : 'copied bytes') }] };
  const result = admitInputs(brief, f.source);
  if (mode === 'missing') await expect(result).rejects.toMatchObject({ code: 'ENOENT' });
  else if (mode === 'kind' || mode === 'symlink') await expect(result).rejects.toThrow('Declared path kind mismatch or symlink');
  else expect(await result).toMatchObject(mode === 'valid' ? { ok: true } : { ok: false, kind: 'invalid' });
});

it('copy preparation refuses an output beneath a non-directory parent', async () => {
  const brief = { ...f.brief.declaration, outputs: [{ path: 'ignored.txt/child', kind: 'file' as const, existing: 'replace' as const }] };
  expect(await admitPreparation(brief, f.configuration, { source: f.source, project: f.source,
    protectedRoots: [], workRoot: join(f.root, 'work'), backend: 'codex', environment: {} }))
    .toMatchObject({ ok: false, kind: 'invalid' });
});
