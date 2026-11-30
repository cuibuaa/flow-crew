import { sqlFixture, get, type SqlFixture } from './fixtures/rewrite-sql.js';
import { afterEach, expect, it } from 'vitest';
import type { CommandKey, CommandReceipt, Invocation } from '../dist-rewrite/contract/runtime.js';
import { readEvents, readCommand, reserveCommand, commitCommand } from '../dist-rewrite/records/state.js';
import { putEvidence } from '../dist-rewrite/records/evidence.js';
const fixtures: SqlFixture[] = [];
afterEach(async()=>{for(const fixture of fixtures.splice(0))await fixture.close();});
const hash='a'.repeat(64);
const key:CommandKey={tree:hash,declaration:hash,inputHashes:[hash],context:hash};
const invocation:Invocation={charge:'command',address:{kind:'setup',run:'Run'}};
async function fixture(){const f=await sqlFixture();fixtures.push(f);return {writer:f.execution,root:f.root};}
it('reserves the invocation and exact run key atomically; reopen is uncertain and reuse never spends again', async () => {
  const { writer } = await fixture();
  expect(get(await readCommand(writer.journal, key))).toBeNull();
  const reserved = get(await reserveCommand(writer, 0, 'Check', key, invocation));
  expect(reserved.state).toBe('reserved');
  expect(get(await readEvents(writer.journal, 0)).map(e => e.payload.type)).toEqual(['invocation_reserved', 'command_reserved']);
  expect(get(await readCommand(writer.journal, key))?.state).toBe('uncertain');
  expect(get(await reserveCommand(writer, 0, 'Check', key, invocation)).state).toBe('uncertain');
  expect(get(await readEvents(writer.journal, 0))).toHaveLength(2);
  expect(get(await readCommand(writer.journal, { ...key, context: 'b'.repeat(64) }))).toBeNull();
});
it('simultaneous reservations have one charge and one durable reservation', async () => {
  const { writer } = await fixture();
  const results = await Promise.all([reserveCommand(writer, 0, 'Check', key, invocation), reserveCommand(writer, 0, 'Check', key, invocation)]);
  expect(results.some(r => r.ok)).toBe(true);
  expect(get(await readEvents(writer.journal, 0)).filter(e => e.payload.type === 'invocation_reserved')).toHaveLength(1);
});
it.each([0, 9, 'unfinished'] as const)('commits %s exactly once and reuses the original result', async (execution) => {
  const { writer } = await fixture();
  const reservation = get(await reserveCommand(writer, 0, 'Check', key, invocation));
  const ref = get(await putEvidence(writer.journal, Buffer.from('output')));
  const receipt: CommandReceipt = { key, command: 'Check', execution: execution === 'unfinished' ? { state: 'unfinished',
   reason: 'duration' } : { state: 'complete', exit: execution },
    stdout: ref, stderr: ref, before: hash, after: hash, delta: ref, spent: { durationMs: 101 } };
  expect(get(await commitCommand(writer, 2, reservation, receipt))).toBe(3);
  expect(get(await readCommand(writer.journal, key))).toMatchObject({ state: 'committed', receipt });
  expect(get(await readCommand(writer.journal, key))!.receipt!.spent).toEqual({ durationMs: 101 });
  expect(await commitCommand(writer, 3, reservation, receipt)).toEqual({
    ok: false, kind: 'conflict', detail: 'Reservation is absent, replaced or already committed',
  });
  expect(get(await reserveCommand(writer, 0, 'Check', key, invocation))).toMatchObject({ state: 'committed', receipt });
});
it.each(['command', 'key', 'invocation', 'tree', 'evidence'] as const)('refuses mismatched %s without a commit', async (field) => {
  const { writer } = await fixture();
  let reservation = get(await reserveCommand(writer, 0, 'Check', key, invocation));
  const ref = get(await putEvidence(writer.journal, Buffer.from('output')));
  let receipt: CommandReceipt = { key, command: 'Check', execution: { state: 'complete', exit: 0 }, stdout: ref, stderr: ref,
   before: hash, after: hash, delta: ref, spent: { durationMs: 5 } };
  if (field === 'command')
    receipt = { ...receipt, command: 'Other' };
  if (field === 'key')
    receipt = { ...receipt, key: { ...key, declaration: 'b'.repeat(64) } };
  if (field === 'invocation')
    reservation = { ...reservation, invocation: { ...invocation, address: { kind: 'final', run: 'Run' } } };
  if (field === 'tree')
    receipt = { ...receipt, before: 'b'.repeat(64) };
  if (field === 'evidence')
    receipt = { ...receipt, stdout: { path: 'verdict.json', sha256: hash } };
  expect((await commitCommand(writer, 2, reservation, receipt)).ok).toBe(false);
  expect(get(await readEvents(writer.journal, 0))).toHaveLength(2);
});
it.each(['tree', 'declaration', 'context', 'inputHashes'] as const)('binds exact %s and keeps reuse local to one run', async (field) => {
  const { writer } = await fixture();
  get(await reserveCommand(writer, 0, 'Check', key, invocation));
  const different = { ...key, [field]: field === 'inputHashes' ? ['b'.repeat(64)] : 'b'.repeat(64) };
  expect(get(await readCommand(writer.journal, different))).toBeNull();
  const other = await fixture();
  expect(get(await readCommand(other.writer.journal, key))).toBeNull();
  expect((await reserveCommand(writer, 2, 'OtherCommand', key, invocation)).ok).toBe(false);
});
it('refuses a committed caller reservation even when the journal still holds the original unresolved reservation', async () => {
  const { writer } = await fixture(), reservation = get(await reserveCommand(writer, 0, 'Check', key, invocation));
  const ref = get(await putEvidence(writer.journal, Buffer.from('raw')));
  const receipt: CommandReceipt = { key, command: 'Check', execution: { state: 'complete', exit: 9 },
    stdout: ref, stderr: ref, before: hash, after: hash, delta: ref, spent: { durationMs: 1 } };
  expect(await commitCommand(writer, 2, { ...reservation, state: 'committed', receipt }, receipt)).toMatchObject({ ok: false, kind: 'invalid' });
  expect(get(await readEvents(writer.journal, 0))).toHaveLength(2);
});
