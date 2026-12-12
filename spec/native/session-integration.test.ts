import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fixture as hookFixture, status } from '../fixtures/rewrite-hooks.js';

const packageRoot = join(import.meta.dirname, '../..');
const installer = join(packageRoot, 'skills', 'install.sh');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'fc-hooks-'));
  roots.push(root);
  const home = join(root, 'home');
  const codexHome = join(root, 'codex');
  const project = join(root, 'project');
  const bin = join(root, 'bin');
  for (const p of [home, codexHome, project, bin]) mkdirSync(p, { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, FC_HOME: join(root, 'fc'), CLAUDE_CONFIG_DIR: undefined, PATH: `${bin}${delimiter}${dirname(process.execPath)}` };
  writeFileSync(join(bin, 'codex'), [
    `#!${process.execPath}`,
    "import { createInterface } from 'node:readline';",
    'for await (const line of createInterface({ input: process.stdin })) {',
    ' const request = JSON.parse(line); if (!request.id) continue;',
    ' console.log(JSON.stringify({ id: request.id, result: {} }));',
    '}',
  ].join('\n'));
  chmodSync(join(bin, 'codex'), 0o755);
  // Records each call; ANSWERS gives a subcommand's exit code and output.
  writeFileSync(join(bin, 'claude'), [
    `#!${process.execPath}`,
    "const args = process.argv.slice(2);",
    "require('node:fs').appendFileSync(process.env.CLAUDE_LOG, JSON.stringify(args) + '\\n');",
    "const answer = JSON.parse(process.env.CLAUDE_ANSWERS || '{}')[args[1] === 'marketplace' ? args[1] + ' ' + args[2] : args[1]] || {};",
    "process.stdout.write(answer.out || ''); process.exit(answer.code || 0);",
  ].join('\n'));
  chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(join(home, 'runner.mjs'), [
    "import { spawnSync } from 'node:child_process';",
    "import { readFileSync } from 'node:fs';",
    'const [file, ...args] = process.argv.slice(2);',
    "const result = spawnSync(file, args, { env: process.env, input: readFileSync(0), encoding: 'utf8', timeout: 26 * 60_000, killSignal: 'SIGKILL' });",
    "process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || result.error?.message || '');",
    'process.exit(result.status ?? 1);',
  ].join('\n'));
  return { root, home, codexHome, project, bin, env };
}
function command(file: string, args: string[], env: NodeJS.ProcessEnv, input?: string) {
  return spawnSync(process.execPath, [join(env.HOME!, 'runner.mjs'), file, ...args], {
    cwd: packageRoot, env: { ...env, HOME: env.HOME, FC_HOME: env.FC_HOME }, input, encoding: 'utf8', timeout: 26 * 60_000, killSignal: 'SIGKILL',
  });
}
describe('installer configuration ownership', () => {
  it('installs Codex skills without creating a second session integration or editing hook trust', () => {
    const f = fixture();
    const executable = join(f.bin, 'codex');
    writeFileSync(executable, [
      `#!${process.execPath}`,
      "import { createInterface } from 'node:readline';",
      "import { join } from 'node:path';",
      'for await (const line of createInterface({ input: process.stdin })) {',
      ' const request = JSON.parse(line);',
      ' if (!request.id) continue;',
      " const result = request.method === 'skills/list' ? { data: [{ skills: ['fc-ship', 'fc-status'].map(name => ({ name, path: join(process.env.HOME, '.agents', 'skills', name, 'SKILL.md'), enabled: true })) }] } : {};",
      " console.log(JSON.stringify({ id: request.id, result }));",
      '}',
    ].join('\n'));
    chmodSync(executable, 0o755);
    const other = '[hooks.state."other-hook"]\ntrusted_hash = "other-trusted-hash"\n';
    writeFileSync(join(f.codexHome, 'config.toml'), other);
    const result = command('/bin/bash', [installer, '--codex', '--global'], f.env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('skills/list enumerated');
    expect(existsSync(join(f.codexHome, 'hooks.json'))).toBe(false);
    expect(existsSync(join(f.codexHome, 'hooks'))).toBe(false);
    expect(readFileSync(join(f.codexHome, 'config.toml'), 'utf8')).toContain(other);
    const removed = command('/bin/bash', [installer, '--codex', '--global', '--uninstall'], f.env);
    expect(removed.status, removed.stderr).toBe(0);
    expect(readFileSync(join(f.codexHome, 'config.toml'), 'utf8').trim()).toBe(other.trim());
  });
});

function claude(f: ReturnType<typeof fixture>, args: string[], answers: object = {}, root = packageRoot) {
  const log = join(f.root, 'claude.log');
  rmSync(log, { force: true });
  const result = spawnSync('/bin/bash', [join(root, 'skills/install.sh'), '--claude', ...args], { cwd: f.project, encoding: 'utf8',
    env: { ...f.env, CLAUDE_LOG: log, CLAUDE_ANSWERS: JSON.stringify(answers) } });
  const calls: string[] = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).join(' ')) : [];
  return { ...result, calls };
}

it.each([['--global', 'user'], ['--project', 'project']])('installs the %s Claude plugin through the CLI and never touches settings', (flag, scope) => {
  const f = fixture(), config = join(f.home, '.claude'), sessionConfig = join(config, 'flowcrew-session.json');
  // Bytes no JSON reader would accept: any read-modify-write of either file would fail or change them.
  const settings = [config, join(f.project, '.claude')].map(directory => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'settings.json'), '{not json');
    return join(directory, 'settings.json');
  });
  const expected = [
    `plugin marketplace add ${packageRoot} --scope user`,
    `plugin install flowcrew@flowcrew --scope ${scope}`,
    'plugin marketplace update flowcrew',
    `plugin update flowcrew@flowcrew --scope ${scope}`,
  ];
  const first = claude(f, [flag]);
  expect(first.status, first.stderr).toBe(0);
  expect(first.calls).toEqual(expected);
  expect(first.stdout).toContain('Next step: start a new session or run /reload-plugins to load the Stop wake hook');
  expect(json(sessionConfig)).toEqual({ storeRoots: [join(f.env.FC_HOME!, 'store')], tasksRoot: join(config, 'tasks') });
  const edited = { storeRoots: [join(f.root, 'custom-store')], tasksRoot: join(f.root, 'custom-tasks') };
  writeFileSync(sessionConfig, JSON.stringify(edited));
  const again = claude(f, [flag]);
  expect(again.status, again.stderr).toBe(0);
  expect(again.calls).toEqual(expected);
  const removed = claude(f, [flag, '--uninstall']);
  expect(removed.status, removed.stderr).toBe(0);
  expect(removed.calls).toEqual([`plugin uninstall flowcrew@flowcrew --scope ${scope} --json`]);
  expect(json(sessionConfig)).toEqual(edited);
  for (const path of settings) expect(readFileSync(path, 'utf8')).toBe('{not json');
});

it('uninstalls only the plugin, tolerates only an absent installation, and stops on any other failure', () => {
  const f = fixture();
  const absent = (code: string) => ({ code: 1, out: JSON.stringify({ outcome: 'failed', failureCode: code }) });
  for (const code of ['not_installed', 'not_installed_at_scope']) {
    const repeated = claude(f, ['--uninstall'], { uninstall: absent(code) });
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(repeated.calls.some(call => call.startsWith('plugin marketplace'))).toBe(false);
  }
  const refused = claude(f, ['--uninstall'], { uninstall: absent('something_else') });
  expect(refused.status).not.toBe(0);
  expect(refused.stdout).not.toContain('integration removed');
  for (const [index, failing] of ['marketplace add', 'install', 'marketplace update', 'update'].entries()) {
    const message = `Claude Code failed during ${failing}`;
    const failed = claude(f, [], { [failing]: { code: 7, out: `${message}\n` } });
    expect(failed.status, failing).toBe(7);
    expect(failed.calls).toHaveLength(index + 1);
    expect(failed.stdout).toContain(message);
    expect(failed.stdout).not.toContain('plugin installed');
  }
});

it('says the plugin remains when uninstalling without a Claude CLI', () => {
  const f = fixture();
  rmSync(join(f.bin, 'claude'));
  const result = spawnSync('/bin/bash', [installer, '--claude', '--uninstall'], { cwd: f.project, encoding: 'utf8',
    env: { ...f.env, PATH: f.bin, FLOWCREW_NODE: process.execPath } });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('claude plugin uninstall flowcrew@flowcrew --scope user');
  expect(result.stdout).not.toContain('integration removed');
});

// A second package folder, holding only what the plugin needs, in a path that needs quoting.
function packagedCopy(f: ReturnType<typeof fixture>) {
  const copy = join(f.root, "package with ' quote");
  for (const path of ['.claude-plugin', 'hooks', 'skills', 'guide', 'dist-rewrite/flowcrew-session.mjs'])
    cpSync(join(packageRoot, path), join(copy, path), { recursive: true });
  writeFileSync(join(copy, 'dist-rewrite/cli.js'), 'throw Error("must not run the CLI")');
  return copy;
}

it('refreshes the Claude plugin when reinstalling a changed package in the same folder', () => {
  const f = fixture(), copy = packagedCopy(f);
  const first = claude(f, ['--global'], {}, copy);
  expect(first.status, first.stderr).toBe(0);
  appendFileSync(join(copy, 'dist-rewrite/flowcrew-session.mjs'), '\n// Updated package build\n');

  const reinstalled = claude(f, ['--global'], {}, copy);
  expect(reinstalled.status, reinstalled.stderr).toBe(0);
  expect(reinstalled.calls.slice(2)).toEqual([
    'plugin marketplace update flowcrew',
    'plugin update flowcrew@flowcrew --scope user',
  ]);
});

const shell = (command: string, env: NodeJS.ProcessEnv, session: string) => spawnSync('/bin/sh', ['-c', command],
  { encoding: 'utf8', env: { ...env, PATH: `${env.PATH}${delimiter}/usr/bin${delimiter}/bin` }, input: JSON.stringify({ session_id: session }) });

it('declares one plugin at the package root whose hooks hold no machine path', () => {
  const marketplace = json(join(packageRoot, '.claude-plugin/marketplace.json'));
  expect(marketplace.name).toBe('flowcrew');
  expect(marketplace.plugins.map((plugin: { name: string; source: string }) => [plugin.name, plugin.source])).toEqual([['flowcrew', './']]);
  expect(json(join(packageRoot, '.claude-plugin/plugin.json')).name).toBe('flowcrew');
  const { hooks } = json(join(packageRoot, 'hooks/hooks.json'));
  const run = (event: string) => `nice -n 19 node "\${CLAUDE_PLUGIN_ROOT}/dist-rewrite/flowcrew-session.mjs" ${event}`;
  expect(Object.keys(hooks)).toEqual(['Stop', 'SessionStart']);
  for (const event of Object.keys(hooks)) expect(hooks[event].flatMap((group: { hooks: object[] }) => group.hooks)).toEqual([
    { type: 'command', command: run(event) },
    { type: 'command', command: run('Wake'), asyncRewake: true, timeout: 86400 },
  ]);
});

it.each(['CLAUDE_CONFIG_DIR', 'HOME'])('runs the plugin hooks from a second package folder with the configuration found through %s', source => {
  const f = fixture(), copy = packagedCopy(f), runs = hookFixture();
  const config = source === 'HOME' ? join(f.home, '.claude') : join(f.root, 'claude-config');
  const env = { ...f.env, CLAUDE_CONFIG_DIR: source === 'HOME' ? undefined : config, FC_HOME: runs.root };
  const installed = claude({ ...f, env }, [], {}, copy);
  expect(installed.status, installed.stderr).toBe(0);
  expect(installed.calls[0]).toBe(`plugin marketplace add ${copy} --scope user`);
  expect(json(join(config, 'flowcrew-session.json'))).toEqual({ storeRoots: [runs.store], tasksRoot: join(config, 'tasks') });
  runs.publish(status('RunOne', 'complete', 'claude:PluginSession'));
  const { hooks } = json(join(copy, 'hooks/hooks.json'));
  for (const event of ['SessionStart', 'Stop']) {
    const [report, wake] = hooks[event].flatMap((group: { hooks: { command: string }[] }) => group.hooks);
    const reported = shell(report.command, { ...env, CLAUDE_PLUGIN_ROOT: copy }, 'PluginSession');
    expect([reported.status, reported.stderr]).toEqual([0, '']);
    // The first wake claims the finished run and exits 2; the same transition never wakes twice.
    const woken = shell(wake.command, { ...env, CLAUDE_PLUGIN_ROOT: copy }, 'PluginSession');
    expect(woken.status, woken.stderr).toBe(event === 'SessionStart' ? 2 : 0);
  }
  expect(existsSync(join(config, 'tasks/PluginSession/.flowcrew-state'))).toBe(true);
});

it('runs the documented status line command', () => {
  const f = fixture(), copy = packagedCopy(f), runs = hookFixture();
  const env = { ...f.env, FC_HOME: runs.root };
  expect(claude({ ...f, env }, [], {}, copy).status).toBe(0);
  runs.publish(status('RunOne', 'running', 'claude:StatusSession'));
  const guide = readFileSync(join(packageRoot, 'guide/session-push.md'), 'utf8');
  const documented = JSON.parse(guide.split('### Status line')[1].split('```json')[1].split('```')[0]).statusLine;
  // Inside the documented double quotes the apostrophe in this folder name is literal.
  const result = shell(documented.command.replace('<package-root>', copy), env, 'StatusSession');
  expect([result.status, result.stderr]).toEqual([0, '']);
  expect(result.stdout).toContain('FlowCrew: RunOne');
});
