import {observeStatus} from '../../rewrite-src/host/identity.mjs';
// Standalone Claude Code hook. Its configuration file is the optional second argument, otherwise
// flowcrew-session.json in Claude's configuration directory. It declares
// exactly { storeRoots: [nonempty unique absolute paths], tasksRoot: absolute path to Claude's tasks }.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync, openSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

/** @typedef {import('../../rewrite-src/contract/runtime.js').RunStatusFile} RunStatusFile */
/** @typedef {{storeRoots: string[], tasksRoot: string}} Config */
/** @typedef {{storeRoot: string, run: string, id: string, created: boolean, closed: boolean, reported?: string}} Slot */
/** @typedef {{key: string, storeRoot?: string, run: string, status?: RunStatusFile, unavailable?: string, closed: boolean}} Observation */

import { parseRunStatusFile, parsePublicRunStatus, statusLabel, activityDetails, consumerDisposition, claudeRequester, reportable, wakeIdentity, advisoryLines, advisoryList, reviewLine } from '../../rewrite-src/contract/status.mjs';
import { progressLine } from '../../rewrite-src/contract/progress.mjs';
import { message, recordDelivery, recordSession, withDelivery } from '../../rewrite-src/host/session-push.mjs';
/** @param {unknown} value */
export const valid = value => parsePublicRunStatus(value).ok;
/** @param {any} value */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {any} value @param {string[]} required @param {string[]} optional */
const fields = (value, required, optional = []) => object(value)
  && required.every(key => Object.hasOwn(value, key))
  && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
/** @param {any} value @param {RegExp} pattern */
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
/** @param {any} value */
const id = value => matches(value, /^[A-Za-z][A-Za-z0-9_-]*$/);
/** @param {any} value */
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** @param {import('node:fs').PathOrFileDescriptor | URL} path @returns {any} */
function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') return undefined; throw error; }
}

// Publish complete, durable bytes. Task publications retain their inode BEFORE
// rename, so recovery and concurrent writers need no post-publication confirmation.
/** @param {string} path @param {string} root @param {string} taskId */
function publication(path, root, taskId) {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return join(root, 'created', `${taskId}-${dev}-${ino}`);
  } catch (error) {
    if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** @param {string} path @param {any} value @param {boolean} exclusive @param {string} [owner] */
function publish(path, value, exclusive = false, owner) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const previous = owner && publication(path, owner, value.id);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); }
    finally { closeSync(fd); }
    if (owner) {
      durableDirectory(join(owner, 'created'));
      install(temporary, /** @type {string} */ (publication(temporary, owner, value.id)));
    }
    if (exclusive) linkSync(temporary, path); else renameSync(temporary, path);
    const parent = openSync(dirname(path), 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
    // The new proof and task name are durable before retiring the old proof.
    // A crash before retirement retains both; after it, the new inode is proven.
    if (previous) {
      try { unlinkSync(previous); }
      catch (error) { if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ENOENT') throw error; }
      const proofs = openSync(dirname(previous), 'r');
      try { fsyncSync(proofs); } finally { closeSync(proofs); }
    }
  } catch (error) {
    if (exclusive && (/** @type {NodeJS.ErrnoException} */ (error)).code === 'EEXIST') return false;
    throw error;
  } finally {
    try { unlinkSync(temporary); } catch { /* A leftover temporary file carries no task/state authority. */ }
  }
  return true;
}

/** @param {string} directory */
function entries(directory) {
  try { return readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if ((/** @type {NodeJS.ErrnoException} */ (error)).code === 'ENOENT') return []; throw error; }
}

/** The one progress line: elapsed time and stage. @param {RunStatusFile} status @param {number} now */
const progress = (status, now) => progressLine(status.run, status, now);
/** Plain words only: no cursor, publication time, raw counters or provider tool events. What to check before accepting follows, one item to a line. @param {RunStatusFile} status @param {number} now */
const details = (status, now) => [[
  `${statusLabel(status)}${status.preparationReason ? `: ${status.preparationReason}` : ''}${status.stopReason === null ? '' : ` (${status.stopReason})`}`,
  `stage ${status.focus === null ? 'none' : status.focus === status.currentStage ? status.step.stageLabel ?? status.focus : status.focus}`,
  status.step.label ? `now ${status.step.label}` : '',
  progress(status, now),
  status.delivery ? `delivery check ${status.delivery.check}` : '',
  reviewLine(status) ? `review: ${reviewLine(status)}` : '',
  status.usage.state === 'unknown' ? '' : `usage ${status.usage.state}`,
  status.attention ? `attention: ${status.attention.detail}` : '',
  activityDetails(status)].filter(Boolean).join('; '), ...(advisoryLines(status).length ? [advisoryList(status)] : [])].join('\n');

/** @param {Observation} observation */
const transition = ({ key, status }) => status ? JSON.stringify([key, ...wakeIdentity(status)]) : '';

// A pure step; folding these steps over an observed sequence is the Wake policy.
/** @param {readonly Observation[]} observed @param {Readonly<Record<string, Slot>>} runs */
export function decideWake(observed, runs) {
  const reports = observed.filter(item => item.status && reportable(item.status) && runs[item.key]?.reported !== transition(item));
  const kind = reports.length ? 'report' : observed.some(item => item.status ? consumerDisposition(item.status).task !== 'completed' : !item.closed) ? 'wait' : 'done';
  const next = { ...runs };
  for (const item of reports) next[item.key] = { ...runs[item.key], reported: transition(item) };
  return { kind, reports, runs: next };
}

// Immutable reservations and per-run slots replace the session read/modify/write.
// The closed marker is immutable; it never allocates IDs or claims wakes.
/** @param {string} path */
const priorEntry = path => { try { return read(path); } catch { return null; } };
/** @param {string} left @param {string} right */
function sameFile(left, right) {
  try { const a = statSync(left), b = statSync(right); return a.dev === b.dev && a.ino === b.ino; }
  catch { return false; }
}
/** @param {string} path */
function durableDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const fd = openSync(dirname(path), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
/** @param {string} source @param {string} target */
function install(source, target) {
  try { linkSync(source, target); }
  catch (error) { if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'EEXIST') throw error; }
  const fd = openSync(dirname(target), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** @param {Config} config @param {string} session @param {number} now */
async function sync(config, session, now) {
  const owner = `claude:${session}`, directory = join(config.tasksRoot, session);
  const records = join(directory, '.flowcrew-state'), reservations = join(records, 'ids');
  durableDirectory(reservations);
  /** @type {Map<string, {storeRoot: string, run: string, status?: RunStatusFile, unavailable?: string, withdrawn?: boolean}>} */
  const sources = new Map();
  for (const file of entries(records)) {
    if (!file.isDirectory() || file.name === 'ids') continue;
    const identity = read(join(records, file.name, 'slot-0'));
    if (!identity) continue; // An unlinked reservation establishes no run ownership.
    if (digest([identity.storeRoot, identity.run]) !== file.name) throw new Error('Invalid FlowCrew run identity');
    sources.set(file.name, identity);
  }
  for (const storeRoot of config.storeRoots) for (const run of entries(join(storeRoot, 'runs'))) {
    if (!run.isDirectory() || !id(run.name)) continue;
    const key = digest([storeRoot, run.name]);
    let status;
    try { status = read(join(storeRoot, 'runs', run.name, 'status.json')); } catch { /* unavailable */ }
    const parsed = parseRunStatusFile(status);
    const supported = parsed.ok && parsed.value.run === run.name;
    if (status?.requester === owner) sources.set(key, { storeRoot, run: run.name, status: supported && parsed.ok ? await observeStatus(parsed.value) : undefined, ...(!parsed.ok && parsed.kind === 'unavailable' ? {unavailable:parsed.detail} : {}) });
    else if (supported && sources.has(key)) sources.set(key, { storeRoot, run: run.name, withdrawn: true });
  }
  /** @type {Observation[]} */
  const observed = [];
  /** @type {Record<string, Slot>} */
  const runs = {};
  for (const [key, source] of sources) {
    const { storeRoot, run, status } = source, root = join(records, key);
    durableDirectory(root);
    const closed = read(join(root, 'closed')) === true;
    const text = status ? details(status, now) : `unavailable; ${source.unavailable ?? 'status.json missing, invalid or unreadable'}`;
    /** @param {string} taskId */
    const entry = taskId => ({ id: taskId, subject: `FlowCrew ${run}`, description: text, activeForm: `FlowCrew ${run}: ${text.split('\n', 1)[0]}`,
      status: !status ? 'in_progress' : consumerDisposition(status).task,
      blocks: [], blockedBy: [] });
    const generations = entries(root).filter(file => /^slot-[0-9]+$/.test(file.name)).map(file => Number(file.name.slice(5)));
    let generation = generations.length ? Math.max(...generations) : 0;
    for (;;) {
      const slotPath = join(root, `slot-${generation}`);
      /** @type {Slot | undefined} */
      let slot = read(slotPath);
      if (!slot) {
        if (source.withdrawn) break;
        // The exclusive reservation contains the complete initial entry. A crash
        // before the slot is linked wastes an ID, never another process's task.
        let number = 1;
        for (;;) {
          const taskId = `flowcrew-${number++}`;
          if (entries(directory).some(file => file.name === `${taskId}.json`)) continue;
          if (!publish(join(reservations, taskId), entry(taskId), true)) continue;
          publish(slotPath, { storeRoot, run, id: taskId, created: false, closed }, true);
          slot = read(slotPath); break; // Another process may have won this slot.
        }
      }
      if (!slot) throw new Error('Missing FlowCrew slot');
      const path = join(directory, `${slot.id}.json`), reserved = join(reservations, slot.id);
      const withdrawn = join(root, `withdrawn-${slot.id}`);
      if (read(withdrawn)) { if (source.withdrawn || !status) break; generation++; continue; }
      let before = priorEntry(path);
      // One owner for updates and withdrawal: ID plus a retained inode, never
      // editable task text. Retaining the link also prevents inode reuse.
      const owns = () => {
        if (before?.id !== slot.id) return false;
        if (sameFile(path, reserved)) return true;
        const proof = publication(path, root, slot.id);
        return Boolean(proof && sameFile(path, proof)); // A vanished entry has no owner.
      };
      if (source.withdrawn) {
        if (owns()) { try { unlinkSync(path); } catch (error) { if ((/** @type {NodeJS.ErrnoException} */ (error)).code !== 'ENOENT') throw error; } }
        publish(withdrawn, true, true); break;
      }
      if (before !== undefined && !owns()) { generation++; continue; }
      if (before === undefined) {
        install(reserved, path);
        if (!sameFile(path, reserved)) { generation++; continue; }
        before = priorEntry(path);
      }
      if (!status && closed) {
        if (before?.status !== 'completed') publish(path, { ...before, status: 'completed' }, false, root);
        observed.push({ key, run, closed }); runs[key] = { ...slot, closed }; break;
      }
      const next = { ...before, ...entry(slot.id), blocks: before?.blocks ?? [], blockedBy: before?.blockedBy ?? [] };
      if (JSON.stringify(before) !== JSON.stringify(next)) publish(path, next, false, root);
      const isClosed = closed || Boolean(status && consumerDisposition(status).task === 'completed');
      if (isClosed) publish(join(root, 'closed'), true, true);
      observed.push({ key, storeRoot, run, status, unavailable:source.unavailable, closed: isClosed }); runs[key] = { ...slot, created: true, closed: isClosed };
      break;
    }
  }
  return { observed, runs };
}

/** @param {readonly Observation[]} observed @param {number} [now] */
export function statusLine(observed, now = Date.now()) {
  const active = observed.filter(({ status, closed }) => status ? consumerDisposition(status).task !== 'completed' : !closed);
  return active.length ? `FlowCrew: ${active.map(({ run, status, unavailable }) => `${status ? `${progress(status, now)}${status.status === 'running' && status.step.label ? ` · now ${status.step.label}` : ''}` : `${run} unavailable${unavailable ? `; ${unavailable}` : ''}`}`).join(' | ')}\n` : '';
}

// Each transition has its own immutable claim. Filesystem exclusivity decides
// the winner across Stop/statusline/Wake/SessionStart without a session lock.
/** @param {Config} config @param {string} session @param {string} event @param {number} [now] */
export async function observe(config, session, event, now = Date.now()) {
  const { observed, runs } = await sync(config, session, now);
  const claims = join(config.tasksRoot, session, '.flowcrew-wakes');
  durableDirectory(claims);
  for (const item of observed) if (read(join(claims, digest(transition(item))))) runs[item.key].reported = transition(item);
  const decision = decideWake(observed, runs);
  if (event === 'Wake') {
    const reports = [];
    for (const item of decision.reports) {
      if (publish(join(claims, digest(transition(item))), true, true)) {
        reports.push(item);
        // What the Claude side observes: the claimed report is returned to the session. Best effort; the claim above is unchanged.
        try { recordDelivery(join(/** @type {string} */ (item.storeRoot), 'runs', item.run), /** @type {RunStatusFile} */ (item.status),
          { result: 'accepted', detail: 'claimed by the Claude session hook and returned to the session (not a read receipt)' }); } catch { /* the report still goes out */ }
      }
    }
    decision.reports = reports;
    // Arrival order: several runs can end while no waiter is looking.
    const arrived = (/** @type {Observation} */ { status }) => Date.parse(status?.endedAt ?? status?.lastActivityAt ?? '') || 0;
    reports.sort((a, b) => arrived(a) - arrived(b));
    decision.kind = reports.length ? 'report' : decideWake(observed, decision.runs).kind;
  }
  return { ...decision, observed, line: statusLine(observed, now) };
}

/** @param {Config} config @param {string} session @param {() => Promise<unknown>} pause */
export async function waitForWake(config, session, pause = () => sleep(1000)) {
  const directory = join(config.tasksRoot, session);
  durableDirectory(directory);
  const owner = join(directory, '.flowcrew-wake-owner'), token = randomUUID();
  // Atomic rename hands polling authority to this invocation, even after a crash.
  // Retain the marker: checking then unlinking could delete a newer owner's file.
  publish(owner, token);
  const isCurrent = () => read(owner) === token;
  while (isCurrent()) {
    const snapshot = await observe(config, session, 'Wake');
    // A claimed report must be returned even if ownership changes afterwards.
    if (snapshot.kind !== 'wait') return {
      code: snapshot.kind === 'report' ? 2 : 0,
      stderr: snapshot.reports.map(({ status }) => `${message(/** @type {RunStatusFile} */ (status))}\n`).join('\n'),
    };
    await pause(); // Cadence only; never an age, duration or deadline verdict.
  }
  return { code: 0, stderr: '' };
}

/** Runs of this project that another session launched and that are not landed or need the user: a notice for a new session.
 * @param {Config} config @param {string} session @param {string} folder */
async function othersRuns(config, session, folder) {
  const lines = [];
  for (const storeRoot of config.storeRoots) for (const run of entries(join(storeRoot, 'runs'))) {
    const directory = join(storeRoot, 'runs', run.name);
    let parsed;
    try { parsed = parseRunStatusFile(read(join(directory, 'status.json'))); } catch { continue; /* unavailable */ }
    if (!parsed.ok || !parsed.value.requester || parsed.value.requester === `claude:${session}`
      || !parsed.value.sourceProject || !`${folder}/`.startsWith(`${parsed.value.sourceProject}/`)) continue;
    const status = withDelivery(await observeStatus(parsed.value), directory);
    if (reportable(status)) lines.push(`${status.run} "${status.title ?? ''}": ${statusLabel(status)}; reopen its session: ${status.reopen?.remote ?? status.reopen?.command ?? status.requester}\n`);
  }
  return lines.length ? `FlowCrew runs of this project that another session launched. Tell the user; do not act on them unless the user asks.\n${lines.join('')}` : '';
}

/** @param {any} payload @param {any} config @param {string} event @param {number} [now] @param {NodeJS.ProcessEnv} [env] */
export async function runHook(payload, config, event = 'Stop', now = Date.now(), env = process.env) {
  try {
    const session = payload?.session_id;
    if (claudeRequester(session) === undefined) throw new Error('Invalid Claude session_id');
    if (!fields(config, ['storeRoots', 'tasksRoot'])) throw new Error('Expected exactly storeRoots and tasksRoot in hook config');
    if (!Array.isArray(config.storeRoots) || !config.storeRoots.length
      || ![...config.storeRoots, config.tasksRoot].every(path => typeof path === 'string' && isAbsolute(path)))
      throw new Error('Expected nonempty absolute storeRoots and absolute tasksRoot in hook config');
    if (new Set(config.storeRoots).size !== config.storeRoots.length) throw new Error('Expected unique storeRoots in hook config');
    if (!['Stop', 'SessionStart', 'Wake', '--statusline'].includes(event)) throw new Error('Unknown hook event');
    if (event === 'Wake') return { ...await waitForWake(config, session), stdout: '' };
    const snapshot = await observe(config, session, event, now);
    if (event === '--statusline') return { code: 0, stderr: '', stdout: snapshot.line };
    // The folder this session was launched in, and its Remote Control id while connected; Claude Code documents both for hook commands only.
    const folder = env.CLAUDE_PROJECT_DIR ?? payload.cwd, remote = env.CLAUDE_CODE_BRIDGE_SESSION_ID;
    for (const { storeRoot, run, status } of snapshot.observed) if (storeRoot && status)
      recordSession(join(storeRoot, 'runs', run), { ...(folder ? { folder } : {}), ...(remote ? { remote } : {}) });
    return { code: 0, stderr: '', stdout: event === 'SessionStart' && folder && !['resume', 'compact'].includes(payload.source)
      ? await othersRuns(config, session, folder) : '' };
  } catch (error) {
    return { code: 0, stderr: `FlowCrew hook unavailable: ${(/** @type {Error} */ (error)).message}\n`, stdout: event === '--statusline' ? 'FlowCrew: unavailable\n' : '' };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  try {
    if (process.argv.length !== 3 && process.argv.length !== 4) throw new Error('Expected hook event and optional configuration file');
    // The plugin's hooks pass no path: its folder is shared package code, while Claude's configuration directory belongs to the user.
    const configPath = process.argv[3] ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'flowcrew-session.json');
    const result = await runHook(JSON.parse(input), read(configPath), process.argv[2]);
    process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exitCode = result.code;
  } catch (error) {
    process.stderr.write(`FlowCrew hook unavailable: ${(/** @type {Error} */ (error)).message}\n`);
    if (process.argv[2] === '--statusline') process.stdout.write('FlowCrew: unavailable\n');
  }
}
