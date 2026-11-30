import { recorderFactory } from '../../dist-rewrite/ops/ports.js';
import { initializeEvidence } from '../../dist-rewrite/records/evidence.js';
import { fixtureAuthority } from "../fixtures/rewrite-authority.js";
import { afterEach, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as host from '../../dist-rewrite/host/process.js';
import { type Claim, type ProcessPorts } from "../../dist-rewrite/host/process.js";
import { initializeState, claim, release, openJournal, openWriter, appendEvents, readEvents } from "../../dist-rewrite/records/state.js";
import { putEvidence, readEvidence } from "../../dist-rewrite/records/evidence.js";
import { reserveCommand, readCommand, recordOperation, storeEvidence } from "../../dist-rewrite/records/state.js";
import { identifyCommand, runDeclaredCommand } from "../../dist-rewrite/exec/command.js";
import { interpretAuthority } from "../../dist-rewrite/exec/policy.js";
import { changedTreePaths, type ContentScope } from "../../dist-rewrite/records/content.js";
import type { Result } from "../../dist-rewrite/contract/brief.js";
let root: string | undefined;
const claims: Claim[] = [];
afterEach(async () => {
  {

    for (const owned of claims.splice(0))
      await release(owned);
    if (root)
      await rm(root, { recursive: true, force: true });
    root = undefined;
  }
});
function get<T>(result: Result<T>): T { if (!result.ok)
  throw new Error(JSON.stringify(result)); return result.value; }
it('real lower units execute a fresh reservation once and the same command again only for a new tree key', async () => {
  root = await mkdtemp(join(tmpdir(), 'rewrite-command-integration-'));
  const storeRoot = join(root, 'store'), project = join(root, 'project');
  await mkdir(storeRoot);
  await mkdir(project);
  await writeFile(join(project, 'source'), 'before author work');
  await mkdir(join(root, 'scratch'));
  const database = get(initializeState(join(root, 'state.sqlite')));
  const journal = get(await openJournal({ database, storeRoot, run: 'CommandRun' }, 'create'));
  await initializeEvidence(journal);
  const ownership = { database, holder: journal.root };
  const projectClaim = get(await claim(project, null, ownership));
  claims.push(projectClaim);
  const execution = get(await claim(join(root, 'execution'), null, ownership));
  claims.push(execution);
  const writer = get(await openWriter(journal, execution, 'execution'));
  const processPorts: ProcessPorts = {
    streamRoot: journal.root, scratch: join(root, 'scratch'),
    operation: request => recordOperation(journal, 'construct', request),
    storeEvidence: source => storeEvidence(journal, source),
    putEvidence: bytes => putEvidence(journal, bytes), readEvidence: ref => readEvidence(journal, ref),
    async recordProcess(payload) { return appendEvents(writer, get(await readEvents(journal, 0)).length, [payload]); },
  };
  const command = { id: 'Check', argv: [process.execPath, '-e', ("const fs=require('node:fs');fs.writeFileSync('/dev/null','device');" +
        "fs.writeFileSync(process.env.TMPDIR+'/file','temporary');" +
        "console.log(JSON.stringify({cwd:process.cwd(),env:process.env}));")], env: { ONLY: 'declared' }, inputs: [], required: true };
  const briefBytes = get(await putEvidence(journal, Buffer.from('synthetic exact brief')));
  const resources = { journal, layout: { location: { database, storeRoot, run: 'CommandRun' }, project, protectedRoots: [journal.root] },
    brief: { bytes: briefBytes, digest: briefBytes.sha256, declaration: { body: 'Synthetic command integration', criteria: [{ id: 'Correct', text: 'Correct' }], inputs: [], outputs: [],
       commands: [command], results: [], allowBlocked: false } },
    inputBaseline: [], outputBaseline: [], projectClaim };
  const scope: ContentScope = { ...resources, authority: fixtureAuthority(resources) };
  const context = { scope, writer, process: processPorts, abort: new AbortController().signal };
  const run = async () => {
    const key = get(await identifyCommand(command, scope));
    const reservation = get(await reserveCommand(writer, get(await readEvents(journal, 0)).length, command.id, key, { charge: 'command',
     address: { kind: 'setup', run: 'CommandRun' } }));
    expect(reservation.state).toBe('reserved');
    const durable = get(await readCommand(journal, key));
    expect(durable?.state).toBe('uncertain');
    if (!durable)
      throw new Error('Missing real reservation');
    expect(await runDeclaredCommand({ command, key, reservation: durable }, context)).toMatchObject({ ok: false, kind: 'unknown' });
    const receipt = get(await runDeclaredCommand({ command, key, reservation }, context));
    expect(receipt.execution).toEqual({ state: 'complete', exit: 0 });
    const { cwd, env } = JSON.parse(Buffer.from(get(await readEvidence(journal, receipt.stdout))).toString());
    expect(cwd).toBe(project);
    expect(env).toMatchObject({ ONLY: 'declared', TMPDIR: key.execution!.scratch });
    expect(get(await runDeclaredCommand({ command, key, reservation }, context))).toEqual(receipt);
    return { receipt, scratch: env.TMPDIR };
  };
  const first = await run();
  await writeFile(join(project, 'source'), 'after author work');
  const second = await run();
  expect(second.scratch).not.toBe(first.scratch);
  expect(second.receipt.key).not.toEqual(first.receipt.key);
  const events = get(await readEvents(journal, 0));
  expect(events.filter(event => event.payload.type === 'invocation_reserved')).toHaveLength(2);
  expect(events.filter(event => event.payload.type === 'command')).toHaveLength(2);
});
import { stateFixture } from "../fixtures/rewrite-state.js";
// A limit is a backstop that asks: the command passes it, keeps running, tells the caller once, and ends by itself with its own receipt.


// An outside write is ordered against the real observer, after the native command's
// receipt: before its first read it is stable content; between write-tree and stamp
// validation it is a race. Scheduling a busy writer cannot guarantee either ordering.
it.each([
  ['a declared output', 'out.txt', true, 'before'],
  ['a declared output', 'out.txt', true, 'during'],
  ['an undeclared file', 'late', false, 'before'],
  ['an undeclared file', 'late', false, 'during'],
] as const)('an outside write to %s (%s) %s post-command capture', async (_label, written, declared, when) => {
  const command = { id: 'Late', argv: [process.execPath, '-e', ''], env: {}, inputs: [], required: true };
  const f = await stateFixture({ commands: [command], outputs: [{ path: 'out.txt', kind: 'file', existing: 'create' }] });
  await f.admit();
  try {
    const target = join(f.project, written);
    await writeFile(target, 'before');
    const key = get(await identifyCommand(command, f.scope)), invocation = { charge: 'command' as const, address: { kind: 'final' as const, run: 'Run' } };
    const reservation = get(await reserveCommand(f.execution, (await f.projection()).cursor, command.id, key, invocation));
    const raced = get(await recordOperation<{ result: Awaited<ReturnType<typeof runDeclaredCommand>>; injected: boolean }>(f.journal, 'construct', {
      module: new URL('./fixtures/rewrite-capture-race.mjs', import.meta.url).href, method: 'commandCaptureRace',
      args: [{ command, key, reservation }, f.scope, f.execution, target, when],
    }));
    expect(raced.injected).toBe(true);
    const result = raced.result;
    if (when === 'before') {
      const receipt = get(result);
      expect(receipt.execution).toEqual({ state: 'complete', exit: 0 });
      expect(receipt).not.toHaveProperty('unpinned');
      expect(get(await changedTreePaths(f.journal, receipt.before, receipt.after!))).toEqual([written]);
      expect(get(await readCommand(f.journal, key))).toMatchObject({ state: 'committed' });
    } else if (declared) {
      const receipt = get(result);
      expect(receipt.execution).toEqual({ state: 'complete', exit: 0 });
      expect(receipt.unpinned).toMatchObject({ detail: expect.stringContaining('Content changed during Git capture: ') });
      expect(receipt).not.toHaveProperty('after');
      expect(get(await readCommand(f.journal, key))).toMatchObject({ state: 'committed' });
    } else {
      expect(result).toMatchObject({ ok: false, kind: 'conflict', detail: expect.stringContaining('Content changed during Git capture: ') });
      expect(get(await readCommand(f.journal, key))).not.toMatchObject({ state: 'committed' });
    }
  } finally { await f.close(); }
}, 60_000);



it('declared argv reaches host paths and sockets while declaration changes still reject', async () => {
  const code = String.raw`
    const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),out={};
    try{fs.writeFileSync(path.resolve('..','outside'),'written');out.write=true}catch{out.write=false}
    const server=net.createServer();
    const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'fc-'));
    const cwd=process.cwd();process.chdir(dir);
    const finish=()=>{process.chdir(cwd);fs.rmSync(dir,{recursive:true,force:true});console.log(JSON.stringify(out))};
    server.on('error',()=>{out.socket=false;finish()});
    server.listen('p.sock',()=>{out.socket=true;server.close(finish)});
  `;
  {
    const command = { id: 'Verify', argv: [process.execPath, '-e', code], env: {}, inputs: [], required: true };
    const f = await stateFixture({ commands: [command] });
    await mkdir(join(f.root, 'scratch'));
    try {
      await f.admit();
      for (const modified of [{ ...command, argv: [...command.argv, 'changed'] }, { ...command, env: { EXTRA: 'changed' } }])
        expect(await identifyCommand(modified, f.scope)).toMatchObject({ ok: false, kind: 'conflict' });
      const key = get(await identifyCommand(command, f.scope));
      const reservation = get(await reserveCommand(f.execution, (await f.projection()).cursor, command.id, key,
        { charge: 'command', address: { kind: 'final', run: 'Run' } }));
      const ports: ProcessPorts = { streamRoot: f.journal.root, scratch: join(f.root, 'scratch'),
        operation: request => recordOperation(f.journal, 'construct', request),
        storeEvidence: source => storeEvidence(f.journal, source), putEvidence: bytes => putEvidence(f.journal, bytes),
        readEvidence: ref => readEvidence(f.journal, ref),
        recordProcess: async payload => appendEvents(f.execution, (await f.projection()).cursor, [payload]) };
      const receipt = get(await runDeclaredCommand({ command, key, reservation }, {
        scope: f.scope, writer: f.execution, process: ports, abort: new AbortController().signal }));
      expect(receipt.execution).toEqual({ state: 'complete', exit: 0 });
      expect(JSON.parse(Buffer.from(get(await readEvidence(f.journal, receipt.stdout))).toString()))
        .toEqual({ write: true, socket: true });
      const facts = get(await readEvents(f.journal, 0));
      expect(facts.filter(event => event.payload.type === 'process').at(-1)?.payload).toMatchObject({
        receipt: { state: 'closed' } });
      expect(receipt.owner).not.toHaveProperty('unconfined');
      expect((await f.projection()).commands).toEqual([receipt]);
    } finally {  await f.close(); }
  }
});

it.each([false,true])('a declared command uses recorded PATH and explicit/default TMPDIR=%s, and only declared environment', async tmpDeclared => {
  root = await mkdtemp(join(tmpdir(), 'rewrite-command-path-'));
  const storeRoot = join(root, 'store'), project = join(root, 'project'), tools = join(root, 'tools');
  for (const path of [storeRoot, project, tools, join(root, 'scratch')]) await mkdir(path);
  // A tool that only a PATH lookup finds, the way `npm` finds `node`: an absolute path to the first program is not enough.
  await writeFile(join(tools, 'sibling-tool'), '#!/bin/sh\necho found-through-PATH\n', { mode: 0o755 });
  await writeFile(join(tools, 'wrapper'), '#!/bin/sh\nsibling-tool || exit $?\n' + JSON.stringify(process.execPath) + " -e 'console.log(JSON.stringify(process.env))'\n", { mode: 0o755 });
  const database = get(initializeState(join(root, 'state.sqlite')));
  const journal = get(await openJournal({ database, storeRoot, run: 'PathRun' }, 'create'));
  await initializeEvidence(journal);
  const ownership = { database, holder: journal.root };
  claims.push(get(await claim(project, null, ownership)));
  const execution = get(await claim(join(root, 'execution'), null, ownership));
  claims.push(execution);
  const writer = get(await openWriter(journal, execution, 'execution'));
  const processPorts: ProcessPorts = {
    streamRoot: journal.root, scratch: join(root, 'scratch'),
    operation: request => recordOperation(journal, 'construct', request),
    storeEvidence: source => storeEvidence(journal, source),
    putEvidence: bytes => putEvidence(journal, bytes), readEvidence: ref => readEvidence(journal, ref),
    async recordProcess(payload) { return appendEvents(writer, get(await readEvents(journal, 0)).length, [payload]); },
  };
  const command = { id: 'Check', argv: [join(tools, 'wrapper')], env: { ONLY:'declared', GIT_DIR:join(root,'operator-git'), ...(tmpDeclared ? { TMPDIR:join(root,'scratch') } : {}) }, inputs: [], required: true };
  const briefBytes = get(await putEvidence(journal, Buffer.from('synthetic exact brief')));
  const declaration = { body: 'Synthetic command PATH', criteria: [{ id: 'Correct', text: 'Correct' }], inputs: [], outputs: [], commands: [command],
    results: [], allowBlocked: false };
  const resources = { journal, layout: { location: { database, storeRoot, run: 'PathRun' }, project, protectedRoots: [journal.root] },
    brief: { bytes: briefBytes, digest: briefBytes.sha256, declaration }, inputBaseline: [], outputBaseline: [], projectClaim: claims[0] };
  const interpreted = (environment: Record<string, string>) => get(interpretAuthority(declaration, { project, protectedRoots: [journal.root],
    workRoot: join(root, 'work'), environment }, []));
  const execute = async (authority: ContentScope['authority']) => {
    const scope: ContentScope = { ...resources, authority };
    const key = get(await identifyCommand(command, scope));
    const reservation = get(await reserveCommand(writer, get(await readEvents(journal, 0)).length, command.id, key, { charge: 'command',
      address: { kind: 'setup', run: 'PathRun' } }));
    const receipt = get(await runDeclaredCommand({ command, key, reservation }, { scope, writer, process: processPorts, abort: new AbortController().signal }));
    return { receipt, stdout: Buffer.from(get(await readEvidence(journal, receipt.stdout))).toString(), key };
  };
  // Without the operator PATH the wrapper starts and its own lookup fails; with it recorded, the lookup succeeds.
  const without = await execute(interpreted({}));
  expect(without.receipt.execution).toMatchObject({ state: 'complete' });
  expect(without.receipt.execution).not.toEqual({ state: 'complete', exit: 0 });
  const recorded = interpreted({ PATH: `${tools}:/usr/bin:/bin`, HOME: '/not-forwarded', SECRET: 'not-forwarded' });
  await writeFile(join(project, 'tree-change'), 'a new tree key, so the command runs again');
  const found = await execute(recorded);
  expect(found.receipt.execution).toEqual({ state: 'complete', exit: 0 });
  expect(found.stdout.split('\n')[0]).toBe('found-through-PATH');
  const observed=JSON.parse(found.stdout.split('\n')[1]);
  expect(observed).toMatchObject({ONLY:'declared',GIT_DIR:join(root,'operator-git'),PATH:`${tools}:/usr/bin:/bin`,TMPDIR:tmpDeclared ? join(root,'scratch') : found.key.execution!.scratch});
  expect(observed).not.toHaveProperty('HOME');expect(observed).not.toHaveProperty('SECRET');
  expect(found.key.execution!.env).toEqual({ONLY:'declared',GIT_DIR:join(root,'operator-git'),PATH:`${tools}:/usr/bin:/bin`,TMPDIR:tmpDeclared ? join(root,'scratch') : found.key.execution!.scratch});
});
