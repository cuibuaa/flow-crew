import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Journal, Writer, CommandActivity } from '../contract/runtime.js';
import type { Result } from '../contract/brief.js';
import { putEvidence, storeEvidence, recordOperation, appendEvents, readProjection,
  readCommandActivity, readExecutionActivity, insertAdvisoryActivity } from '../records/state.js';
import { readEvidence } from '../records/evidence.js';
import { ActivityWindow, sampleActivity, type ExecutionActivity, type ProcessPortsFactory, type ProcessPorts } from '../host/process.js';
import { isDeepStrictEqual } from 'node:util';
import { runAttempt, type ExecutionContext } from '../exec/attempt.js';
import { runDeclaredCommand } from '../exec/command.js';
import { createCodexAdapter } from '../exec/codex.js';
import { createClaudeAdapter } from '../exec/claude.js';
import type { TransportContext } from '../exec/transport.js';
import { branchScope, type ContentScope } from '../records/content.js';
import type { WorkflowPorts } from '../core/loop.js';
import { publishRunStatus } from './status.js';

export function recorderFactory(): ProcessPortsFactory {
  return (writer: Writer) => {
    let serial: Promise<unknown> = Promise.resolve();
    return {
      recordController: async owner => {
        const projection = await readProjection(writer.journal); if (!projection.ok) return projection;
        return appendEvents(writer, null, [{ type: 'run_observed', observation: { unit: projection.value.launch.unit,
          state: 'active', owner, evidence: [], detail: 'Controller group and package helpers recorded' } }]);
      },
      operation: request => recordOperation(writer.journal, 'construct', request),
      streamRoot: writer.journal.root,
      scratch: join(dirname(dirname(writer.journal.root)), 'work', writer.journal.root.split('/').at(-1)!, 'tmp'),
      storeEvidence: source => storeEvidence(writer.journal, source),
      putEvidence: bytes => putEvidence(writer.journal, bytes),
      readEvidence: ref => readEvidence(writer.journal, ref),
      recordProcess: payload => {
        const work = serial.then(async (): Promise<Result<number>> => {
          const appended = await appendEvents(writer, null, [payload]);
          // Publication cannot retract the committed process fact.
          if (appended.ok) publishRunStatus({ database: writer.journal.database,
            storeRoot: dirname(dirname(writer.journal.root)), run: writer.journal.root.split('/').at(-1)! }, new Date().toISOString(), null);
          return appended;
        }).catch((error): Result<number> => { return { ok: false, kind: 'unknown',
          detail: error instanceof Error ? error.message : String(error) }; });
        serial = work;
        return work;
      },
    };
  };
}

export function workflowPorts(scope: ContentScope, writer: Writer, process: ProcessPorts, abort: AbortSignal,
  configRoot: ExecutionContext['configRoot'], privateEnvironment: TransportContext['privateEnvironment']): WorkflowPorts {
  const observeActivity = commandActivityObserver(writer);
  return {
  recordActivity: activityRecorder(writer.journal),
  now: () => ({ at: new Date().toISOString(), monotonicMs: performance.now() }),
  wait: async (ms, signal) => {
    await delay(Math.min(ms, 2_147_483_647), undefined, {signal}).catch(error => { if (!signal.aborted) throw error; });
  },
  publishStatus: async (clock, elapsed) => {
    const activity = await observeActivity(Date.parse(clock.at));
    const published = publishRunStatus(scope.layout.location, clock.at, elapsed);
    return published.ok ? { ok: true, value: { ...published.value, commandActivity: activity } } : published;
  },
  command: (request, candidate = scope) => runDeclaredCommand(request, { scope: candidate, writer, process, abort }),
  attempt: request => {
    const transport = { journal: writer.journal, process, privateEnvironment };
    const adapter = request.role.backend === 'codex' ? createCodexAdapter(transport) : createClaudeAdapter(transport);
    return runAttempt(request, { scope: request.invocation.branch ? branchScope(scope, request.address) : scope,
      adapter, process, configRoot, privateEnvironment, abort });
  },
};
}

/** One advisory write owner for both observers. A poll never changes the journal cursor. */
export function activityRecorder(journal: Journal) {
  return (activity: ExecutionActivity): void => {
    try {
      const previous=readExecutionActivity(journal,activity);
      if (!previous.ok) throw new Error(previous.detail);
      const facts=({notice:_notice,sample,...value}:ExecutionActivity) => ({...value,...(sample ? {sample:{value:sample.value,progressAt:sample.progressAt}} : {})});
      if (previous.value && isDeepStrictEqual(facts(previous.value),facts(activity))) return;
      const saved=insertAdvisoryActivity(journal,activity);
      if (!saved.ok) throw new Error(saved.detail);
    } catch (error) { process.stderr.write(`Activity observation ignored: ${String(error)}\n`); }
  };
}
/** Lives with the controller on its existing publication cadence. */
export function commandActivityObserver(writer: Writer) {
  const record=activityRecorder(writer.journal);
  let pending: Promise<readonly CommandActivity[]> | undefined;
  return (at: number): Promise<readonly CommandActivity[]> => {
    // Publication also happens after commits: share an in-flight observation rather than overlap it.
    if (pending) return pending;
    pending = (async () => {
      const observations: CommandActivity[] = [];
      const current = readCommandActivity(writer.journal); if (!current.ok) return observations;
      const { commands, owners } = current.value;
      for (const item of commands) {
        const owner = commands.length === 1 && owners.length === 1 ? owners[0] : undefined;
        const previous=item.execution;
        const window=new ActivityWindow(previous?.sample);
        const state = window.observe(at, owner ? await sampleActivity(owner) : null);
        // The command may have closed while native observations were in flight.
        const fresh = readCommandActivity(writer.journal);
        if (!fresh.ok) return observations;
        const active = fresh.value.commands.find(command => command.identity === item.identity);
        const currentOwner = fresh.value.owners.find(candidate => candidate.authority === owner?.authority);
        if (active && currentOwner) {
          const activity:ExecutionActivity={invocation:item.reservation.invocation,source:'command',command:item.reservation.identity,stage:active.activity.stage,state:'current',
            lastEventAt:window.sample?.value.lastEventAt ?? previous?.lastEventAt ?? null,
            lastTool:item.tool,summary:`command ${item.reservation.identity}`,toolRunning:true,observation:state,...(window.sample ? {sample:window.sample} : {})};
          record(activity);
          const saved=readCommandActivity(writer.journal);
          const row=saved.ok ? saved.value.commands.find(command=>command.identity === item.identity)?.activity : undefined;
          if (row) observations.push(row);
        }
      }
      return observations;
    })().catch(() => [] as readonly CommandActivity[])
      .finally(() => { pending = undefined; });
    return pending;
  };
}
