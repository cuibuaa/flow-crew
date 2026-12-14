import { expect, it } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { captureGeneration, captureProductBase, selectProducts } from '../../dist-rewrite/records/content.js';
import { git, publishedEvidence } from '../../dist-rewrite/records/evidence.js';
import { root, scope, known, manifest, declarations } from './fixtures/rewrite-content.js';

it.each(['ignored new', 'admitted new', 'tracked modified', 'tracked deleted', 'tracked deleted in ignored directory', 'declared deleted in ignored directory', 'nested negation', 'declared ignored', 'ignore removed',
  'self-ignored kept', 'self-ignored deleted', 'self-ignored unhidden', 'self-ignored new'])(
  'selects products: %s', async fact => {
    const project = scope.layout.project, source = join(root, 'source');
    await mkdir(source);
    const ignore = 'discard\ntracked\nignored/\nnested/*\n!nested/.gitignore\n';
    for (const directory of [source, project]) {
      await writeFile(join(directory, '.gitignore'), ignore);
      await writeFile(join(directory, 'tracked'), 'before\n');
      await mkdir(join(directory, 'nested'));
      await writeFile(join(directory, 'nested/.gitignore'), '!keep\n');
    }
    if (fact.endsWith('in ignored directory')) for (const directory of [source, project]) {
      await mkdir(join(directory, 'ignored'));
      await writeFile(join(directory, 'ignored/gone'), 'before\n'); await writeFile(join(directory, 'ignored/kept'), 'before\n');
    }
    if (fact.startsWith('tracked')) {
      execFileSync('git', ['init', '--template=', source]);
      execFileSync('git', ['-C', source, 'add', '--force', 'tracked', ...fact.endsWith('directory') ? ['ignored/gone'] : []]);
    }
    // pytest's cache directory: its own ignore file hides everything in it, that file included.
    if (fact.startsWith('self-ignored')) {
      await mkdir(join(project, 'cache'));
      if (fact !== 'self-ignored new') await writeFile(join(project, 'cache/.gitignore'), '*\n'); await writeFile(join(project, 'cache/state'), 'setup\n');
    }
    if (fact === 'ignore removed') await writeFile(join(project, 'tracked'), 'preexisting ignored bytes\n');
    const base = known(await captureProductBase(scope, source));
    // Every exact selection includes a negative control, so all-observed cannot pass a positive-only assertion.
    await writeFile(join(project, 'discard'), 'unselected\n');
    let expected: string[] = [], declared: string[] = [];
    if (fact === 'admitted new') {
      await writeFile(join(project, 'admitted'), 'new\n'); expected = ['admitted'];
    } else if (fact === 'tracked modified') {
      await writeFile(join(project, 'tracked'), 'after\n'); expected = ['tracked'];
    } else if (fact === 'tracked deleted') {
      await rm(join(project, 'tracked')); expected = ['tracked'];
    } else if (fact.endsWith('in ignored directory')) {
      await rm(join(project, 'ignored/gone')); expected = ['ignored/gone'];
      if (fact.startsWith('declared')) {
        declared = ['ignored/gone']; declarations([], [{ path: 'ignored/gone', kind: 'file', existing: 'replace' }]);
      }
    } else if (fact === 'nested negation') {
      await writeFile(join(project, 'nested/keep'), 'new\n'); expected = ['nested/keep'];
    } else if (fact === 'declared ignored') {
      await mkdir(join(project, 'ignored'));
      await writeFile(join(project, 'ignored/result'), 'product\n');
      declared = ['ignored/result']; expected = ['ignored/result'];
      declarations([], [{ path: 'ignored/result', kind: 'file', existing: 'replace' }]);
    } else if (fact === 'ignore removed') {
      await writeFile(join(project, '.gitignore'), ignore.replace('tracked\n', ''));
      expected = ['.gitignore'];
    } else if (fact === 'self-ignored deleted') {
      await rm(join(project, 'cache'), { recursive: true });
    } else if (fact === 'self-ignored unhidden') {
      await writeFile(join(project, 'cache/.gitignore'), ''); await writeFile(join(project, 'cache/new'), 'new\n');
      expected = ['cache/.gitignore', 'cache/new'];
    } else if (fact === 'self-ignored new') {
      await writeFile(join(project, 'cache/.gitignore'), '*\n');
    }
    const current = known(await captureGeneration(scope));
    const original = known(await publishedEvidence(scope.journal, base));
    const snapshots = await Promise.all([original, current].map(async ref => (await manifest(ref)).roots[0].snapshot));
    const selected = known(await selectProducts(scope.journal, base, snapshots, declared, '', undefined, project));
    const names = (await git(scope.journal, ['diff', '--name-only', selected[0].tree, selected[1].tree])).toString().trim();
    expect(names ? names.split('\n') : []).toEqual(expected);
  });
