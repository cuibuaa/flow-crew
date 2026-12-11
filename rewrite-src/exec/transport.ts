import { createHash } from 'node:crypto';
import type { ActivityKind, LiveHooks } from '../contract/live.js';
import type { Ref, Result } from '../contract/brief.js';
import type { BackendReply, BackendRequest, Ending, OwnedProgram, ProcessReceipt, Journal, Usage } from '../contract/runtime.js';
import { launchInvocation, type ProcessPorts, type InvocationIO } from '../host/process.js';
import { putEvidence } from '../records/state.js';
import { usageFromBytes } from './usage.js';
import { readEvidence, validateRecordRef } from '../records/evidence.js';

/** Explicit private environment; transport never discovers authentication. */
export interface TransportContext {
  readonly journal: Journal;
  readonly process: ProcessPorts;
  readonly privateEnvironment: Readonly<Record<string, string>>;
}
/** Raw protocol and owned descendant closure. */
export interface NativeReply {
  readonly process: ProcessReceipt;
  readonly raw: readonly Ref[];
  readonly malformed: boolean;
  readonly usage: Usage;
}

/** A line is assembled once, even when a provider fragments a large event across many writes. */
export function protocolDecoder(event: (event: Record<string, unknown>) => void) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const hash = createHash('sha256');
  let parts: string[] = [], malformed = false;
  const line = (text: string) => {
    if (!text.trim()) return;
    let value: unknown;
    try { value = JSON.parse(text); } catch { malformed = true; return; }
    event(value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
  };
  const text = (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      parts.push(chunk.slice(start, end)); line(parts.join('')); parts = []; start = end + 1;
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  };
  return {
    write(bytes: Uint8Array) {
      hash.update(bytes);
      let decoded: string;
      try { decoded = decoder.decode(bytes, { stream: true }); } catch { malformed = true; return; }
      text(decoded);
    },
    finish() {
      let tail = '';
      try { tail = decoder.decode(); } catch { malformed = true; }
      text(tail);
      if (parts.length) line(parts.join('')); parts = [];
      return { malformed, sha256: hash.digest('hex') };
    }
  };
}

export interface ProviderStream extends Pick<InvocationIO, 'input' | 'onReady'> {
  readonly event: (event: Record<string, unknown>) => void;
}

/** Outcome branches and presence variants repeat fields: a description text is sent once, where it first appears. */
export function describedOnce(value: unknown, seen = new Set<string>()): unknown {
  if (Array.isArray(value)) return value.map(item => describedOnce(item, seen));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, v]) => key === 'description' && typeof v === 'string'
    ? (seen.has(v) ? [] : (seen.add(v), [[key, v]])) : [[key, describedOnce(v, seen)]]));
}

/** Activity is advisory; consumer failures cannot interrupt authoritative decoding. */
export function observeActivity(live: LiveHooks | undefined, kind: ActivityKind, tool?: string): void {
  try {
    live?.onActivity?.({ at: new Date().toISOString(), kind, ...(tool ? { tool } : {}),
      summary: kind === 'message' ? 'Assistant message' : kind === 'turn-end' ? 'Turn ended' : 'Provider tool ' + kind });
  } catch { /* The retained native stream remains authoritative. */ }
}

/** Launch the exact provider program once with its invocation context. */
export async function invokeBackend(request: BackendRequest, program: OwnedProgram, context: TransportContext, stream?: ProviderStream): Promise<Result<NativeReply>> {
  const decoder = protocolDecoder(stream?.event ?? (() => {}));
  const durationMs = request.runDeadline === undefined ? program.durationMs
    : Math.min(program.durationMs ?? Infinity, Math.max(0, request.runDeadline - performance.now()));
  const process = await launchInvocation(
    { ...program, durationMs, env: { TMPDIR: request.scratch, ...program.env } }, context.process, request.abort, { ...stream, onStdout: bytes => decoder.write(bytes) });
  if (!process.ok) return process;
  const decoded = decoder.finish();
  // Provisional observations are unauthenticated; final acceptance authenticates both retained streams.
  const stdout = await readEvidence(context.journal, process.value.stdout);
  if (!stdout.ok) return stdout;
  const stderr = await validateRecordRef(context.journal, process.value.stderr);
  if (!stderr.ok) return stderr;
  if (decoded.sha256 !== process.value.stdout.sha256)
    return { ok: false, kind: 'conflict', detail: 'Observed provider stream differs from retained evidence' };
  return { ok: true, value: { process: process.value, raw: [process.value.stdout, process.value.stderr], malformed: decoded.malformed,
    usage: usageFromBytes(request.role.backend, [process.value.stdout], [stdout]) } };
}

/** A stream with no terminal event: an author that had produced a message or tool call ran and left no final answer; otherwise the
 * provider never ran it. */
export const unterminated = (acted: boolean): Ending => acted ? 'invalid_answer' : 'provider_unknown';

/** Provider grammar has already selected its terminal result; storage and receipt assembly are shared. */
export async function completeBackend(request: BackendRequest, context: TransportContext, native: NativeReply,
  schema: Ref, generationSchema: Ref, answer: string | undefined, ending: Ending): Promise<Result<BackendReply>> {
  const process = native.process;
  let answerBytes: Ref | undefined;
  if (answer !== undefined) {
    const saved = await putEvidence(context.journal, new TextEncoder().encode(answer));
    if (!saved.ok) return saved; answerBytes = saved.value;
  }
  if (process.state === 'closure_unknown') ending = 'closure_unknown';
  else if (request.abort.aborted) ending = 'cancelled';
  else if (process.terminationCause === 'duration') ending = 'time_box';
  const raw = await putEvidence(context.journal, new TextEncoder().encode(JSON.stringify({
    attempt: request.attempt, role: request.role, input: request.input, instruction: request.instruction, schema, generationSchema,
    settings: request.preferences, process, raw: native.raw, answerBytes,
  })));
  return raw.ok ? { ok: true, value: { raw: raw.value, exit: process.exit, signal: process.signal, ending, answerBytes,
    closure: process.state === 'closure_unknown' ? 'unknown' : 'dead', usage: native.usage } } : raw;
}
