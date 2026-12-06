import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { notify, recordDelivery, withDelivery } from '../../rewrite-src/host/session-push.mjs';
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
const quick = { pause: async () => undefined, timeoutMs: 5000 };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-push-')); bin = join(root, 'bin'); run = join(root, 'runs', 'R'); log = join(root, 'calls.log');
  mkdirSync(bin); mkdirSync(run, { recursive: true });
  copyFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), join(bin, 'codex'));
  writeFileSync(join(bin, 'codex'), readFileSync(join(bin, 'codex'), 'utf8').replace('#!/usr/bin/env node', `#!${process.execPath}`));
  chmodSync(join(bin, 'codex'), 0o755); // The checkout's file mode is not part of the fixture.
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('Codex transport', () => {
  it('queues an information-only message from the given environment and records acceptance', async () => {
    publish(bound('complete'));
    expect(await notify(run, environment(), quick)).toBe('done');
    expect(calls()).toHaveLength(1);
    const [call] = calls();
    expect(call.argv.slice(0, 3)).toEqual(['queue', '--thread', 'thread-1']);
    expect(call.argv[3]).toBe('--message');
    expect(call.argv[4]).toContain('Run R: complete');
    expect(call.argv[4]).toContain('Information only: no action is requested');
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
  ])('pushes nothing for %s', async (_name, value) => {
    publish(value);
    await notify(run, environment(), quick);
    expect(calls()).toHaveLength(0);
    expect(delivery(value)).toBeUndefined();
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
