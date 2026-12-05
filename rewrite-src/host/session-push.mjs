// One session-notification interface for every frontend. The requester prefix (`claude:` or `codex:`) is the only thing that selects how a
// message is carried; outcomes live in one per-run directory beside status.json, in one format, and every reader overlays them through `withDelivery`.
// A new frontend adds one entry to `frontends` (and, if it is pushed, a `send`): no command, directory or status field.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseRunStatusFile, reportable, wakeIdentity, statusLabel, activityNotices, commandLimit, advisoryLines, sessionRequester, validDelivery } from '../contract/status.mjs';
import { observeStatus } from './identity.mjs';
/** @typedef {import('../contract/runtime.js').RunStatusFile} RunStatusFile */
/** @typedef {{result: 'accepted' | 'failed' | 'timeout' | 'unconfirmed', detail: string, exit?: number | null}} Outcome */

/** Codex: `codex queue` accepts a message for a session; exit 0 is acceptance, never a read receipt. Controller loss, cancel and setup refusal are shown, not pushed.
 * @param {string} thread @param {string} text @param {number} timeoutMs @param {NodeJS.ProcessEnv} env @returns {Promise<Outcome>} */
function queue(thread, text, timeoutMs, env) {
  return new Promise(resolve => {
    // Its own process group, so the time limit can end descendants that keep the output pipe open.
    const child = spawn('codex', ['queue', '--thread', thread, '--message', text], { env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '', done = false;
    /** @param {Outcome} outcome */
    const settle = outcome => { if (done) return; done = true; clearTimeout(timer); child.stderr.destroy(); resolve(outcome); };
    const finish = () => settle(child.exitCode === 0 ? { result: 'accepted', exit: 0, detail: 'accepted by Codex (not a read receipt)' } : failure(child.exitCode, stderr));
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(0, 4096); }).on('error', () => undefined);
    const timer = setTimeout(() => {
      if (child.exitCode !== null) return finish();
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      settle({ result: 'timeout', exit: null, detail: `codex queue did not exit within ${timeoutMs} ms and was stopped` });
    }, timeoutMs);
    child.once('error', error => settle({ result: 'failed', exit: null, detail: /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT'
      ? 'codex was not found on PATH in the environment that started the run' : error.message }));
    child.once('exit', () => setTimeout(finish, 250)); // a short grace for stderr; a descendant holding the pipe cannot extend it
    child.once('close', finish);
  });
}
/** @param {number | null} code @param {string} stderr @returns {Outcome} */
const failure = (code, stderr) => ({ result: 'failed', exit: code, detail: code === null ? 'codex queue was stopped by a signal'
  : code === 127 ? /node/.test(stderr) ? 'node was not found on PATH (codex needs it)' : 'codex was not found on PATH in the environment that started the run'
  : /no rollout found/.test(stderr) ? 'Codex does not hold the bound session in the Codex home it used (unknown thread, or CODEX_HOME names a different home)'
  : stderr.split('\n').find(line => line.trim()) ?? `codex queue exited with ${code}` });

/** Per frontend: how a message is carried (`send`, the session the environment must name) and which transitions are not carried (`skip`).
 * Claude has no sender: its hook claims transitions itself and records what it observes. @type {Record<string, {wait: string, skip?: readonly string[], session?: (environment: Readonly<Record<string, string | undefined>>) => string | undefined, send?: typeof queue}>} */
const frontends = {
  claude: { wait: 'no report claimed by the Claude session hook for this state (hook not installed or not run yet)' },
  codex: { wait: 'no send recorded for this state: not sent yet, or no sender (start or resume ran outside the bound Codex session, or the sender stopped)',
    skip: ['interrupted', 'unknown', 'cancelled', 'refused'], session: environment => sessionRequester('codex', environment.CODEX_SESSION_ID), send: queue }
};
/** @param {RunStatusFile} status */
const frontend = status => frontends[status.requester?.slice(0, status.requester.indexOf(':')) ?? ''];
/** Whether a transport owes this snapshot a message. @param {RunStatusFile} status */
const due = status => reportable(status) && !frontend(status)?.skip?.includes(status.status) && !(frontend(status)?.skip && status.interruption);
/** True when the requester is carried by a sender that start and resume must launch. @param {string | undefined} requester */
export const pushes = requester => !!frontends[requester?.slice(0, requester.indexOf(':')) ?? '']?.send;

/** @param {RunStatusFile} status */
const message = status => `[FlowCrew] Run ${status.run}: ${statusLabel(status)}${commandLimit(status) ? ' (a command passed its time limit)'
  : activityNotices(status).length ? ' (no observed progress for 10 min)' : ''}. Automatic notification queued by FlowCrew for the session that started this run; it is not from the user. `
  + (advisoryLines(status).length ? `To check before accepting: ${advisoryLines(status).join('; ')}. ` : '')
  + `Information only: no action is requested. Do not run commands, edit files, resume, cancel or land anything; at most reply with one short line. Details: flowcrew status ${status.run}`;

/** @param {string} directory @param {RunStatusFile} status */
const recordPath = (directory, status) => join(directory, 'session-push', createHash('sha256').update(JSON.stringify(wakeIdentity(status))).digest('hex'));
/** @param {string} path @returns {any} */
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; } };
/** Complete bytes or nothing: a claim links a finished file (so it is never half written), an outcome renames over it. @param {string} path @param {unknown} value @param {boolean} exclusive */
function write(path, value, exclusive) {
  mkdirSync(join(path, '..'), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value) + '\n');
  try { if (exclusive) linkSync(temporary, path); else renameSync(temporary, path); return true; }
  catch (error) { if (exclusive && /** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') return false; throw error; }
  finally { try { unlinkSync(temporary); } catch { /* renamed away */ } }
}
/** The one writer of outcomes, for every frontend. @param {string} directory @param {RunStatusFile} status @param {Outcome} outcome */
export function recordDelivery(directory, status, outcome) {
  write(recordPath(directory, status), { ...outcome, state: statusLabel(status), at: new Date().toISOString() }, false);
}

/** The one reader behind `flowcrew status` and the monitor. A transition the frontend owes without a record reads `unconfirmed`; otherwise the
 * latest recorded outcome stays visible, including after the observed state becomes interrupted or unknown.
 * @param {RunStatusFile} status @param {string} directory @returns {RunStatusFile} */
export function withDelivery(status, directory) {
  if (!frontend(status)) return status;
  const own = readJson(recordPath(directory, status));
  /** @type {any} */
  let delivery = validDelivery(own) ? own : due(status) ? { result: 'unconfirmed', state: statusLabel(status), detail: frontend(status)?.wait } : undefined;
  if (!delivery) {
    /** @type {string[]} */ let names = []; try { names = readdirSync(join(directory, 'session-push')).filter(name => /^[0-9a-f]{64}$/.test(name)); } catch { /* none yet */ }
    delivery = names.map(name => readJson(join(directory, 'session-push', name))).filter(validDelivery).sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1);
  }
  return delivery ? { ...status, notification: { ...status.notification, delivery } } : status;
}

/** The sender for one run: sends each owed transition once, from the environment of the session that started or resumed the run, and returns when the run
 * is no longer running. One sender per run: a held exclusive lock (released by the OS on death) turns every other start or resume away.
 * shortcut: a resume landing in the milliseconds between this sender's last check and its exit is left unwatched (its states read `unconfirmed`), upgrade by letting a second sender wait for the lock.
 * @param {string} directory @param {Readonly<Record<string, string | undefined>>} environment @param {{pause?: () => Promise<unknown>, timeoutMs?: number}} [options]
 * @returns {Promise<'done' | 'busy' | 'not-bound'>} */
export async function notify(directory, environment, { pause = () => sleep(2000), timeoutMs = 30000 } = {}) {
  const read = async () => { const parsed = parseRunStatusFile(readJson(join(directory, 'status.json'))); return parsed.ok ? observeStatus(parsed.value) : undefined; };
  const first = await read(), transport = first && frontend(first);
  if (!first?.requester || !transport?.send || transport.session?.(environment) !== first.requester) return 'not-bound';
  const requester = first.requester;
  mkdirSync(join(directory, 'session-push'), { recursive: true });
  const { DatabaseSync } = await import('node:sqlite'); // loaded here: the hook bundle must not print the module's warning
  const lock = new DatabaseSync(join(directory, 'session-push', '.sender'));
  try { lock.exec('BEGIN EXCLUSIVE'); } catch { lock.close(); return 'busy'; }
  try {
    for (;;) {
      const status = await read();
      if (status && due(status)) {
        const path = recordPath(directory, status), state = statusLabel(status);
        if (write(path, { result: 'unconfirmed', state, detail: `send started ${new Date().toISOString()}; no outcome recorded` }, true)) {
          write(path, { ...await transport.send(requester.slice(requester.indexOf(':') + 1), message(status), timeoutMs, environment), state, at: new Date().toISOString() }, false);
          continue; // look again before deciding to stop: a resume or a new transition may have come during the send
        }
      }
      if (!status || !['running', 'pending'].includes(status.status)) return 'done';
      await pause();
    }
  } finally { lock.close(); }
}
