import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decideWake } from '../integrations/claude/flowcrew-session.mjs';
import { activityNotices, commandLimit, consumerDisposition, sessionRequesters, statusLabel, parseRunStatusFile } from '../rewrite-src/contract/status.mjs';
import { observeStatus } from '../rewrite-src/host/identity.mjs';
import { recordDelivery, withDelivery } from '../rewrite-src/host/session-push.mjs';
import type { RunStatus, RunStatusFile } from '../rewrite-src/contract/runtime.js';
import { fixture, status } from './fixtures/rewrite-hooks.js';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// The Claude hook's rule and claim identity exactly as they were before the shared Wake rule moved out of it.
const baseIdentity = (s: RunStatusFile) => [s.attention && [s.attention.reason, ...(commandLimit(s) ? [s.attention.cursor] : []), s.attention.detail, s.attention.condition,
  ((s.attention as any).obligations ?? []).map(({ kind, detail, owner, members }: any) => [kind, detail, owner && [owner.pid, owner.start, owner.boot, owner.group, owner.authority],
    members.map(({ pid, state, parent }: any) => [pid, state, parent]).sort((a: any, b: any) => Number(a[0]) - Number(b[0]))])], s.interruption && [s.interruption.detail, s.interruption.resume]];
const baseTransition = (key: string, s: RunStatusFile) => JSON.stringify([key, statusLabel(s), s.statusSince, baseIdentity(s), ...activityNotices(s).map(item => item.notice?.cursor)]);
const baseReportable = (s: RunStatusFile) => consumerDisposition(s).report || s.interruption || activityNotices(s).length > 0 || commandLimit(s);
const kinds: RunStatus[] = ['preparing', 'refused', 'pending', 'running', 'parked', 'complete', 'accepted_blocked', 'incomplete', 'failed', 'escalated', 'cancelled'];
const variants = (): [string, RunStatusFile][] => [...kinds.map(kind => [kind, status('R', kind)] as [string, RunStatusFile]),
  ['command limit', { ...status('R', 'running'), attention: { reason: 'command_limit', detail: 'slow', condition: null, cursor: 4 } } as RunStatusFile],
  ['quiet notice', { ...status('R', 'running'), commandActivity: [{ command: 'c', stage: null, state: 'quiet', notice: { cursor: 5, message: 'no observed progress for 10 min' } }] } as RunStatusFile],
  ['restart interruption', { ...status('R', 'running'), host: { interpretation: [], boot: 'a-previous-boot' } } as RunStatusFile]];

describe('session notification interface', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  const directory = () => { const root = mkdtempSync(join(tmpdir(), 'session-push-')); roots.push(root); return root; };

  it.each(variants())('the Claude hook claims the same transition bytes as before for %s', async (_name, value) => {
    const f = fixture(), key = sha([f.store, 'R']);
    f.publish(value);
    const observed = await observeStatus(value); // the hook decides on what it observes, not on the published bytes
    const seen = decideWake([{ key, run: 'R', status: observed, closed: false }], {});
    expect(seen.reports.length > 0).toBe(!!baseReportable(observed));
    if (!baseReportable(observed)) return; // Wake would wait for a report that never comes
    const wake = await f.invoke('Wake');
    const claims = join(f.tasksRoot, 'session-one', '.flowcrew-wakes');
    expect(wake.code).toBe(2);
    expect(readdirSync(claims)).toEqual([sha(baseTransition(key, observed))]);
    expect(readFileSync(join(claims, sha(baseTransition(key, observed))), 'utf8')).toBe('true\n');
  });

  it('a claimed Claude report records what the Claude side observes, in the shared format', async () => {
    const f = fixture(), value = status('R', 'complete');
    f.publish(value);
    expect((await f.invoke('Wake')).code).toBe(2);
    const run = join(f.store, 'runs', 'R');
    expect(withDelivery(value, run).notification.delivery).toMatchObject({ result: 'accepted', state: 'complete' });
    expect(readdirSync(join(run, 'session-push'))).toHaveLength(1);
    // Records never enter status.json, so today's decoder still reads it.
    expect(parseRunStatusFile(JSON.parse(readFileSync(join(run, 'status.json'), 'utf8'))).ok).toBe(true);
  });

  it('shows unconfirmed for an owed transition with no record, and keeps a recorded outcome through interruption', () => {
    const run = directory(), parked = status('R', 'parked', 'codex:thread-1');
    expect(withDelivery(parked, run).notification.delivery).toMatchObject({ result: 'unconfirmed', state: 'parked' });
    expect(withDelivery(status('R', 'running', 'codex:thread-1'), run).notification.delivery).toBeUndefined();
    recordDelivery(run, parked, { result: 'failed', exit: 1, detail: 'Codex does not hold the bound session' });
    expect(withDelivery(parked, run).notification.delivery).toMatchObject({ result: 'failed', exit: 1 });
    const interrupted = withDelivery({ ...status('R', 'running', 'codex:thread-1'), interruption: { detail: 'interrupted', resume: 'flowcrew resume R' } } as RunStatusFile, run);
    expect(interrupted.notification.delivery).toMatchObject({ result: 'failed', state: 'parked' });
    // A controller loss is never owed to Codex, but the Claude hook does report it.
    expect(withDelivery(status('R', 'unknown', 'codex:thread-1'), directory()).notification.delivery).toBeUndefined();
    expect(withDelivery(status('R', 'unknown', 'claude:s'), directory()).notification.delivery).toMatchObject({ result: 'unconfirmed' });
    expect(withDelivery({ ...status('R', 'complete'), requester: undefined }, run).notification.delivery).toBeUndefined();
  });

  it('a run with no readable records is untouched and an unreadable record counts as absent', () => {
    const run = directory(); mkdirSync(join(run, 'session-push'));
    const value = status('R', 'complete', 'codex:t');
    recordDelivery(run, value, { result: 'accepted', detail: 'ok' });
    const file = join(run, 'session-push', readdirSync(join(run, 'session-push'))[0]);
    rmSync(file); mkdirSync(file); // not a file: unreadable
    expect(withDelivery(value, run).notification.delivery?.result).toBe('unconfirmed');
  });

  it.each([
    ['both variables', { CLAUDE_CODE_SESSION_ID: 'c1', CODEX_SESSION_ID: 'x1' }, ['claude:c1', 'codex:x1']],
    ['only codex', { CODEX_SESSION_ID: 'x1' }, ['codex:x1']],
    ['invalid values count as absent', { CLAUDE_CODE_SESSION_ID: 'bad id', CODEX_SESSION_ID: 'x1' }, ['codex:x1']],
    ['empty values', { CLAUDE_CODE_SESSION_ID: '', CODEX_SESSION_ID: '' }, []],
  ])('calling sessions named by the environment: %s', (_name, environment, expected) => expect(sessionRequesters(environment)).toEqual(expected));
});
