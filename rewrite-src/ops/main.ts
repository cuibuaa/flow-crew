import { outputAdmission } from '../exec/policy.js';
import { recorderFactory, workflowPorts } from './ports.js';
import { notify, ownIdentity, performOperation, pushes, recordChannel } from '../host/process.js';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { parseBrief, executionBoundary } from '../contract/brief.js';
import { identifyEvidence, initializeEvidence } from '../records/evidence.js';
import { pinRuntime } from '../records/pin.js';
import { preparationPaths, resolveTemplate } from './setup.js';
import { initialPlan } from '../core/admission.js';
import type { AdmittedPlan } from '../contract/plan.js';
import { putEvidence, readIntent } from '../records/state.js';
import { createPreparation, readPreparation, endPreparation, listRuns } from '../records/state.js';
import type { Creation } from '../records/state.js';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, join, resolve, dirname } from 'node:path';
import { idSchema, parseValue, type Ref, type Result } from '../contract/brief.js';
import { readEvidence } from '../records/evidence.js';
import { openJournal, readHostState } from '../records/state.js';
import { readProjection } from '../records/state.js';
import { verifyRuntime } from '../records/content.js';
import { sessionRequesters } from '../contract/status.mjs';
import type { RunContext } from '../host/process.js';
import { admitRun, operateRun, runUnitEntry, underControl, type RunServices } from './run.js';
import { setup } from './setup.js';
import { land, controlPreparation, stillPreparing } from './land.js';
import { refreshRunStatus } from './status.js';
import { parseControlIntent, parseLaunch, parseRuntime, parseSetupRequest, parseRunRef, type RunLocation, type ControlIntent, type RuntimeConfig }
  from '../contract/runtime.js';

/**  Explicit CLI environment and byte streams. */
export interface MainContext {
  readonly cwd: string;
  readonly storeRoot: string;
  readonly runtimeRoot: string;
  readonly home: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly stdin: Uint8Array;
  readonly boot?: string;
  readonly abort: AbortSignal;
  stdout(bytes: Uint8Array): Promise<void>;
  stderr(bytes: Uint8Array): Promise<void>;
}

type Options = Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>;
/** Every public command: its usage text, its options and how many operands it takes. */
const commands: Record<string, { readonly usage: string; readonly options: Options; readonly operands: readonly number[] }> = {
  // Setup records every option that shapes the run; start takes none.
  setup: { operands: [1], options: { project: { type: 'string' }, backend: { type: 'string' }, config: { type: 'string' }, template: { type: 'string' },
    requester: { type: 'string' } }, usage: `setup <brief> [--project <dir>] [--backend codex|claude] [--config <file>] [--template <name>] [--requester <session>]
                                            Record the brief and options as a prepared run; prints its run id` },
  start: { operands: [1], options: {}, usage: `start <run-id>                             Launch exactly what setup recorded` },
  monitor: { operands: [0], options: { port: { type: 'string' }, host: { type: 'string' }, 'store-root': { type: 'string', multiple: true }, background: { type: 'boolean' } },
    usage: `monitor [--port N] [--host H] [--store-root DIR ...] [--background]
                                            Serve the read-only dashboard (127.0.0.1:8795), or print the URL of
                                            the one already serving these stores; --background leaves the server
                                            running after this command exits` },
  status: { operands: [0, 1], options: { brief: { type: 'boolean' } },
    usage: `status [<run-id> [--brief]]                Read one run (--brief prints its stored brief) or list; never rewrite status.json` },
  guide: { operands: [2], options: {}, usage: `guide <run-id> <text>                       Queue author guidance; never interrupt` },
  cancel: { operands: [1], options: {}, usage: `cancel <run-id>                            Record cancellation, then wait for exit and reconcile; repeat safely` },
  resume: { operands: [1], options: {}, usage: `resume <run-id>                            Continue using the original runtime pin` },
  land: { operands: [1], options: { 'accept-unmet': { type: 'string', multiple: true } }, usage: `land <run-id> [--accept-unmet C3=reason ...]
                                            Free an ended run's space, keeping its delivery; record human acceptance of unmet criteria` }
};
export const HELP = `Usage: flowcrew <command>

${Object.values(commands).map(command => `  ${command.usage}\n`).join('')}  --version                                 Print the installed version
  --help, -h                                Show this help; after a command, show that command's usage

A run writes its delivery when it ends; flowcrew status prints where it is (deliveryPaths).
Project defaults to the current directory. --backend replaces every role's backend; without it each role uses its configured backend.
Storage defaults to $XDG_STATE_HOME/flowcrew (or $HOME/.local/state/flowcrew).
FC_HOME overrides the database directory; FLOWCREW_STORE_ROOT overrides its store directory.
FLOWCREW_RUNTIME_ROOT overrides the installed package used for new runs.
Setup prepares and admits a run but starts nothing; start reads no brief file or option. Unmeasured ended runs report heldSpacePending and retainedPaths; no byte measurement is scheduled.
`;

/** What --help, -h and --version print, for every command. Decided before anything else, so asking never executes the command.
 * As for any option, what follows `--` is an operand. */
export function information(argv: readonly string[]): string | undefined {
  const options = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  if (!argv.length || options.includes('--help') || options.includes('-h'))
    return Object.hasOwn(commands, argv[0] ?? '') ? `Usage: flowcrew ${commands[argv[0]].usage}\n` : HELP;
  if (argv.length === 1 && argv[0] === '--version')
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version + '\n';
}

/** The public shell interface owns generated addresses and translates to the existing operation primitive. */
export async function main(argv: readonly string[], context: MainContext): Promise<0 | 1 | 2 | 3> {
  const text = information(argv);
  if (text !== undefined) { await context.stdout(Buffer.from(text)); return 0; }
  if (argv[0] === 'unit-entry') return execute(argv, context); // Only host supervisor consumes this internal protocol.
  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  let preparationJournal: import('../contract/runtime.js').Journal | undefined;
  let creation: Creation | undefined = argv[0] === 'setup' ? { state: 'not_attempted' } : undefined, boundTo: string | undefined;
  try {
    const command = argv[0];
    if (command === 'session-push') return sessionPush(argv.slice(1), context);
    if (!Object.hasOwn(commands, command)) throw new InputError('Unknown command; use flowcrew --help');
    const { values, positionals } = decodeOptions(argv.slice(1), commands[command].options, true);
    if (!commands[command].operands.includes(positionals.length)) throw new InputError('Wrong arguments; use flowcrew --help');
    let storeRoot = resolve(context.cwd, context.storeRoot), home = resolve(context.cwd, context.home);
    if (command === 'monitor') {
      if (values.background) return await monitorInBackground(argv.filter(arg => arg !== '--background'), storeRoot, home, context);
      const port = values.port === undefined ? undefined : String(values.port);
      const { openMonitor, validMonitorPort } = await import(new URL('../../dist-monitor/rewrite-monitor/server.js', import.meta.url).href);
      if (port !== undefined && (!/^[0-9]+$/.test(port) || !validMonitorPort(Number(port)))) throw new InputError('Port must be 0..65535');
      const { url, server }: { url: string; server?: import('node:http').Server } = await openMonitor({
        storeRoots: values['store-root'] as string[] | undefined ?? [storeRoot],
        host: String(values.host ?? '127.0.0.1'), port: port === undefined ? undefined : Number(port) });
      if (!server) { await context.stdout(Buffer.from(`FlowCrew monitor: ${url} (already running)\n`)); return 0; }
      const close = () => { server.close(); };
      context.abort.addEventListener('abort', close, { once: true });
      try {
        await context.stdout(Buffer.from(`FlowCrew monitor: ${url}\n`));
        if (context.abort.aborted) close();
        else await new Promise<void>(done => server.once('close', done));
      } finally {
        context.abort.removeEventListener('abort', close);
        server.close();
      }
      return 0;
    }
    if (command === 'setup') {
      const run = 'run_' + randomUUID(), briefPath = resolve(context.cwd, positionals[0]);
      const paths = get(await preparationPaths({ project: resolve(context.cwd, String(values.project ?? '.')), storeRoot, home }, run));
      const { project, target } = paths;
      ({ storeRoot, home } = paths);
      const bytes = await operand(() => fs.readFile(briefPath));
      const advisory = (line: string) => { void context.stderr(Buffer.from(line + '\n')); };
      const declaration = get(parseBrief(bytes, advisory));
      const source = resolve(import.meta.dirname, '../..');
      // Order: --config, then the user's own file when it exists, then the installed default. A user file that exists is never skipped.
      const userConfig = join(context.environment.XDG_CONFIG_HOME || join(context.environment.HOME || homedir(), '.config'), 'flowcrew');
      const userFile = join(userConfig, 'runtime.json');
      const userText = values.config ? undefined : await fs.readFile(userFile, 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw new InputError(`User default configuration ${userFile} is not readable: ${String(error)}`);
      });
      const configFile = values.config ? resolve(context.cwd, String(values.config)) : userText === undefined ? join(source, 'config', 'runtime.json') : userFile;
      const configText = userText ?? await operand(() => fs.readFile(configFile, 'utf8'));
      const configuration = (() => {
        try { return get(parseRuntime(parseJSON(configText), advisory)); }
        catch (error) { throw new InputError(`${userText === undefined ? 'Configuration' : 'User default configuration'} ${configFile} is not valid: ${error instanceof FailureError ? error.failure.detail : String(error)}`); }
      })();
      if (values.backend !== undefined && values.backend !== 'codex' && values.backend !== 'claude') throw new InputError('Backend must be codex or claude');
      const backend = values.backend;
      const selected: RuntimeConfig = { roles: backend ? configuration.roles.map(role => ({ ...role, backend })) : configuration.roles };
      // Operand validity precedes the record; content admission still belongs to the completed copy.
      const plan = get(initialPlan(declaration, selected.roles));
      const { template, prompts } = get(await resolveTemplate(String(values.template ?? 'engineering'), userConfig, join(source, 'config')));
      if (!(await operand(() => fs.stat(project))).isDirectory()) throw new InputError('Project is not a directory');
      for (const item of [...declaration.inputs, ...declaration.outputs.filter(output =>
        outputAdmission(output.existing) === 'present')]) await operand(() => fs.lstat(resolve(project, item.path)));
      const brief = { bytes: identifyEvidence(bytes), digest: createHash('sha256').update(bytes).digest('hex'), declaration };
      // One owner for the binding: an explicit flag wins; otherwise the one calling session the environment names (Claude Code or Codex), never a guess between two.
      const sessions = sessionRequesters(context.environment);
      const requester = values.requester !== undefined ? String(values.requester) : sessions.length === 1 ? sessions[0] : undefined;
      if (values.requester === undefined && sessions.length > 1) advisory(`FlowCrew: not bound to a session (both CLAUDE_CODE_SESSION_ID and CODEX_SESSION_ID are set); `
        + `to be told when the run ends, set it up with --requester ${sessions[0]} (Claude Code) or --requester ${sessions[1]} (Codex)`);
      boundTo = requester;
      const authority = randomUUID(), owner = await ownIdentity();
      const location = { storeRoot, database: join(home, 'state.sqlite'), run };
      const created = await createPreparation(location, {
        project, brief, authority, owner,
        ...(requester === undefined ? {} : { requester })
      });
      creation = created.creation;
      preparationJournal = get(created);
      await initializeEvidence(preparationJournal);
      if (configuration.notify) recordChannel(preparationJournal.root, configuration.notify);
      const runtime = get(await pinRuntime(source, storeRoot, run, selected, prompts));
      const unit = { run, runtime, authority }, pinnedRoot = dirname(join(storeRoot, runtime.path));
      // The pinned entry receives values, never operator syntax. It owns its recorded outcome.
      preparationJournal = undefined;
      get(await enterPinned(runtime, { command: 'setup', options: {
        run, unit: JSON.stringify(unit),
        ...(requester === undefined ? {} : { requester })
      } }, { ...context, storeRoot, home, runtimeRoot: pinnedRoot,
        stdin: json({ project, target, brief, runtime, template, plan, bytes: bytes.toString('base64') }),
        stdout: async () => undefined }));
      const projection = get(await readProjection(get(created))), prepared = projection.launch.setup;
      await context.stdout(json({ run, brief: briefPath, config: configFile, project: prepared.project, briefDigest: projection.brief.digest, executionBoundary, interpretation: prepared.interpretation ?? [],
        template: prepared.template, commands: projection.brief.declaration.commands.map(item => item.id),
        detail: `Run prepared and admitted; nothing has started. Launch it with: flowcrew start ${run}` }));
      return 0;
    }
    if (command === 'status' && positionals.length === 0) {
      if (values.brief) throw new InputError('--brief needs a run id');
      const runs = get(listRuns(storeRoot, join(home, 'state.sqlite')));
      const snapshots = [], boot = context.boot ?? await ownIdentity().then(owner => owner.boot, () => undefined);
      // A run that has no readable record (a setup that failed after its first effect) is listed by id with the reason.
      for (const run of runs) {
        const snapshot = await refreshRunStatus({ database: join(home, 'state.sqlite'), storeRoot, run }, new Date().toISOString(), boot);
        snapshots.push(snapshot.ok ? snapshot : { ...snapshot, run });
      }
      await context.stdout(json(snapshots)); return 0;
    }
    const run = get(parseValue(idSchema, positionals[0]));
    const acceptUnmet = (values['accept-unmet'] as string[] | undefined)?.map(value => {
      const separator = value.indexOf('=');
      if (separator < 1) throw new InputError('Expected --accept-unmet C3=reason');
      return { criterionId: value.slice(0, separator), reason: value.slice(separator + 1) };
    });
    const journal = get(await openJournal({ database: join(home, 'state.sqlite'), storeRoot, run }, 'read'));
    if (command === 'status' && !values.brief) return execute(['status', '--run', run], { ...context, boot: context.boot ?? await ownIdentity().then(owner => owner.boot, () => undefined) });
    const preparation = get(readPreparation(journal));
    if (preparation && !preparation.admitted) {
      if (command === 'status') {
        if (preparation.reclaimed) get({ ok: false, kind: 'conflict', detail: 'The brief bytes were removed by land with the run' });
        if (preparation.status === 'preparing') get({ ok: false, kind: 'conflict', detail: stillPreparing(run) });
        await context.stdout(get(await readEvidence(journal, preparation.preparation.brief.bytes))); return 0;
      }
      if (acceptUnmet?.length) throw new InputError('Acceptance records require an admitted run');
      return launchSender(await reportResult(await controlPreparation({ database: journal.database, storeRoot, run }, command), context),
        journal.root, preparation.preparation.requester, home, context);
    }
    const projection = get(await readProjection(journal)), unit = projection.launch.unit;
    if (command === 'status') {
      if (projection.reclaimed) get({ ok: false, kind: 'conflict', detail: 'The brief bytes were removed by land with the run; briefDigest in status identifies them' });
      await context.stdout(get(await readEvidence(journal, projection.brief.bytes))); return 0;
    }
    if (projection.reclaimed && command !== 'cancel' && command !== 'land')
      get({ ok: false, kind: 'conflict', detail: 'Evidence was reclaimed at ' + projection.reclaimed.at + '; resume is unavailable. Delivery: ' + projection.reclaimed.delivery });
    if (command === 'land') return await execute({ command, options: { run,
      ...(acceptUnmet ? { 'accept-unmet': JSON.stringify(acceptUnmet) } : {}) } }, context);
    const entry = command === 'cancel' ? execute : async (args: readonly string[], ctx: MainContext) => {
      const result = await enterPinned(unit.runtime, args, ctx);
      return result.legacyExit ?? reportResult(result, ctx);
    };
    // Start reads its cursor from the journal inside the operation, so it carries none.
    const intent = { id: command + '_' + randomUUID(), kind: command, run, unit, ...(command === 'start' ? {} : { expectedCursor: projection.cursor }),
      ...(command === 'guide' ? { intervention: { kind: 'guide', address: projection.invocations.flatMap(item => item.address.kind === 'stage'
        ? [{ run: item.address.run, stage: item.address.stage, attempt: item.address.attempt, invocation: item.address.invocation }] : []).at(-1) ?? null } } : {}) };
    const code = await entry([command, '--run', run, '--intent', JSON.stringify(intent), ...(command === 'guide' ? ['--guidance', '-'] : [])],
      { ...context, runtimeRoot: dirname(join(storeRoot, unit.runtime.path)), stdin: Buffer.from(positionals[1] ?? ''),
        stdout: command !== 'start' ? context.stdout : async result => context.stdout(json({ run, briefDigest: projection.brief.digest, executionBoundary,
          operation: JSON.parse(Buffer.from(result).toString()) })) });
    return command === 'guide' ? code : launchSender(code, journal.root, projection.launch.requester, home, context);
  } catch (error) {
    await refusePreparation(preparationJournal, error instanceof Error ? error.message : String(error), context);
    // The setup record exists, so its refusal is a transition of that run.
    if (creation?.state === 'confirmed') launchSender(0, join(creation.location.storeRoot, 'runs', creation.location.run), boundTo, dirname(creation.location.database), context);
    return reportFailure(error, context, creation);
  }
}

/** `monitor --background`: the server is a detached process of its own, so it outlives the command and whatever tool call ran it.
 * The command waits for the server's one output line and relays it; a server that exits first fails the command with its reason. */
async function monitorInBackground(argv: readonly string[], storeRoot: string, home: string, context: MainContext): Promise<0 | 1 | 2 | 3> {
  // The child decodes the same arguments the foreground command would, so there is one interpretation of them.
  const child = spawn(process.execPath, [fileURLToPath(new URL('../cli.js', import.meta.url)), ...argv],
    { cwd: context.cwd, env: { ...context.environment, FLOWCREW_STORE_ROOT: storeRoot, FC_HOME: home }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stderr.on('data', bytes => { err += bytes; });
  const line = await new Promise<string | number>(done => {
    child.stdout.on('data', bytes => { out += bytes; if (out.includes('\n')) done(out); });
    child.once('close', code => done(code ?? 1));
  });
  if (typeof line === 'string') {
    child.stdout.destroy(); child.stderr.destroy(); child.unref();
    await context.stdout(Buffer.from(line));
    return 0;
  }
  await context.stderr(Buffer.from(err || 'FlowCrew monitor did not start\n'));
  return line === 2 || line === 3 ? line : 1;
}

/** Every command that can leave a run owing a message launches its sender, which exits at once when nothing is owed. The sender takes the command's own environment:
 * the bound Codex session's PATH and CODEX_HOME when it ran there, otherwise the session's outcome is shown as unconfirmed. */
function launchSender<T extends number>(code: T, directory: string, requester: string | undefined, home: string, context: MainContext): T {
  if (code === 0 && pushes(directory, requester))
    spawn(process.execPath, [fileURLToPath(new URL('../cli.js', import.meta.url)), 'session-push', 'notify', basename(directory)],
      { env: { ...context.environment, FLOWCREW_STORE_ROOT: dirname(dirname(directory)), FC_HOME: home }, detached: true, stdio: 'ignore' }).unref();
  return code;
}

/** `flowcrew session-push notify <run>`: the per-run sender; it answers to the environment it inherits. */
async function sessionPush([verb, run, ...rest]: readonly string[], context: MainContext): Promise<0> {
  if (verb !== 'notify' || run === undefined || rest.length) throw new InputError('Usage: flowcrew session-push notify <run-id>');
  await notify(join(resolve(context.cwd, context.storeRoot), 'runs', get(parseValue(idSchema, run))), context.environment);
  return 0;
}

/** Commit refusal through the existing writer; the transition owns admission conflicts. */
async function refusePreparation(journal: import('../contract/runtime.js').Journal | undefined, detail: string, context: MainContext): Promise<void> {
  if (!journal) return;
  const ended = await underControl({ database: journal.database, storeRoot: dirname(dirname(journal.root)),
    run: journal.root.split('/').at(-1)! }, null, ({writer}) => endPreparation(writer, 'refused', detail));
  if (!ended.ok) await context.stderr(Buffer.from(JSON.stringify(ended) + '\n')).catch(() => undefined);
}

/** Decoded setup protocol: the receiving runtime does not reinterpret operator syntax. */
export interface DecodedEntry { readonly command: string; readonly options: Readonly<Record<string, string>> }

/** Historical control entries retain their argv protocol; setup only accepts decoded values. */
function decodeControl(argv: readonly string[]): DecodedEntry {
  const grammar: Record<string, readonly string[]> = {
    start: ['run', 'intent'], cancel: ['run', 'intent'], resume: ['run', 'intent'],
    guide: ['run', 'intent', 'guidance'], status: ['run'], 'unit-entry': ['run', 'unit'], land: ['run', 'accept-unmet']
  };
  const command = argv[0];
  if (!Object.hasOwn(grammar, command ?? '')) throw new InputError('Unknown command');
  return { command, options: decodeOptions(argv.slice(1),
    Object.fromEntries(grammar[command].map(key => [key, { type: 'string' as const }])), false).values as Record<string, string> };
}

/** Compose explicit CLI input, runtime and record ports; preserve typed refusal and unknown outcomes. */
export async function execute(argv: readonly string[] | DecodedEntry, context: MainContext, verifiedRuntime?: Ref): Promise<0 | 1 | 2 | 3> {
  try {
    const result = await executeOperation(argv, context, verifiedRuntime);
    return await reportResult(result, context, (Array.isArray(argv) ? argv[0] : (argv as DecodedEntry).command) === 'status');
  } catch (error) { return reportFailure(error, context); }
}
export async function executeOperation(argv: readonly string[] | DecodedEntry, context: MainContext, verifiedRuntime?: Ref): Promise<Result<unknown>> {
  let setupJournal: import('../contract/runtime.js').Journal | undefined;
  let refusal = 'Setup did not complete';
  try {
    const { command, options: values } = Array.isArray(argv) ? decodeControl(argv) : argv as DecodedEntry;
    const options = new Map(Object.entries(values));
    const required = (key: string) => { const value = options.get(key); if (value === undefined) throw new InputError(`Missing --${key}`);
      return value; };
    for (const key of (command === 'setup' ? ['run', 'unit'] : command === 'unit-entry' ? ['run', 'unit'] : command === 'land' || command === 'status' ? ['run'] : command === 'guide' ? ['run', 'intent', 'guidance'] : ['run', 'intent'])) required(key);
    const stdin = () => { try { return parseJSON(new TextDecoder('utf-8', { fatal: true }).decode(context.stdin)); } catch {
      throw new InputError('Invalid UTF-8 JSON input'); } };
    const storeRoot = resolve(context.cwd, context.storeRoot);
    const database = join(resolve(context.cwd, context.home), 'state.sqlite');
    if (command === 'setup') setupJournal = get(await openJournal({ database, storeRoot, run: required('run') }, 'read'));
    const unitContext: RunContext = {
      database, storeRoot, environment: context.environment, pending: async run => {
        const opened = await openJournal({ database, storeRoot, run: run.run }, 'read'); if (!opened.ok) return opened;
        const state = readHostState(opened.value); return state.ok ? { ok: true, value: state.value.pending } : state;
      }, observation: async run => {
        const opened = await openJournal({ database, storeRoot, run: run.run }, 'read'); if (!opened.ok) return opened;
        const state = readHostState(opened.value); return state.ok ? { ok: true, value: state.value.observation } : state;
      }
    };
    const processFactory = recorderFactory();
    const advisories: string[] = [];
    const advisory = (line: string) => { if (command === 'setup') advisories.push(line); };
    let result: Result<unknown>;
    const location: RunLocation = { database, storeRoot, run: get(parseValue(idSchema, required('run'))) };
    if (command === 'status') result = await refreshRunStatus(location, new Date().toISOString(), context.boot);
    else if (command === 'land') result = await land(location, processFactory, unitContext,
      ...(options.has('accept-unmet') ? [parseJSON(required('accept-unmet')) as import('./land.js').UnmetAcceptance[]] : []));
    else {
      const { plan, bytes, ...setupInput } = command === 'setup' ? objectValue(stdin()) : {} as Record<string, unknown>;
      const setupRequest = command === 'setup' ? get(parseSetupRequest({
        ...setupInput,
        project: typeof setupInput.project === 'string' ? resolve(context.cwd, setupInput.project) : setupInput.project,
        target: typeof setupInput.target === 'string' ? resolve(context.cwd, setupInput.target) : setupInput.target
      })) : undefined;
      let intent: ControlIntent | undefined;
      if (['start', 'cancel', 'resume', 'guide'].includes(command)) {
        const input = objectValue(parseJSON(required('intent')));
        if (input.kind !== command) throw new InputError('Intent kind does not match command');
        if (command === 'start' && Object.hasOwn(input, 'expectedCursor')) throw new InputError('Start cursor is read from the journal');
        const intervention = command === 'guide' ? objectValue(input.intervention) : undefined;
        if (intervention && Object.hasOwn(intervention, 'content')) throw new InputError('Guide content comes from --guidance');
        const addressedRun = get(parseValue(idSchema, input.run));
        const addressedUnit = get(parseRunRef(input.unit));
        if (addressedRun !== location.run || addressedUnit.run !== location.run) throw new InputError('Intent run mismatch');
        if (command === 'start' || command === 'guide') {
          const opened = get(await openJournal(location, 'read'));
          if (command === 'start') {
            const current = get(readIntent(opened, String(input.id)));
            // Preserve a committed intent's original boundary on a lost-response retry.
            intent = get(parseControlIntent({
              ...input, expectedCursor: current.intent?.expectedCursor ?? current.cursor
            }));
          } else {
            const source = required('guidance');
            const stored = get(await putEvidence(opened, source === '-' ? context.stdin : await operand(() => fs.readFile(resolve(context.cwd, source)))));
            intent = get(parseControlIntent({ ...input, intervention: { ...intervention, content: stored } }));
          }
        } else intent = get(parseControlIntent(input));
      }
      const unit = command === 'setup' || command === 'unit-entry' ? get(parseRunRef(parseJSON(required('unit')))) : intent!.unit;
      const runtime = verifiedRuntime || command === 'cancel' ? verifiedRuntime ?? unit.runtime
        : get(await verifyRuntime(storeRoot, unit.runtime));
      const pinnedRoot = dirname(join(storeRoot, runtime.path));
      if (resolve(context.cwd, context.runtimeRoot) !== pinnedRoot) throw new InputError('Explicit runtimeRoot differs from pin');
      const configuration = command === 'cancel' ? { roles: [] }
        : get(parseRuntime(parseJSON(await operand(() => fs.readFile(join(pinnedRoot, 'config', 'runtime.json'), 'utf8'))), advisory));
      const configRoot = join(pinnedRoot, 'config');
      const services: RunServices = {
        configuration, unitContext, configRoot, privateEnvironment: context.environment, process: processFactory,
        workflowPorts: (scope, writer, process, abort) => workflowPorts(scope, writer, process, abort, configRoot, context.environment)
      };
      if (command === 'setup') {
        const prepared = await setup(setupRequest!, {
          briefBytes: Buffer.from(String(bytes), 'base64'), location, unit, configRoot,
          configuration, environment: context.environment
        });
        // Preparation ends in recording the admission: what start launches is this record, not a second reading of anything.
        // Config roles decided the graph before the record; project admission decided only on the completed copy.
        const admitted = !prepared.ok ? prepared : await admitRun(location, get(parseLaunch({
          run: location.run, project: setupRequest!.target, brief: setupRequest!.brief, roles: configuration.roles,
          runtime: setupRequest!.runtime, setup: prepared.value, unit, ...(options.has('requester') ? { requester: required('requester') } : {})
        })), plan as AdmittedPlan, services);
        result = admitted.ok ? prepared : admitted;
      } else if (command === 'unit-entry') result = await runUnitEntry(location, unit, services, context.abort);
      else if (command === 'start') {
        result = await operateRun({ location, intent: intent as ControlIntent & { kind: 'start' } }, services);
      } else result = await operateRun({ location, intent: intent as ControlIntent & { kind: 'cancel' | 'resume' | 'guide' | 'status' } },
        services);
    }
    if (!result.ok) refusal = result.detail;
    else setupJournal = undefined;
    for (const line of advisories) await context.stderr(new TextEncoder().encode(line + '\n'));
    return result;
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
    if (!(error instanceof FailureError)) throw error;
    return error.failure;
  } finally {
    await refusePreparation(setupJournal, refusal, context);
  }
}

type Failure = Extract<Result<never>, { ok: false }>;
class FailureError extends Error {
  constructor(readonly failure: Failure) { super(failure.detail); }
}
class InputError extends FailureError {
  constructor(detail: string) { super({ ok: false, kind: 'invalid', detail }); }
}
function get<T>(result: Result<T>): T { if (!result.ok) throw new FailureError(result); return result.value; }
async function operand<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); } catch (error) { throw new InputError(String(error)); }
}
function parseJSON(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new InputError('Invalid JSON'); }
}
/** Preparation alone derives effects and advice from this invocation's creation receipt. */
export function preparationFailure(failure: Omit<Failure, 'ok'>, creation: Creation) {
  if (creation.state === 'not_attempted' || creation.state === 'rejected_or_aborted')
    return { ...failure, effects: 'none' as const };
  const { run, storeRoot } = creation.location;
  return creation.state === 'confirmed'
    ? { ...failure, effects: 'setup' as const, run,
      detail: `${failure.detail}; run record exists and setup did not finish; inspect flowcrew status ${run}, then use flowcrew cancel ${run} and flowcrew land ${run} as appropriate.` }
    : { ...failure, effects: 'maybe' as const, run, confirmed: false, storeRoot,
      detail: `${failure.detail}; creation of ${run} is unconfirmed and may have committed; run directory retained at ${storeRoot}. Inspect flowcrew status ${run} when readable; if confirmed, use flowcrew cancel ${run} and flowcrew land ${run}. Do not retry creation into this address or delete it as an empty attempt.` };
}
/** Exit encoding has exactly one input: the failure kind chosen by its producer. */
export function exitOf(kind: Failure['kind']): 1 | 2 | 3 {
  return kind === 'conflict' || kind === 'output_changed' ? 1 : kind === 'invalid' ? 2 : 3;
}
function successExit(result: unknown, reads = false): 0 | 1 | 2 | 3 {
  const value = result as { state?: string; status?: string };
  if (reads) return 0;
  if (value.state === 'refused' || ['failed', 'incomplete', 'cancelled', 'escalated'].includes(value.status ?? '')) return 1;
  return value.state === 'unknown' || value.state === 'not_confirmed_closed' || value.status === 'parked' ? 3 : 0;
}
/** An untyped exception inside main is an unknown outcome (exit 3); only an exception escaping main exits 2 (cli.ts). */
export async function reportFailure(error: unknown, context: MainContext, creation?: Creation): Promise<1 | 2 | 3> {
  const cause = error instanceof FailureError ? error.failure : { kind: 'unknown' as const, detail: String(error) };
  const failure = { ok: false, ...(creation ? preparationFailure({ kind: cause.kind, detail: cause.detail }, creation)
    : { kind: cause.kind, detail: cause.detail }) };
  const line = Buffer.from(JSON.stringify(failure) + '\n');
  if ('run' in failure) await context.stdout(line).catch(() => undefined);
  await context.stderr(line).catch(() => undefined);
  return exitOf(cause.kind);
}
function objectValue(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Expected JSON object');
  return value as Record<string, unknown>;
}
function decodeOptions(argv: readonly string[], options: Options, allowPositionals: boolean) {
  let decoded: ReturnType<typeof parseArgs>;
  try { decoded = parseArgs({ args: [...argv], options, allowPositionals, strict: true, tokens: true }); }
  catch (error) { throw new InputError(String(error)); }
  const { tokens = [], ...parsed } = decoded;
  // parseArgs supplies syntax; tokens retain repeated options so the decoder can reject them once.
  const names = tokens.filter(token => token.kind === 'option').map(token => token.name);
  for (const name of names) if (!options?.[name]?.multiple && names.indexOf(name) !== names.lastIndexOf(name))
    throw new InputError('Unknown, repeated or missing option');
  return parsed;
}
/** Trusted local composition through the existing host operation loader; only the verified run pin supplies code. */
async function enterPinned(runtime: Ref, argv: readonly string[] | DecodedEntry, context: MainContext): Promise<PinnedResult> {
  const verified = await verifyRuntime(resolve(context.cwd, context.storeRoot), runtime);
  if (!verified.ok) return verified;
  const root = dirname(join(resolve(context.cwd, context.storeRoot), verified.value.path));
  return decodePinnedResult(await performOperation({ module: join(root, 'ops', 'main.js'), method: 'executeOperation', args: [argv, context, verified.value] }));
}
type PinnedResult = Result<unknown> & { readonly legacyExit?: 0 | 1 | 2 | 3 };
/** Decode older runtimes' already-reported numeric exits once, at the operation boundary. */
export function decodePinnedResult(result: Result<unknown> | number): PinnedResult {
  if (typeof result !== 'number') return result;
  const code = result;
  switch (code) {
    case 0: return { ok: true, value: {}, legacyExit: code };
    case 1: case 2: case 3: return { ok: false, kind: code === 1 ? 'conflict' : code === 2 ? 'invalid' : 'unknown',
      detail: `Pinned operation exited ${code}`, legacyExit: code };
    default: return { ok: false, kind: 'unknown', detail: 'Invalid pinned operation exit' };
  }
}
async function reportResult(result: Result<unknown>, context: MainContext, reads = false): Promise<0 | 1 | 2 | 3> {
  if (!result.ok) return reportFailure(new FailureError(result), context);
  await context.stdout(Buffer.from(JSON.stringify(result.value) + '\n'));
  return successExit(result.value, reads);
}
