import './rewrite-bytes.js';
import { vi } from 'vitest';
import { randomUUID } from 'node:crypto';
// SQL claims exercise the real state owner; host lifetime is an authored port here.
vi.mock('../../dist-rewrite/host/process.js', async original => ({
  ...await original<typeof import('../../dist-rewrite/host/process.js')>(),
  async beginOperation() { return { ok: true, value: { owner: { pid: 42, group: 42,
    start: randomUUID(), boot: 'authored-boot', authority: randomUUID() } } }; },
  async endOperation() { return { ok: true, value: 'dead' }; },
  async probeOwner() { return 'live'; },
}));
import * as common from './rewrite-state-base.js';
export const get = common.get;
export const digest = common.digest;
export const sqlFixture = common.journalFixture;
export type SqlFixture = Awaited<ReturnType<typeof import('./rewrite-state-base.js').journalFixture>>;
