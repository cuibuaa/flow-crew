import { expect, it } from 'vitest';
import { publicAcceptance, publicTestTimeoutMs } from './fixtures/public-cli.mjs';

// A brief that declares `review` runs the author round, its check and one review through the public CLI with no planner call;
// unreadable command residue under an ignored directory stays outside snapshots. A reproducible failure brings one more checked round and a
// second review, which accepts.
it.for(['fixed-graph', 'fixed-repair', 'fixed-mixed'])('public %s run needs no planner and no review instruction', async (scenario, { signal, onTestFinished }) => {
  const running = publicAcceptance({ signal, packageRoot: process.cwd(), scenario });
  onTestFinished(async () => { await running.catch(() => {}); });
  expect((await running).status).toBe('complete');
}, publicTestTimeoutMs);
