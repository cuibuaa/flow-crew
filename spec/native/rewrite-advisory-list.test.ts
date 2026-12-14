import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { main } from '../../dist-rewrite/ops/main.js';
import { publishRunStatus } from '../../dist-rewrite/ops/status.js';
import { captureCheckpoint, settleFrozenInputs } from '../../dist-rewrite/records/content.js';
import { consumerDisposition } from '../../rewrite-src/contract/status.mjs';
import { observeStatus } from '../../rewrite-src/host/identity.mjs';
import { notify } from '../../rewrite-src/host/session-push.mjs';
import { runCard } from '../../rewrite-monitor/view.js';
import { runHook } from '../../integrations/claude/flowcrew-session.mjs';
import { stateFixture, get, type StateFixture } from '../fixtures/rewrite-state.js';

// The advisory findings of the review that decided the run, in the three places the person accepting the run reads:
// `flowcrew status`, the monitor, and the end-of-run message to the session that launched it. Real journal, real published file.
let f: StateFixture, bin: string, calls: string;
async function start(commands: Parameters<typeof stateFixture>[0]['commands'] = []) {
  f = await stateFixture({ review: true, commands, outputs: [{ path: 'delivery', kind: 'file', existing: 'replace' }] });
  await f.admit();
  bin = join(f.root, 'bin'); calls = join(f.root, 'calls.log'); mkdirSync(bin);
  copyFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), join(bin, 'codex'));
  writeFileSync(join(bin, 'codex'), readFileSync(join(bin, 'codex'), 'utf8').replace('#!/usr/bin/env node', `#!${process.execPath}`));
  chmodSync(join(bin, 'codex'), 0o755);
}
beforeEach(() => start());
afterEach(async () => { await f.close(); });

type Finding = { id: string; reason: string; criterionIds: string[]; class: 'advisory' | 'criterion_unmet' };
async function review(attempt: string, invocation: number, outcome: string, findings: Finding[]) {
  const address = { run: 'Run', stage: 'review', attempt, invocation };
  const answer = { kind: 'gate' as const, answer: { outcome, reason: 'Independent review.', criteria: {}, findings: findings.map(item => ({ ...item, paths: [] })), remainingWork: [] } };
  await f.append(f.execution, [{ type: 'invocation_reserved', invocation: { charge: 'work', address: { kind: 'stage', ...address } } },
    { type: 'attempt_settled', receipt: { address, ending: 'delivered', before: 'a'.repeat(64), after: 'a'.repeat(64), audit: f.ref, closure: 'dead',
      usage: { state: 'unknown', raw: [] }, evidence: [], inputChars: 0, answer, answerRef: f.ref } as never }]);
}
const advisory = (id: string, reason: string, ...criterionIds: string[]): Finding => ({ id, reason, criterionIds, class: 'advisory' });
const conclude = (status: 'complete') => f.append(f.execution, [{ type: 'lifecycle', conclusion: { status, reason: 'completed', detail: 'done' } } as never]);

async function cliStatus() {
  let out = '';
  const exit = await main(['status', 'Run'], { cwd: f.root, storeRoot: f.location.storeRoot, home: dirname(f.database), runtimeRoot: resolve('dist-rewrite'), environment: {},
    stdin: new Uint8Array(), abort: new AbortController().signal, stdout: async b => { out += Buffer.from(b); }, stderr: async () => undefined });
  expect(exit).toBe(0);
  return JSON.parse(out);
}
async function places() {
  const published = get(publishRunStatus(f.location, new Date().toISOString(), null));
  // The fixture's helpers hold the run's claims and write no delivery; a report would wait for them.
  const { deliveryPending: _writer, ...file } = JSON.parse(readFileSync(join(f.journal.root, 'status.json'), 'utf8'));
  const monitor = runCard('Run', { ...file, requester: undefined }, Date.now(), 'key');
  // Codex: the message the sender queues; Claude: the report its session hook delivers.
  const runDirectory = join(f.root, 'sender', 'runs', 'Run');
  mkdirSync(runDirectory, { recursive: true });
  writeFileSync(join(runDirectory, 'status.json'), JSON.stringify({ ...file, requester: 'codex:thread-1', notification: { ...file.notification, session: 'bound' } }));
  await notify(runDirectory, { PATH: `${bin}:${process.env.PATH}`, CODEX_SESSION_ID: 'thread-1', CODEX_HOME: join(f.root, 'codex-home'), FAKE_CODEX_LOG: calls },
    { pause: async () => undefined, timeoutMs: 5000 });
  const sent = readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).argv[4] as string).join('\n');
  const store = join(f.root, 'claude-store');
  mkdirSync(join(store, 'runs', 'Run'), { recursive: true });
  writeFileSync(join(store, 'runs', 'Run', 'status.json'), JSON.stringify({ ...file, requester: 'claude:s1', notification: { ...file.notification, session: 'bound' } }));
  const hook = await runHook({ session_id: 's1' }, { storeRoots: [store], tasksRoot: join(f.root, 'tasks') }, 'Wake');
  return { published, cli: await cliStatus(), monitor, sent, hook: hook.stderr };
}
it('a final accepting review with two advisory findings shows both, with their criteria, in every place', async () => {
  await review('Only', 1, 'accepted', [advisory('a', 'The empty case is untested', 'C1'), advisory('b', 'Wording could be plainer', 'C2', 'C3')]);
  await conclude('complete');
  const seen = await places();
  const list = [{ text: 'The empty case is untested', criterionIds: ['C1'] }, { text: 'Wording could be plainer', criterionIds: ['C2', 'C3'] }];
  expect(seen.published.advisoryFindings).toEqual(list);
  expect(seen.cli.advisoryFindings).toEqual(list);
  for (const text of [seen.monitor, seen.sent, seen.hook]) {
    expect(text).toContain('The empty case is untested (C1)');
    expect(text).toContain('Wording could be plainer (C2, C3)');
    expect(text).toContain('heck before accepting');
  }
});

it('an advisory finding that names no declared criterion is still published and readable', async () => {
  await review('Only', 1, 'accepted', [advisory('1: odd', 'The report is thin', 'the report')]);
  await conclude('complete');
  const seen = await places();
  expect(seen.cli.advisoryFindings).toEqual([{ text: 'The report is thin', criterionIds: ['the report'] }]);
  for (const text of [seen.monitor, seen.sent, seen.hook]) expect(text).toContain('The report is thin (the report)');
});

/** A run as the engine records it now: an author round that passed the required command, then a launched review with no findings. */
async function passedAndReviewed() {
  const author = { run: 'Run', stage: 'work', attempt: 'Author', invocation: 1 }, reviewer = { run: 'Run', stage: 'review', attempt: 'Only', invocation: 1 };
  const checkpoint = get(await captureCheckpoint(f.scope, author, null, 'safe', [], get(await settleFrozenInputs(f.scope)).inputs));
  const session = (address: typeof author, answer?: object) => [{ type: 'invocation_reserved', invocation: { charge: 'work', address: { kind: 'stage', ...address } } },
    { type: 'attempt_settled', receipt: { address, ending: 'delivered', before: checkpoint.tree, after: checkpoint.tree, audit: f.ref, closure: 'dead',
      usage: { state: 'unknown', raw: [] }, evidence: [], inputChars: 0, ...(answer ? { answer, answerRef: f.ref } : {}) } }] as never[];
  await f.append(f.execution, [...session(author), { type: 'checkpoint', checkpoint },
    { type: 'round_checked', round: 1, address: author, checkpoint: checkpoint.id, check: 'passed' },
    { type: 'ownership', owner: { ...f.owner, attempt: reviewer }, state: 'dead' },
    ...session(reviewer, { kind: 'review', answer: { summary: 'Independent review.', findings: [] } })]);
}

it('a final review with no advisory findings shows no list, heading or field', async () => {
  await f.close();
  await start([{ id: 'Verify', argv: ['true'], env: {}, inputs: [], required: true }]);
  await passedAndReviewed();
  await conclude('complete');
  const seen = await places();
  expect(seen.published.delivery).toEqual({ check: 'passed', review: 'no_failure' });
  expect(seen.published).not.toHaveProperty('advisoryFindings');
  expect(seen.cli).not.toHaveProperty('advisoryFindings');
  for (const text of [seen.monitor, seen.sent, seen.hook]) expect(text).not.toContain('heck before accepting');
});

it('a delivery of a brief with no required command lists that it is unverified, although the review found nothing', async () => {
  await review('Only', 1, 'accepted', []);
  await conclude('complete');
  const seen = await places();
  expect(seen.published.delivery).toEqual({ check: 'none', review: 'none' });
  expect(seen.published).not.toHaveProperty('advisoryFindings');
  expect(seen.monitor.match(/To check before accepting<\/h4><ul class="notes">(.*?)<\/ul>/s)?.[1].match(/<li>/g)).toHaveLength(1);
  for (const text of [seen.monitor, seen.sent, seen.hook]) expect(text).toContain('Unverified: the brief declares no required command.');
});

it('an advisory finding of an earlier review that the final review dropped is not shown', async () => {
  await review('First', 1, 'rejected_repairable', [advisory('old', 'Stale remark from the first review', 'C1'),
    { id: 'blocker', reason: 'Criterion not met', criterionIds: ['C1'], class: 'criterion_unmet' }]);
  await review('Second', 1, 'accepted', []);
  await conclude('complete');
  const seen = await places();
  expect(seen.published).not.toHaveProperty('advisoryFindings');
  for (const text of [JSON.stringify(seen.cli), seen.monitor, seen.sent, seen.hook]) expect(text).not.toContain('Stale remark');
});

it('an ended run names the live process still writing its delivery, for as long as it lives', async () => {
  await conclude('complete');
  const published = get(publishRunStatus(f.location, new Date().toISOString(), null));
  expect(published).not.toHaveProperty('deliveryPaths');
  expect(published.deliveryPending).toHaveLength(2); // the execution and the control claim
  expect(consumerDisposition(await observeStatus(published)).task).toBe('in_progress');
  const gone = { ...published, deliveryPending: published.deliveryPending!.map(owner => ({ ...owner, start: 'another-start' })) };
  expect(consumerDisposition(await observeStatus(gone))).toEqual({ task: 'completed', report: true });
});
