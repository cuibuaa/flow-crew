import { f, resetFixture, stage } from './fixtures/rewrite-core.js';
import { expect, it } from 'vitest';
import { runWorkflow } from '../../dist-rewrite/core/loop.js';
import { putEvidence } from '../../dist-rewrite/records/state.js';
import { get } from '../fixtures/rewrite-state.js';
import { workflowFixture } from '../fixtures/rewrite-workflow.js';



it('A13 queues mid-attempt guides for the next author stage in commit order and never the independent gate', async () => {
  await resetFixture();
  let authorCalls = 0;
  const { ports } = workflowFixture(f), native = ports.attempt;
  ports.attempt = async request => {
    if (request.stage.id === 'work' && authorCalls++ === 0) {
      for (const id of ['FirstGuide', 'SecondGuide']) {
        const content = get(await putEvidence(f.journal, Buffer.from(id)));
        await f.append(f.control, [{ type: 'control_intent', intent: { id, kind: 'guide', run: 'Run', unit: f.launch.unit,
          expectedCursor: (await f.projection()).cursor, intervention: { kind: 'guide', address: request.address, content } } }]);
      }
      expect(request.guidance).toBeUndefined();
    } else if (request.stage.id === 'work') {
      expect(request.guidance?.map(item => item.intent)).toEqual(['FirstGuide', 'SecondGuide']);
      expect(request.guidance?.map(item => item.cursor)).toEqual((await f.projection()).intents
        .filter(item => item.kind === 'guide').map(item => item.expectedCursor));
    }
    else expect(request.guidance).toBeUndefined();
    return native(request);
  };
  expect(get(await runWorkflow({ writer: f.execution, scope: f.scope, ports, abort: new AbortController().signal })).status).toBe('complete');
  const receipts = (await f.projection()).attempts;
  expect(receipts.flatMap(item => item.guidance ?? [])).toEqual(['FirstGuide', 'SecondGuide']);
});
