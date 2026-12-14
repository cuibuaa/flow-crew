import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AttemptRequest } from '../../dist-rewrite/contract/runtime.js';
import type { StageAnswer } from '../../dist-rewrite/contract/answers.js';
import type { WorkflowPorts } from '../../dist-rewrite/core/loop.js';
import { putEvidence, commitCommand } from '../../dist-rewrite/records/state.js';
import { captureTree } from '../../dist-rewrite/records/content.js';
import { statusView, withState } from '../../dist-rewrite/records/state.js';
import { get, type StateFixture } from './rewrite-state.js';
export function workflowFixture(f: StateFixture) {
  const seen: AttemptRequest[] = [];
  let clock = 0;
  const answer = (request: AttemptRequest): StageAnswer => request.stage.purpose === 'review'
    ? { kind: 'review', answer: { summary: 'Nothing to report', findings: [] } }
    : { kind: 'work', answer: { status: 'delivered', summary: 'Work ready', caveats: [], remainingWork: [], blocks: null,
      ...(request.context.resultIds.length ? { result: request.context.resultIds[0] } : {}) } };
  const ports: WorkflowPorts = { recordActivity: () => undefined, now: () => ({ at: new Date().toISOString(), monotonicMs: ++clock }),
    publishStatus: async (c, elapsed) => withState(f.database,false,db=>statusView(db,f.journal,c.at,elapsed)),
    attempt: async (request) => {
      seen.push(request);
      const before = get(await captureTree(f.scope));
      if (request.stage.purpose === 'work')
        await writeFile(join(f.project, 'delivery'), request.stage.id);
      const after = get(await captureTree(f.scope)), value = answer(request), answerRef = get(await putEvidence(f.journal,
       Buffer.from(JSON.stringify(value))));
      return { ok: true, value: { address: request.address, ending: 'delivered', answer: value, answerRef, before, after,
       audit: f.ref, closure: 'dead', usage: { state: 'unknown', raw: [] }, evidence: [], inputChars: 100, ...(request.guidance ? {
       guidance: request.guidance.map(guide => guide.intent) } : {}) } };
    },
    command: async (request) => {
      const receipt = { command: request.command.id, key: request.key, execution: { state: 'complete' as const, exit: 0 },
       stdout: f.ref, stderr: f.ref, before: request.key.tree, after: request.key.tree, delta: f.ref,
       spent: { durationMs: 1 } };
      const p = await f.projection();
      get(await commitCommand(f.execution, p.cursor, request.reservation, receipt));
      return { ok: true, value: receipt };
    }
  };
  return { ports, seen, answer };
}
