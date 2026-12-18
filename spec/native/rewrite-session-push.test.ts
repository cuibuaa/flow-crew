import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { message, notify, recordChannel, recordDelivery, withDelivery } from '../../rewrite-src/host/session-push.mjs';
import { asked, consumerDisposition, reportable } from '../../rewrite-src/contract/status.mjs';
import { identity } from '../../rewrite-src/host/identity.mjs';
import type { RunStatus, RunStatusFile } from '../../rewrite-src/contract/runtime.js';
import { status } from '../fixtures/rewrite-hooks.js';

// The sender with a fake `codex`: no real Codex, no model. The sender answers to the environment it is given.
let root: string, bin: string, run: string, log: string;
const environment = (extra: Record<string, string> = {}) => ({ PATH: `${bin}:${process.env.PATH}`, CODEX_SESSION_ID: 'thread-1', CODEX_HOME: join(root, 'codex-home'),
  FAKE_CODEX_LOG: log, ...extra });
const publish = (value: RunStatusFile) => writeFileSync(join(run, 'status.json'), JSON.stringify(value));
const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const delivery = (value: RunStatusFile) => withDelivery(value, run).notification.delivery;
const bound = (state: RunStatus) => status('R', state, 'codex:thread-1');
// A prepared run discarded before `start` has no stage that began; one that worked has.
const stage = (startedAt: string | null) => ({ id: 'work', purpose: 'work', role: 'work', after: [], goal: 'Deliver.', instruction: 'Deliver.', commands: [], revision: 'r_1', state: 'pending', attempts: 0, lastEnding: null, verdict: null, startedAt, settledAt: null, segments: [] });
const quick = { pause: async () => undefined, timeoutMs: 5000 };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-push-')); bin = join(root, 'bin'); run = join(root, 'runs', 'R'); log = join(root, 'calls.log');
  mkdirSync(bin); mkdirSync(run, { recursive: true });
  copyFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), join(bin, 'codex'));
  writeFileSync(join(bin, 'codex'), readFileSync(join(bin, 'codex'), 'utf8').replace('#!/usr/bin/env node', `#!${process.execPath}`));
  chmodSync(join(bin, 'codex'), 0o755); // The checkout's file mode is not part of the fixture.
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each([
  ['a passing run', { ...status('R', 'complete'), title: 'Fix it', delivery: { check: 'passed', review: 'none' }, checks: [{ id: 'unit', exit: 0 }] }, 'complete, check: passed', []],
  ['a parked run', { ...status('R', 'parked'), title: 'Fix it', checks: [{ id: 'unit', exit: 1 }, { id: 'lint', exit: 0 }] }, 'parked, check: failed: unit', []],
  ['a reviewed run', { ...status('R', 'complete'), title: 'Fix it', delivery: { check: 'passed', review: 'failures' }, checks: [{ id: 'unit', exit: 0 }],
    lastReview: { round: 2, failures: 1, notes: 1 } }, 'complete, check: passed', ['review: 1 failure, 1 note (round 2)']],
] as [string, RunStatusFile, string, string[]][])('the sample notification script in the guide shows title, state, check and review results for %s', async (_name, value, line, review) => {
  const guide = readFileSync(new URL('../../guide/session-push.md', import.meta.url), 'utf8'), home = join(root, '.config', 'flowcrew');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'notify.sh'), /```bash\n(#!\/bin\/sh\n.*?)```/s.exec(guide)![1]);
  writeFileSync(join(home, 'ntfy-topic'), 'topic');
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$HOME/sent"\n', { mode: 0o755 });
  recordChannel(run, ['sh', join(home, 'notify.sh')]);
  publish(value);
  await notify(run, environment({ HOME: root }), quick);
  expect(readFileSync(join(root, 'sent'), 'utf8')).toContain(`--data-raw\nFix it\n${line}\n${review.map(text => text + '\n').join('')}${asked(value)}\nhttps://ntfy.sh/topic\n`);
});

describe('Codex transport', () => {
  it('queues the one message from the given environment and records acceptance', async () => {
    publish(bound('complete'));
    expect(await notify(run, environment(), quick)).toBe('done');
    expect(calls()).toHaveLength(1);
    const [call] = calls();
    expect(call.argv.slice(0, 3)).toEqual(['queue', '--thread', 'thread-1']);
    expect(call.argv[3]).toBe('--message');
    expect(call.argv[4]).toBe(message(bound('complete')));
    expect(call.home).toBe(join(root, 'codex-home'));
    expect(delivery(bound('complete'))).toMatchObject({ result: 'accepted', exit: 0, state: 'complete' });
  });

  it('sends each transition once, however many senders look at it', async () => {
    publish(bound('parked'));
    await notify(run, environment(), quick); await notify(run, environment(), quick);
    expect(calls()).toHaveLength(1);
  });

  it.each([
    ['an unknown thread', { FAKE_CODEX: 'unknown' }, 'failed', /does not hold the bound session/],
    ['a Codex home that does not hold the session', { FAKE_CODEX_HOME: '/elsewhere' }, 'failed', /does not hold the bound session/],
    ['node missing', { FAKE_CODEX: 'no-node' }, 'failed', /node was not found/],
    ['codex missing', { PATH: '/nonexistent' }, 'failed', /codex was not found/],
  ])('records a plain-words failure for %s', async (_name, extra, result, detail) => {
    publish(bound('failed'));
    await notify(run, environment(extra), quick);
    expect(delivery(bound('failed'))).toMatchObject({ result });
    expect(delivery(bound('failed'))?.detail).toMatch(detail);
  });

  it('times out a codex that never exits and stops its process group', async () => {
    publish(bound('complete'));
    const started = Date.now();
    await notify(run, environment({ FAKE_CODEX: 'hang' }), { pause: async () => undefined, timeoutMs: 150 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(delivery(bound('complete'))).toMatchObject({ result: 'timeout' });
  });

  it('holds the time limit when a descendant keeps the output pipe open after the leader exits', async () => {
    publish(bound('complete'));
    const started = Date.now();
    await notify(run, environment({ FAKE_CODEX: 'pipe-held' }), { pause: async () => undefined, timeoutMs: 1500 });
    expect(Date.now() - started).toBeLessThan(2500); // the descendant holds the pipe for 5 s
    expect(delivery(bound('complete'))).toMatchObject({ result: 'accepted' });
  });

  it('leaves a transition with a started send and no outcome unconfirmed, and does not send it again', async () => {
    const value = bound('complete');
    publish(value);
    recordDelivery(run, value, { result: 'unconfirmed', detail: 'send started; no outcome recorded' });
    await notify(run, environment(), quick);
    expect(calls()).toHaveLength(0);
    expect(delivery(value)).toMatchObject({ result: 'unconfirmed' });
  });

  it.each([
    ['a restart interruption', { ...bound('running'), host: { interpretation: [], boot: 'a-previous-boot' } } as RunStatusFile],
    ['a cancel', bound('cancelled')],
    ['a setup refusal', bound('refused')],
  ])('pushes %s once, like any other transition', async (_name, value) => {
    publish(value);
    await notify(run, environment(), quick); await notify(run, environment(), quick);
    expect(calls()).toHaveLength(1);
    expect(delivery(value)).toMatchObject({ result: 'accepted' });
  });

  // A prepared run the operator or assistant discards before `start` has no stage that began: nothing is owed to anyone.
  const cancelled = (startedAt: string | null) => ({ ...bound('cancelled'), stages: [stage(startedAt)] }) as unknown as RunStatusFile;

  it('owes no message for a run cancelled before it started, and still one for a cancelled run that had begun', async () => {
    expect(reportable(cancelled(null))).toBe(false);
    expect(consumerDisposition(cancelled(null))).toEqual({ task: 'completed', report: false });
    expect(reportable(cancelled('2020-01-01T00:00:01.000Z'))).toBe(true);
    for (const state of ['refused', 'failed', 'parked'] as const) expect(reportable({ ...bound(state), stages: [stage(null)] } as unknown as RunStatusFile)).toBe(true);
    publish(cancelled(null));
    await notify(run, environment(), quick);
    expect(calls()).toHaveLength(0);
    publish(cancelled('2020-01-01T00:00:01.000Z'));
    await notify(run, environment(), quick);
    expect(calls()).toHaveLength(1);
  });

  it('holds the report of an ended run until its delivery is written', async () => {
    const ended = bound('complete'), paths = { directory: '/d', patch: '/d/changes.patch' };
    publish({ ...ended, deliveryPending: [await identity()].map(owner => ({ ...owner, authority: 'synthetic' })) });
    let pauses = 0;
    await notify(run, environment(), { timeoutMs: 5000, pause: async () => { expect(calls()).toHaveLength(0); if (++pauses === 2) publish({ ...ended, deliveryPaths: paths }); } });
    expect(calls()).toHaveLength(1); expect(calls()[0].argv[4]).toContain('patch: /d/changes.patch');
  });

  it('reports an ended run whose writer died without its patch', async () => {
    publish({ ...bound('complete'), deliveryPending: [{ ...await identity(), start: 'another-start', authority: 'synthetic' }] });
    await notify(run, environment(), quick);
    expect(calls()).toHaveLength(1); expect(calls()[0].argv[4]).not.toContain('patch:');
  });

  it('sends nothing for a run landed before its end was reported', async () => {
    const landed = { ...bound('complete'), reclaimed: { at: '2026-01-01T00:00:00.000Z', delivery: '/d' } };
    recordChannel(run, ['codex', 'channel']);
    publish(landed);
    expect(await notify(run, environment(), quick)).toBe('done');
    expect(calls()).toHaveLength(0);
    expect(withDelivery(landed, run).notification).not.toHaveProperty('delivery');
  });

  it('writes nothing when nothing is owed', async () => {
    publish(bound('complete')); await notify(run, environment(), quick);
    const lock = join(run, 'session-push', '.sender'); rmSync(lock);
    await notify(run, environment(), quick);
    expect(existsSync(lock)).toBe(false);
  });

  it('turns away a caller that is not the bound session', async () => {
    publish(bound('complete'));
    expect(await notify(run, environment({ CODEX_SESSION_ID: 'thread-2' }), quick)).toBe('not-bound');
    expect(await notify(run, { PATH: bin }, quick)).toBe('not-bound');
    expect(calls()).toHaveLength(0);
  });

  it('allows one sender per run and follows the run to its next transition', async () => {
    publish(bound('running'));
    let release!: () => void;
    const first = notify(run, environment(), { timeoutMs: 5000, pause: () => new Promise<void>(done => { release = done; }) });
    // The first sender holds the lock once it pauses; wait for that instead of a fixed delay.
    for (let waited = 0; !release; waited += 20) { if (waited > 5000) throw new Error('first sender never paused'); await new Promise(done => setTimeout(done, 20)); }
    expect(await notify(run, environment(), quick)).toBe('busy');
    publish(bound('parked')); release();
    expect(await first).toBe('done');
    expect(calls()).toHaveLength(1);
    expect(delivery(bound('parked'))).toMatchObject({ result: 'accepted', state: 'parked' });
    expect(readdirSync(join(run, 'session-push')).filter(name => /^[0-9a-f]{64}$/.test(name))).toHaveLength(1);
  });
});

describe('notification command', () => {
  const events = () => existsSync(join(root, 'events')) ? readFileSync(join(root, 'events'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const collect = () => ['sh', '-c', `cat >> ${join(root, 'events')}`];
  const channel = (value: RunStatusFile, directory = run) => withDelivery(value, directory).notification.channel;

  it('runs once per transition with one JSON event, whoever the run is bound to', async () => {
    recordChannel(run, collect());
    const { requester: _requester, ...value } = status('R', 'parked');
    const parked = { ...value, notification: { ...value.notification, session: 'unbound' }, title: 'Title', sourceProject: '/p', deliveryPaths: { directory: '/d', patch: '/d/changes.patch' }, delivery: { check: 'not_passed', review: 'none' }, checks: [{ id: 'unit', exit: 1 }] } as RunStatusFile;
    publish(parked);
    await notify(run, environment(), quick); await notify(run, environment(), quick);
    expect(events()).toEqual([{ run: 'R', title: 'Title', project: '/p', state: 'parked', asked: asked(parked), patch: '/d/changes.patch', check: 'not_passed', checks: [{ id: 'unit', exit: 1 }] }]);
    publish(bound('cancelled'));
    await notify(run, environment(), quick);
    expect(events()).toHaveLength(2); expect(events()[1]).toMatchObject({ state: 'cancelled', reopen: { command: 'codex resume thread-1' } });
    expect(calls()).toHaveLength(1); // the session is told as well, by its own record
  });

  it('is not run for a run cancelled before it started, and is for one cancelled after work began', async () => {
    recordChannel(run, collect());
    const unstarted = { ...status('R', 'cancelled'), stages: [stage(null)] } as unknown as RunStatusFile;
    publish(unstarted);
    await notify(run, environment(), quick);
    expect(events()).toHaveLength(0);
    publish({ ...unstarted, stages: [{ ...unstarted.stages![0], startedAt: '2020-01-01T00:00:01.000Z' }] } as unknown as RunStatusFile);
    await notify(run, environment(), quick);
    expect(events()).toHaveLength(1); expect(events()[0]).toMatchObject({ state: 'cancelled' });
  });

  it.each([
    ['exits non-zero', ['sh', '-c', 'echo no topic >&2; exit 3'], { result: 'failed', exit: 3, detail: 'no topic' }],
    ['does not exist', ['absent-notifier'], { result: 'failed' }],
    ['never exits', ['sh', '-c', 'sleep 30'], { result: 'timeout' }],
  ])('a command that %s is recorded, is not repeated, and leaves the run and the session message alone', async (_name, argv, outcome) => {
    recordChannel(run, argv); publish(bound('complete'));
    const before = readFileSync(join(run, 'status.json'), 'utf8');
    await notify(run, environment(), { pause: async () => undefined, timeoutMs: 400 });
    expect(channel(bound('complete'))).toMatchObject(outcome);
    expect(delivery(bound('complete'))).toBeDefined();
    const recorded = channel(bound('complete')); await notify(run, environment(), quick);
    expect(channel(bound('complete'))).toEqual(recorded);
    expect(readFileSync(join(run, 'status.json'), 'utf8')).toBe(before);
  });

  it('two runs of one project bound to one session: two messages, two events, and the second patch applies after the first', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
    const project = join(root, 'project'); mkdirSync(project); git(project, 'init', '-q');
    writeFileSync(join(project, 'file'), Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join('')); git(project, 'add', '.'); git(project, 'commit', '-qm', 'base');
    for (const [index, name] of ['First', 'Second'].entries()) {
      // Each run starts from the same base, as two runs launched together do.
      const copy = join(root, `copy-${name}`), directory = join(root, 'runs', name); git(root, 'clone', '-q', project, copy); mkdirSync(directory, { recursive: true });
      writeFileSync(join(copy, 'file'), readFileSync(join(copy, 'file'), 'utf8').replace(`line ${index * 15}\n`, `line ${index * 15} by ${name}\n`));
      writeFileSync(join(directory, 'changes.patch'), git(copy, 'diff', '--binary', '--full-index'));
      recordChannel(directory, collect());
      writeFileSync(join(directory, 'status.json'), JSON.stringify({ ...status(name, 'complete', 'codex:thread-1'), sourceProject: project, deliveryPaths: { directory, patch: join(directory, 'changes.patch') } }));
      await notify(directory, environment(), quick);
    }
    expect(calls().map(call => /^FlowCrew (\w+): complete/.exec(call.argv[4])?.[1])).toEqual(['First', 'Second']);
    expect(events().map(event => event.run)).toEqual(['First', 'Second']);
    for (const call of calls()) git(project, 'apply', '--3way', /^patch: (.*)$/m.exec(call.argv[4])![1]!);
    expect(readFileSync(join(project, 'file'), 'utf8')).toMatch(/line 0 by First\n[^]*line 15 by Second\n/);
    expect(git(project, 'log', '--oneline').trim().split('\n')).toHaveLength(1);
  });
});
