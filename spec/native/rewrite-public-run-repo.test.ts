import { expect, it } from 'vitest';
import { publicAcceptance, publicTestTimeoutMs } from './fixtures/public-cli.mjs';

it('public work, commands, repair, review and land share an ordinary run repository', async ({ signal, onTestFinished }) => {
  const running = publicAcceptance({ signal, packageRoot: process.cwd(), scenario: 'run-repo' });
  onTestFinished(async () => { await running.catch(() => {}); });
  expect((await running).status).toBe('complete');
}, publicTestTimeoutMs);
