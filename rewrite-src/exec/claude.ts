import { putEvidence } from '../records/state.js';
import type { Adapter, BackendReply, BackendRequest, Ending } from '../contract/runtime.js';
import type { Result } from '../contract/brief.js';
import { invokeBackend, observeActivity, completeBackend, type TransportContext } from './transport.js';

const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
// The saved native corpus establishes success envelopes only. No error-code vocabulary is verified.
// Preserve unknown structured errors and park; protocol diagnostics never supply a retry classification.

export const generationSchema = (schema: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(Object.entries(schema).filter(([key]) => key !== '$schema'));

/** Translate one fresh Claude print stream; only structured_output is an answer. */
export function createClaudeAdapter(context: TransportContext): Adapter {
  return {
    async invoke(request: BackendRequest): Promise<Result<BackendReply>> {
      if (request.role.backend !== 'claude') return { ok: false, kind: 'conflict', detail: 'Wrong adapter backend' };
      const schema = await putEvidence(context.journal, new TextEncoder().encode(JSON.stringify(request.schema)));
      if (!schema.ok) return schema;
      const wire = generationSchema(request.schema);
      const generation = await putEvidence(context.journal, new TextEncoder().encode(JSON.stringify(wire)));
      if (!generation.ok) return generation;
      const settings = request.preferences;
      const commandEvents: string[] = [], tools = new Map<string, string>();
      let answer: unknown, ended = false;
      let activeSession: Parameters<NonNullable<import('../host/process.js').InvocationIO['onReady']>>[0] | undefined;
      let terminal: { ending: Ending } = { ending: 'provider_unknown' };
      const userMessage = (text: string) => new TextEncoder().encode(JSON.stringify({ type: 'user',
        message: { role: 'user', content: text } }) + '\n');
      const native = await invokeBackend(request, {
        argv: ['claude', '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
          '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--append-system-prompt', request.instruction,
          '--permission-mode', 'bypassPermissions',
          ...(settings.model ? ['--model', settings.model] : []),
          ...(settings.effort ? ['--effort', settings.effort] : []), '--json-schema', JSON.stringify(wire)],
        cwd: request.project, env: context.privateEnvironment, stdin: request.input,
        durationMs: request.durationMs,
      }, context, {
        input: bytes => userMessage(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
        onReady: session => {
          activeSession = session;
          if (ended) { session.end(); return; }
        },
        event: event => {
          const root = !event.parent_tool_use_id;
          const message = object(event.message);
          const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
          if (root && (event.type === 'assistant' && blocks.some(block => block.type === 'tool_use' && block.name === 'Bash')
            || event.type === 'user' && blocks.some(block => block.type === 'tool_result'))) commandEvents.push(JSON.stringify(event));
          for (const block of blocks) {
            if (event.type === 'assistant' && block.type === 'tool_use') {
              const tool = typeof block.name === 'string' ? block.name : 'tool';
              if (typeof block.id === 'string') tools.set(block.id, tool);
              observeActivity(request.live, 'tool-start', tool);
            }
            if (event.type === 'user' && block.type === 'tool_result') {
              const id = String(block.tool_use_id); observeActivity(request.live, 'tool-end', tools.get(id)); tools.delete(id);
            }
            if (event.type === 'assistant' && block.type === 'text') observeActivity(request.live, 'message');
          }
          if (event.type === 'result' && root) {
            if (event.subtype === 'success' && event.is_error === false) {
              terminal = { ending: 'delivered' }; answer = event.structured_output;
            } else { terminal = { ending: 'provider_unknown' }; answer = undefined; }
            ended = true; activeSession?.end();
            observeActivity(request.live, 'turn-end');
          }
          if (event.type === 'error' && root) { terminal = { ending: 'provider_unknown' }; answer = undefined; }
        }
      });
      if (!native.ok) return native;
      const process = native.value.process;
      let ending = terminal.ending;
      if (ending === 'delivered' && (answer === undefined || native.value.malformed)) ending = 'invalid_answer';
      // The host closed the owner after the terminal result without awaiting an exit: no exit status exists to contradict it.
      if (process.exit !== 0 && !process.closedAtTerminal && ending === 'delivered') ending = 'provider_unknown';
      return completeBackend(request, context, native.value, schema.value, generation.value, commandEvents,
        answer === undefined ? undefined : JSON.stringify(answer), ending);
    }
  };
}
