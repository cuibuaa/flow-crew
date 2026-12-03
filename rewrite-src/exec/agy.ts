import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Result } from '../contract/brief.js';
import type { Adapter, BackendReply, BackendRequest, Ending } from '../contract/runtime.js';
import type { InvocationIO } from '../host/process.js';
import { putEvidence } from '../records/state.js';
import { completeBackend, invokeBackend, observeActivity, type TransportContext } from './transport.js';

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** One fresh Antigravity stream. Only its completed root response can reach answer validation. */
export function createAgyAdapter(context: TransportContext): Adapter {
  return {
    async invoke(request: BackendRequest): Promise<Result<BackendReply>> {
      if (request.role.backend !== 'agy') return { ok: false, kind: 'conflict', detail: 'Wrong adapter backend' };
      const schemaText = JSON.stringify(request.schema);
      const schema = await putEvidence(context.journal, new TextEncoder().encode(schemaText));
      if (!schema.ok) return schema;

      // Antigravity loads a custom main agent's body as system instructions. Keep it in
      // invocation scratch so a review doesn't add files to the reviewed tree.
      const name = 'flowcrew-' + randomUUID();
      const agentDir = join(request.scratch, '.agents', 'agents', name);
      try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(join(agentDir, 'agent.md'), [
          '---', 'name: ' + name, 'description: FlowCrew stage instructions.', 'mainAgent: true', 'subagent: false',
          'tools: [read_file, write_file, edit_file, run_command, manage_task, search_web]',
          '---', '', request.instruction, '',
          'Return a single raw JSON object as your final response. Use the JSON Schema below and omit Markdown fences.',
          '', schemaText, '',
        ].join('\n'), { flag: 'wx', mode: 0o444 });
      } catch (error) { return { ok: false, kind: 'unavailable', detail: String(error) }; }

      const { model, effort } = request.preferences;
      const commandEvents: string[] = [];
      let session: Parameters<NonNullable<InvocationIO['onReady']>>[0] | undefined;
      let conversation: string | undefined, terminal: Record<string, unknown> | undefined, invalid = false;
      const native = await invokeBackend(request, {
        argv: ['agy', '--input-format', 'stream-json', '--output-format', 'stream-json',
          '--disable-slash-commands', '--mode', 'auto', '--add-dir', request.scratch,
          '--agent', name, '--log-file', join(request.scratch, 'agy.log'),
          ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])],
        cwd: request.project, env: { ...context.privateEnvironment, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        stdin: request.input, durationMs: request.durationMs,
      }, context, {
        input: bytes => new TextEncoder().encode(JSON.stringify({
          event: 'user', message: { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) },
        }) + '\n'),
        onReady: ready => {
          session = ready;
          if (terminal) session.end();
        },
        event: event => {
          if (event.event === 'init') {
            if (conversation || typeof event.conversation_id !== 'string' || !event.conversation_id
              || object(event.init).agent !== name) invalid = true;
            else conversation = event.conversation_id;
          } else if (event.event === 'step_update') {
            const step = object(event.step_update);
            if (!conversation || step.conversation_id !== conversation || terminal) return;
            if (step.step_type === 'tool' && (step.state === 'ACTIVE' || step.state === 'DONE' || step.state === 'ERROR')) {
              const tool = typeof step.tool_name === 'string' && /^[\w:-]{1,80}$/.test(step.tool_name) ? step.tool_name : 'tool';
              if (tool === 'run_command') commandEvents.push(JSON.stringify(event));
              observeActivity(request.live, step.state === 'ACTIVE' ? 'tool-start' : 'tool-end', tool);
            }
            if (step.step_type === 'agent_response' && step.state === 'DONE') observeActivity(request.live, 'message');
          } else if (event.event === 'result') {
            if (terminal) { invalid = true; return; }
            terminal = object(event.result);
            if (!conversation || terminal.conversation_id !== conversation) invalid = true;
            session?.end();
            observeActivity(request.live, 'turn-end');
          }
        },
      });
      if (!native.ok) return native;
      const process = native.value.process;
      let ending: Ending = 'provider_unknown';
      let answer: string | undefined;
      if (terminal?.status === 'SUCCESS' && !terminal.error && (process.exit === 0 || process.closedAtTerminal)) {
        if (invalid || native.value.malformed || typeof terminal.response !== 'string' || !terminal.response.trim())
          ending = 'invalid_answer';
        else { answer = terminal.response; ending = 'delivered'; }
      }
      return completeBackend(request, context, native.value, schema.value, schema.value, commandEvents, answer, ending);
    },
  };
}
