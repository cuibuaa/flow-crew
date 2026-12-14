// One notification interface for every destination: the session a run is bound to (the requester prefix, `claude:` or `codex:`, selects how it is
// reached) and the operator's notification command. Outcomes live in one per-run directory beside status.json, in one format, and every reader
// overlays them through `withDelivery`. A new frontend adds one entry to `frontends` (and, if it is pushed, a `send`): no command, directory or status field.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseRunStatusFile, reportable, wakeIdentity, statusLabel, activityDetails, asked, advisoryLines, advisoryList, reviewLine, sessionRequester, validDelivery } from '../contract/status.mjs';
import { elapsed } from '../contract/progress.mjs';
import { observeStatus, sqlite } from './identity.mjs';
/** @typedef {import('../contract/runtime.js').RunStatusFile} RunStatusFile */
/** @typedef {{result: 'accepted' | 'failed' | 'timeout' | 'unconfirmed', detail: string, exit?: number | null}} Outcome */
/** @typedef {{timeoutMs: number, env: NodeJS.ProcessEnv}} Limits */
/** @typedef {{field: 'delivery' | 'channel', suffix: string, wait: string, session?: (environment: Readonly<Record<string, string | undefined>>) => string | undefined, send?: (status: RunStatusFile, limits: Limits) => Promise<Outcome>}} Transport */

/** Runs one delivery program: exit 0 is acceptance, never a read receipt.
 * @param {readonly string[]} argv @param {string | undefined} input @param {Limits} limits @param {(code: number | null, stderr: string) => string | undefined} [explain] @returns {Promise<Outcome>} */
function deliver([program, ...args], input, { timeoutMs, env }, explain) {
  return new Promise(resolve => {
    // Its own process group, so the time limit can end descendants that keep the output pipe open.
    const child = spawn(program, args, { env, detached: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '', done = false;
    /** @param {Outcome} outcome */
    const settle = outcome => { if (done) return; done = true; clearTimeout(timer); child.stderr.destroy(); resolve(outcome); };
    const finish = () => settle(child.exitCode === 0 ? { result: 'accepted', exit: 0, detail: `accepted by ${program} (not a read receipt)` }
      : { result: 'failed', exit: child.exitCode, detail: explain?.(child.exitCode, stderr) ?? (child.exitCode === null ? `${program} was stopped by a signal`
        : stderr.split('\n').find(line => line.trim()) ?? `${program} exited with ${child.exitCode}`) });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(0, 4096); }).on('error', () => undefined);
    child.stdin.on('error', () => undefined).end(input); // a program that does not read its input is judged by its exit code
    const timer = setTimeout(() => {
      if (child.exitCode !== null) return finish();
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      settle({ result: 'timeout', exit: null, detail: `${program} did not exit within ${timeoutMs} ms and was stopped` });
    }, timeoutMs);
    child.once('error', error => settle({ result: 'failed', exit: null, detail: /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT'
      ? `${program} was not found on PATH in the environment that ran the FlowCrew command` : error.message }));
    child.once('exit', () => setTimeout(finish, 250)); // a short grace for stderr; a descendant holding the pipe cannot extend it
    child.once('close', finish);
  });
}
/** @param {number | null} code @param {string} stderr */
const codexFailure = (code, stderr) => code === 127 && /node/.test(stderr) ? 'node was not found on PATH (codex needs it)'
  : /no rollout found/.test(stderr) ? 'Codex does not hold the bound session in the Codex home it used (unknown thread, or CODEX_HOME names a different home)' : undefined;

/** @param {string} text */
const quote = text => /^[\w./:@%+=-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
/** @param {RunStatusFile} status */
const sessionId = status => quote(status.requester?.slice(status.requester.indexOf(':') + 1) ?? '');
/** Per frontend: how a message is carried (`send`, and the session its environment must name) and how its session is opened again.
 * Claude has no sender: its hook claims transitions itself and records what it observes.
 * @type {Record<string, Pick<Transport, 'wait' | 'session' | 'send'> & {reopen: (status: RunStatusFile, session: {folder?: string, remote?: string}) => NonNullable<RunStatusFile['reopen']>}>} */
const frontends = {
  claude: { wait: 'no report claimed by the Claude session hook for this state (hook not installed or not run yet)',
    reopen: (status, { folder, remote }) => ({ ...(remote ? { remote: `https://claude.ai/code/${encodeURIComponent(remote)}` } : {}),
      command: `${folder ? `cd ${quote(folder)} && ` : ''}claude --resume ${sessionId(status)}` }) },
  codex: { wait: 'no send recorded for this state: not sent yet, or no sender (start or resume ran outside the bound Codex session, or the sender stopped)',
    session: environment => sessionRequester('codex', environment.CODEX_SESSION_ID),
    send: (status, limits) => deliver(['codex', 'queue', '--thread', status.requester?.slice(6) ?? '', '--message', message(status)], undefined, limits, codexFailure),
    reopen: status => ({ command: `codex resume ${sessionId(status)}` }) }
};
/** @param {string | undefined} requester */
const frontend = requester => frontends[requester?.slice(0, requester.indexOf(':')) ?? ''];
/** The facts about a run's session and its notification command, kept beside its outcomes. @param {string} directory @param {'.session' | '.channel'} name */
const factPath = (directory, name) => join(directory, 'session-push', name);
/** Every destination of one run. @param {string} directory @param {string | undefined} requester @returns {Transport[]} */
const transports = (directory, requester) => {
  const argv = readJson(factPath(directory, '.channel'));
  return [...(frontend(requester) ? [{ ...frontend(requester), field: /** @type {const} */ ('delivery'), suffix: '' }] : []),
    ...(argv ? [{ field: /** @type {const} */ ('channel'), suffix: '-channel', wait: 'no run of the notification command recorded for this state: not run yet, or its sender stopped',
      send: (/** @type {RunStatusFile} */ status, /** @type {Limits} */ limits) => deliver(argv, JSON.stringify(event(withDelivery(status, directory))) + '\n', limits) }] : [])];
};
/** True when a command that changes this run must launch a sender for it. @param {string} directory @param {string | undefined} requester */
export const pushes = (directory, requester) => transports(directory, requester).some(transport => transport.send);

/** The one message to a bound session: facts only; the fc-ship skill owns what to do with them. @param {RunStatusFile} status */
export function message(status) {
  const { usage } = status, why = status.status === 'complete' ? [] : [status.preparationReason, status.attention?.detail.split('\n', 1)[0], activityDetails(status)].filter(Boolean);
  const spent = elapsed(status, Date.now());
  return [`FlowCrew ${status.run}: ${statusLabel(status)}${status.stopReason ? ` (${status.stopReason})` : ''}. Automatic message, not from the user: follow "Wrap up" in the fc-ship skill.`,
    status.title && `title: ${status.title}`, status.sourceProject && `project: ${status.sourceProject}`, why.length && `why: ${why.join('; ')}`,
    status.deliveryPaths && `patch: ${status.deliveryPaths.patch}`,
    status.deliveryPaths?.reviews && `reviews: ${status.deliveryPaths.reviews}`,
    status.checks && `check: ${status.checks.map(({ id, exit }) => exit === null ? `${id} no exit code` : `${id} exit ${exit}`).join(', ')}`,
    reviewLine(status) && `review: ${reviewLine(status)}`,
    advisoryLines(status).length && advisoryList(status),
    spent && `elapsed: ${spent}`, usage.input !== undefined && `tokens: ${usage.input} in${usage.cached === undefined ? '' : ` (${usage.cached} cached)`}, ${usage.output ?? 'unknown'} out`].filter(Boolean).join('\n');
}
/** What the notification command reads on stdin. @param {RunStatusFile} status */
const event = status => ({ run: status.run, title: status.title ?? status.run, project: status.sourceProject, state: statusLabel(status), asked: asked(status),
  patch: status.deliveryPaths?.patch, check: status.delivery?.check, checks: status.checks, review: reviewLine(status) || undefined, reopen: status.reopen });

/** @param {string} directory @param {RunStatusFile} status @param {string} suffix */
const recordPath = (directory, status, suffix) => join(directory, 'session-push', createHash('sha256').update(JSON.stringify(wakeIdentity(status))).digest('hex') + suffix);
/** @param {string} path @returns {any} */
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; } };
/** Complete bytes or nothing: a claim links a finished file (so it is never half written), an outcome renames over it. @param {string} path @param {unknown} value @param {boolean} exclusive */
function write(path, value, exclusive) {
  mkdirSync(join(path, '..'), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value) + '\n', { mode: 0o600 });
  try { if (exclusive) linkSync(temporary, path); else renameSync(temporary, path); return true; }
  catch (error) { if (exclusive && /** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') return false; throw error; }
  finally { try { unlinkSync(temporary); } catch { /* renamed away */ } }
}
/** The one writer of session outcomes, for every frontend. @param {string} directory @param {RunStatusFile} status @param {Outcome} outcome */
export function recordDelivery(directory, status, outcome) {
  write(recordPath(directory, status, ''), { ...outcome, state: statusLabel(status), at: new Date().toISOString() }, false);
}
/** Setup records the notification command with the run, where land keeps it. @param {string} directory @param {readonly string[]} argv */
export const recordChannel = (directory, argv) => { write(factPath(directory, '.channel'), argv, false); };
/** The Claude hook records where its session was started and its current Remote Control id.
 * @param {string} directory @param {{folder?: string, remote?: string}} session */
export function recordSession(directory, session) {
  const path = factPath(directory, '.session');
  if (JSON.stringify(readJson(path)) !== JSON.stringify(session)) write(path, session, false);
}

/** The one reader behind `flowcrew status` and the monitor. A transition a destination is owed without a record reads `unconfirmed`; otherwise its
 * latest recorded outcome stays visible, including after the observed state becomes interrupted or unknown.
 * @param {RunStatusFile} status @param {string} directory @returns {RunStatusFile} */
export function withDelivery(status, directory) {
  const outcomes = transports(directory, status.requester).map(({ field, suffix, wait }) => {
    const own = readJson(recordPath(directory, status, suffix));
    if (validDelivery(own)) return [field, own];
    if (reportable(status)) return [field, { result: 'unconfirmed', state: statusLabel(status), detail: wait }];
    /** @type {string[]} */ let names = []; try { names = readdirSync(join(directory, 'session-push')).filter(name => /^[0-9a-f]{64}/.test(name) && name.slice(64) === suffix); } catch { /* none yet */ }
    return [field, names.map(name => readJson(join(directory, 'session-push', name))).filter(validDelivery).sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1)];
  }).filter(([, outcome]) => outcome);
  return { ...status, ...(frontend(status.requester) ? { reopen: frontend(status.requester).reopen(status, readJson(factPath(directory, '.session')) ?? {}) } : {}),
    notification: { ...status.notification, ...Object.fromEntries(outcomes) } };
}

/** The sender for one run: for each destination this environment can reach, sends each owed transition once and returns when the run has stopped.
 * @param {string} directory @param {Readonly<Record<string, string | undefined>>} environment @param {{pause?: () => Promise<unknown>, timeoutMs?: number}} [options]
 * @returns {Promise<'done' | 'busy' | 'not-bound'>} */
export async function notify(directory, environment, { pause = () => sleep(2000), timeoutMs = 30000 } = {}) {
  const read = async () => { const parsed = parseRunStatusFile(readJson(join(directory, 'status.json'))); return parsed.ok ? observeStatus(parsed.value) : undefined; };
  const requester = (await read())?.requester;
  const reached = transports(directory, requester).filter(({ send, session }) => send && (!session || session(environment) === requester));
  if (!reached.length) return 'not-bound';
  const ends = await Promise.all(reached.map(async ({ suffix, send }) => {
    /** The snapshot while there is something to send or to wait for. */
    const open = async () => {
      const status = await read();
      return status && (['running', 'pending'].includes(status.status) || status.deliveryPending || reportable(status) && !existsSync(recordPath(directory, status, suffix))) ? status : undefined;
    };
    // Looks again after each release: a sender turned away while this one held the lock relies on it.
    while (await open()) {
      mkdirSync(join(directory, 'session-push'), { recursive: true });
      // One sender per run and destination: the lock is released by the OS on death.
      const lock = new (sqlite().DatabaseSync)(join(directory, 'session-push', `.sender${suffix}`));
      try { lock.exec('BEGIN EXCLUSIVE'); } catch { lock.close(); return 'busy'; }
      try {
        for (let status = await open(); status; status = await open()) {
          const path = recordPath(directory, status, suffix), state = statusLabel(status);
          if (reportable(status) && write(path, { result: 'unconfirmed', state, detail: `send started ${new Date().toISOString()}; no outcome recorded` }, true))
            write(path, { .../** @type {Outcome} */ (await send?.(status, { timeoutMs, env: environment })), state, at: new Date().toISOString() }, false);
          else await pause();
        }
      } finally { lock.close(); }
    }
    return 'done';
  }));
  return ends.includes('done') ? 'done' : 'busy';
}
