import { expect, it } from 'vitest';
import { publicAcceptance, publicTestTimeoutMs } from './fixtures/public-cli.mjs';

// The review's tools leave a byproduct in the project: the run completes and delivers the tree the review read.
it('public run delivers the reviewed tree when the review leaves bytes', async ({ signal, onTestFinished }) => {
  const running = publicAcceptance({ signal, packageRoot: process.cwd(), scenario: 'gate-tree' });
  onTestFinished(async () => { await running.catch(() => {}); });
  expect((await running).status).toBe('complete');
}, publicTestTimeoutMs);
