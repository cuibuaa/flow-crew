import { describe, expect, it } from 'vitest';
import { runHook } from '../integrations/claude/flowcrew-session.mjs';
import { progressLine } from '../rewrite-src/contract/progress.mjs';
import type { RunStatus, RunStatusFile } from '../rewrite-src/contract/runtime.js';
import { fixture, status } from './fixtures/rewrite-hooks.js';

const T0 = Date.parse('2026-11-01T00:00:00Z'), MIN = 60_000, at = (minutes: number) => new Date(T0 + minutes * MIN).toISOString();
const stage = (id: string, state: string, startedAt: string | null, settledAt: string | null) => ({ id, purpose: id === 'review' ? 'review' : 'work', role: id,
  after: [], ...(id === 'review' ? {} : { goal: 'G', instruction: 'I' }), commands: [], revision: 'R', state, attempts: 1, lastEnding: null, verdict: null, startedAt, settledAt });
// A finished run: work took 10 minutes and the review 5; the repair stage never ran.
const completed = (run: string, begin: number, state: RunStatus = 'complete', requester = 'claude:other-session'): RunStatusFile => ({ ...status(run, state, requester), startedAt: at(begin), endedAt: at(begin + 15),
  stages: [stage('work', 'settled', at(begin), at(begin + 10)), stage('review', 'settled', at(begin + 10), at(begin + 15)), stage('repair', 'dormant', null, null)] } as RunStatusFile);
const active = (state: RunStatus = 'running'): RunStatusFile => ({ ...status('Live', state), startedAt: at(100), currentStage: state === 'running' ? 'review' : null, focus: 'review',
  usage: { state: 'unknown', raw: [], invocations: 2, activeDurationMs: 165001 }, step: { label: 'author · attempt 1', startedAt: at(110), elapsedMs: 165001 },
  stages: [stage('work', 'settled', at(100), at(110)), stage('review', 'running', at(110), null), stage('repair', 'dormant', null, null)] } as RunStatusFile);
const NOW = T0 + 112 * MIN;
const show = async (live: RunStatusFile) => {
  const f = fixture();
  f.publish(live);
  const line = (await runHook({ session_id: 'session-one' }, f.config, '--statusline', NOW)).stdout;
  await runHook({ session_id: 'session-one' }, f.config, 'SessionStart', NOW);
  return { line, entry: f.entries()[0] };
};
describe('run progress line', () => {
  it('shows elapsed and stage, and no estimate, in the status line and the task entry', async () => {
    const { line, entry } = await show(active());
    expect(line).toBe('FlowCrew: Live · elapsed 12m0s · review · now author · attempt 1\n');
    expect(entry.description).toContain('Live · elapsed 12m0s · review');
    expect(`${line}${entry.description}`).not.toMatch(/remaining|\[/);
  });
  it('ends a terminal run\'s elapsed time at its end', async () => {
    const live = completed('Live', 100, 'cancelled', 'claude:session-one');
    expect(progressLine('Live', live, NOW)).toBe('Live · elapsed 15m0s · cancelled');
    const { line, entry } = await show(live);
    expect(line).toBe('');
    expect(entry.description).toContain('Live · elapsed 15m0s · cancelled');
    expect(entry.description).not.toMatch(/remaining|\[/);
  });
  it('writes the task entry in plain words, without internal fields', async () => {
    const { entry } = await show(active());
    expect(entry.description).toContain('now author · attempt 1');
    expect(entry.description).not.toMatch(/cursor|statusSince|snapshot|published|last progress|Provider tool|\d+ ms|usage|C2/);
    expect(entry.activeForm).toBe(`FlowCrew Live: ${entry.description}`);
  });
  it('counts failures and notes in the task entry and lists each on its own line', async () => {
    const { entry } = await show({ ...completed('Live', 100, 'complete', 'claude:session-one'), delivery: { check: 'passed', review: 'failures' },
      lastReview: { round: 1, failures: 1, notes: 1 }, advisoryFindings: ['Review failure: A', 'Review note: B'].map(text => ({ text, criterionIds: [] })) });
    const [first, ...list] = entry.description.split('\n');
    expect(first).toContain('delivery check passed; review: 1 failure, 1 note (round 1)');
    expect(list).toEqual(['to check before accepting:', '- Review failure: A', '- Review note: B']);
    expect(entry.activeForm).toBe(`FlowCrew Live: ${first}`);
  });
});
