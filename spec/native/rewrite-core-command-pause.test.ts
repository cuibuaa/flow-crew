import { f, resetFixture } from './fixtures/rewrite-core.js';
import { expect, it } from 'vitest';
import { runWorkflow } from '../../dist-rewrite/core/loop.js';
import type { CommandReceipt } from '../../dist-rewrite/contract/runtime.js';
import { commitCommand } from '../../dist-rewrite/records/state.js';
import { get } from '../fixtures/rewrite-state.js';
import { workflowFixture } from '../fixtures/rewrite-workflow.js';

const commands = [{ id: 'Measure', argv: ['fixture'], env: {}, inputs: [], required: true, dependsOn: ['src'] },
  { id: 'Late', argv: ['fixture'], env: {}, inputs: [], required: true }];
/** A command phase in which `Late` ends in the way `ended` says; every other command passes. */
function drive(ended: (command: string) => Partial<CommandReceipt> | undefined) {
  const { ports, seen } = workflowFixture(f), ran: string[] = [];
  ports.command = async request => {
    ran.push(request.command.id);
    const base = { command: request.command.id, key: request.key, execution: { state: 'complete' as const, exit: 0 }, stdout: f.ref, stderr: f.ref,
      before: request.key.tree, after: request.key.tree, delta: f.ref, spent: { durationMs: 1 } };
    const { after: _a, delta: _d, ...unpinnedBase } = base;
    const change = ended(request.command.id);
    const receipt = (change && 'unpinned' in change ? { ...unpinnedBase, ...change } : { ...base, ...change }) as CommandReceipt;
    get(await commitCommand(f.execution, (await f.projection()).cursor, request.reservation, receipt));
    return { ok: true, value: receipt };
  };
  return { ports, seen, ran };
}
const run = (ports: ReturnType<typeof drive>['ports']) => runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal });
const resume = async () => { const p = await f.projection();
  await f.append(f.control, [{ type: 'control_intent', intent: { id: 'Resume', kind: 'resume', run: 'Run', unit: f.launch.unit, expectedCursor: p.cursor } }]); };

// A declared output still changing after its command ended is that command's result: the run waits for an operator, keeps the
// receipt, and a resume runs the whole check again on the same author tree.
it('a command whose outputs could not be pinned parks the run at that command with the refusal, not as an unknown; resume runs the check again without another author', async () => {
  await resetFixture({ commands });
  const first = drive(command => command === 'Late'
    ? { unpinned: { detail: 'Content changed during Git capture: /out/m01.json\n' } } : undefined);
  const parked = get(await run(first.ports));
  expect(parked).toMatchObject({ status: 'parked', reason: 'command_unfinished' });
  expect(parked.detail).toContain('Late ended (exit 0) but its outputs could not be pinned (Content changed during Git capture: /out/m01.json)');
  expect(first.ran).toEqual(['Measure', 'Late']);
  expect(first.seen.map(request => request.stage.id)).toEqual(['work']);
  const p = await f.projection();
  expect(p.status).toBe('parked');
  expect(p.commands.map(command => command.command)).toEqual(['Measure', 'Late']);   // every reservation has its receipt
  expect(p.commands[1]).not.toHaveProperty('after');
  await resume();
  const second = drive(() => undefined);
  expect(get(await run(second.ports))).toMatchObject({ status: 'complete' });
  expect(second.ran).toEqual(['Measure', 'Late']);            // pass is every required command, in one check
  expect(second.seen).toEqual([]);
});
