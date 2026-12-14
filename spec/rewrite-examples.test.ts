import { expect, it } from 'vitest';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseBrief } from '../dist-rewrite/contract/brief.js';
import { parseRuntime } from '../dist-rewrite/contract/runtime.js';
import { admitPreparation } from '../dist-rewrite/ops/setup.js';

const examples = new URL('../examples/', import.meta.url).pathname;
const names = (await readdir(examples)).filter(name => name.endsWith('.brief.md')).map(name => name.slice(0, -'.brief.md'.length)).sort();

it('ships at least one example brief', () => { expect(names.length).toBeGreaterThan(0); });

// Each examples/<name>.brief.md is set up against the project directory examples/<name>/.
// This runs the same decode and preparation admission as `flowcrew setup`, without a model,
// a provider or any declared command.
it.each(names)('example %s decodes and passes setup admission', async name => {
  const advisories: string[] = [];
  const parsed = parseBrief(await readFile(join(examples, name + '.brief.md')), line => advisories.push(line));
  expect(parsed).toMatchObject({ ok: true });
  expect(advisories).toEqual([]);
  if (!parsed.ok) return;
  const config = parseRuntime(JSON.parse(await readFile(new URL('../config/runtime.json', import.meta.url), 'utf8')));
  expect(config).toMatchObject({ ok: true });
  if (!config.ok) return;
  const scratch = await mkdtemp(join(tmpdir(), 'examples-spec-'));
  try {
    const project = join(scratch, 'work', 'project');
    await cp(join(examples, name), project, { recursive: true });
    const admitted = await admitPreparation(parsed.value, config.value, {
      source: project, project, workRoot: join(scratch, 'work'),
      protectedRoots: [join(scratch, 'records')], backend: 'claude', environment: { HOME: join(scratch, 'home') },
    });
    expect(admitted).toMatchObject({ ok: true });
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

// A check that already passes before the work lets the loop deliver after one round, whatever it did.
it.each(names)('example %s has a required command that fails on the starting tree', async name => {
  const parsed = parseBrief(await readFile(join(examples, name + '.brief.md')));
  if (!parsed.ok) throw new Error(parsed.detail);
  const exits = parsed.value.commands.filter(command => command.required)
    .map(command => spawnSync(command.argv[0], command.argv.slice(1), { cwd: join(examples, name), env: { PATH: '/usr/bin:/bin' } }).status);
  expect(exits.every(status => status !== null)).toBe(true);
  expect(exits.some(status => status !== 0)).toBe(true);
});
