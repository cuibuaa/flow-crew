import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { main, type MainContext } from '../../dist-rewrite/ops/main.js';

// Which runtime configuration `flowcrew setup` reads: --config, then the user default file, then the installed package's.
let root: string, source: string, environment: Record<string, string>;
const roles = (model: string) => ({ roles: ['plan', 'work', 'review'].map(id => ({ id, description: id, backend: 'claude', model, effort: 'low' })) });
const packageDefault = resolve(import.meta.dirname, '../../config/runtime.json');

async function setup(...extra: string[]) {
  let stdout = '', stderr = '';
  const context: MainContext = { cwd: source, storeRoot: join(root, 'store'), home: join(root, 'state'), runtimeRoot: resolve(import.meta.dirname, '../..'),
    environment, stdin: new Uint8Array(), abort: new AbortController().signal,
    stdout: async bytes => { stdout += Buffer.from(bytes).toString(); }, stderr: async bytes => { stderr += Buffer.from(bytes).toString(); } };
  const exit = await main(['setup', join(root, 'brief.md'), '--project', source, ...extra], context);
  return { exit, stderr, out: stdout ? JSON.parse(stdout) : undefined };
}
const userFile = (home: string) => join(home, 'flowcrew', 'runtime.json');
const write = async (path: string, text: string) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, text); };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fc-userconfig-'));
  source = join(root, 'project');
  await mkdir(source);
  await writeFile(join(source, 'a.txt'), 'original\n');
  await writeFile(join(root, 'brief.md'), '---\n' + JSON.stringify({ criteria: [{ id: 'done', text: 'Done.' }], inputs: [],
    outputs: [{ path: 'a.txt', kind: 'file', existing: 'update' }], commands: [], results: [], allowBlocked: false }) + '\n---\n# Edit\n');
  environment = { PATH: process.env.PATH!, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg'), NODE_NO_WARNINGS: '1' };
});
afterEach(() => rm(root, { recursive: true, force: true }));

it('uses the installed default when no user file exists', async () => {
  const result = await setup();
  expect(result.exit, result.stderr).toBe(0);
  expect(result.out.config).toBe(packageDefault);
  expect(result.out.template).toEqual({ name: 'engineering', source: 'built-in',
    path: resolve(import.meta.dirname, '../../config/templates/engineering'), digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
});

it('selects the built-in research template by name', async () => {
  const result = await setup('--template', 'research');
  expect(result.exit, result.stderr).toBe(0);
  expect(result.out.template).toMatchObject({ name: 'research', source: 'built-in' });
});

it('uses the user default file under XDG_CONFIG_HOME, and writes nothing there', async () => {
  await write(userFile(environment.XDG_CONFIG_HOME), JSON.stringify(roles('from-user-file')));
  const result = await setup();
  expect(result.exit, result.stderr).toBe(0);
  expect(result.out.config).toBe(userFile(environment.XDG_CONFIG_HOME));
});

it('falls back to ~/.config when XDG_CONFIG_HOME is empty', async () => {
  environment.XDG_CONFIG_HOME = '';
  await write(userFile(join(environment.HOME, '.config')), JSON.stringify(roles('from-home')));
  const result = await setup();
  expect(result.exit, result.stderr).toBe(0);
  expect(result.out.config).toBe(userFile(join(environment.HOME, '.config')));
});

it('creates no user file when none exists', async () => {
  await setup();
  await expect(import('node:fs').then(fs => fs.existsSync(join(root, 'xdg')))).resolves.toBe(false);
});

it('--config wins over the user default file', async () => {
  await write(userFile(environment.XDG_CONFIG_HOME), JSON.stringify(roles('from-user-file')));
  const explicit = join(root, 'explicit.json');
  await writeFile(explicit, JSON.stringify(roles('explicit')));
  const result = await setup('--config', explicit);
  expect(result.exit, result.stderr).toBe(0);
  expect(result.out.config).toBe(explicit);
});

it('refuses an invalid user default file by name and does not fall back', async () => {
  const file = userFile(environment.XDG_CONFIG_HOME);
  await write(file, '{ not json');
  const result = await setup();
  expect(result.exit).not.toBe(0);
  expect(result.stderr).toContain(file);
  expect(result.out).toBeUndefined();
  await write(file, JSON.stringify({ roles: 'wrong' }));
  const second = await setup();
  expect(second.exit).not.toBe(0);
  expect(second.stderr).toContain(file);
});

it.each(['user file', '--config'] as const)('refuses a %s that still names the reviewer role gate, with the file and what to rename, also when a backend is given', async kind => {
  const file = kind === '--config' ? join(root, 'explicit.json') : userFile(environment.XDG_CONFIG_HOME), old = roles('m');
  await write(file, JSON.stringify({ roles: old.roles.map(role => role.id === 'review' ? { ...role, id: 'gate' } : role) }));
  const result = await setup('--backend', 'codex', ...(kind === '--config' ? ['--config', file] : []));
  expect(result.exit).toBe(2);
  expect(result.stderr).toContain(file);
  expect(result.stderr).toContain('rename the role id gate to review');
});
