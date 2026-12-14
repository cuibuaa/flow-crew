import { JSDOM } from 'jsdom';
import { createHash } from 'node:crypto';
import { lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { METHODS } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { needsYou, runCard, type Changes } from '../rewrite-monitor/view.js';
import { asked } from '../rewrite-src/contract/status.mjs';
import { startMonitor } from '../dist-monitor/rewrite-monitor/server.js';
import { parseRunStatusFile,type RunStatusFile } from '../rewrite-src/contract/runtime.js';
import { identity } from '../rewrite-src/host/identity.mjs';
const controller = {...await identity(),authority:'synthetic'};
import { wireStatus } from './fixtures/rewrite-status.js';
const bound = vi.hoisted(() => ({ server: null as Server | null }));
// Exercise the real handlers and their Node bind arguments without opening a network service.
vi.mock('node:http', async (original) => {
  const actual = await original<typeof import('node:http')>();
  return { ...actual, createServer: (handler: any) => {
      const server = actual.createServer(handler);
      server.listen = vi.fn((port, host, ready) => {
        bound.server = server;
        server.address = () => ({ address: host, port, family: 'IPv4' });
        ready();
        return server;
      }) as typeof server.listen;
      server.close = ((done?: () => void) => { server.emit('close'); done?.(); return server; }) as typeof server.close;
      return server;
    } };
});
const reasons = {
  preparing: null, refused: null, pending: null, running: null, parked: 'attempt_failed', complete: 'completed',
  accepted_blocked: 'accepted_blocked', incomplete: 'command_missing', failed: 'review_irreparable',
  escalated: 'recovery_unknown', cancelled: 'cancelled',
} as const;
const states = Object.keys(reasons) as Array<keyof typeof reasons>;
function status(run: string, state: keyof typeof reasons = 'running'): RunStatusFile {
  return {
    ...wireStatus(run,state,'frontend:session_A'),host:{interpretation:[],boot:controller.boot,activation:{state:'active',owner:controller,checkedAt:null}},publishedAt:'2001-01-01T00:00:00Z',currentStage:state === 'running' ? 'repair' : null,focus:['running','parked'].includes(state) ? 'repair' : null,
    stopReason: reasons[state], journalCursor: 8, statusSince: 3,
  };
}
function put(root: string, run: string, value: unknown): void {
  const directory = join(root, 'runs', run);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'status.json'), JSON.stringify(value));
}
function get(server: Server, method = 'GET', path = '/', headers = {}): Promise<{
  code: number | undefined;
  headers: import('node:http').IncomingHttpHeaders;
  body: string;
}> {
  return new Promise(resolveResponse => {
    const request = { method, url: path, headers };
    if (method === 'CONNECT' || 'Upgrade' in headers) {
      server.emit(method === 'CONNECT' ? 'connect' : 'upgrade', request, { end: (raw: string) => {
          const lines = raw.split('\r\n'), code = Number(lines[0].split(' ')[1]);
          const parsed = Object.fromEntries(lines.slice(1).filter(line => line.includes(':'))
            .map(line => { const at = line.indexOf(':'); return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()]; }));
          resolveResponse({ code, headers: parsed, body: '' });
        } });
    }
    else {
      let code: number, resultHeaders: Record<string, string>;
      const response = { writeHead: (status: number, values: Record<string, string>) => {
          code = status;
          resultHeaders = Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]));
          return response;
        }, end: (body = '') => resolveResponse({ code, headers: resultHeaders, body }) };
      server.emit('request', request, response);
    }
  });
}
function inventory(root: string): unknown[] {
  return readdirSync(root).sort().map(name => {
    const file = join(root, name);
    const info = lstatSync(file);
    return info.isDirectory() ? [name, inventory(file)]
      : [name, info.mtimeMs, createHash('sha256').update(readFileSync(file)).digest('hex')];
  });
}
describe('approved read-only dashboard', () => {
  let temporary: string, roots: string[], servers: Server[], windows: JSDOM[];
  beforeEach(() => {
    temporary=mkdtempSync(join(tmpdir(),'rewrite-monitor-')); roots=[join(temporary,'A'),join(temporary,'B')];
    for(const root of roots) mkdirSync(join(root,'runs'),{recursive:true}); servers=[];windows=[];
  });
  afterEach(async()=>{
    for(const window of windows)window.window.close();
    await Promise.all(servers.map(server=>new Promise<void>(done=>server.close(()=>done()))));
    rmSync(temporary,{recursive:true,force:true});
  });
  async function start(storeRoots=roots):Promise<Server>{const server=await startMonitor({storeRoots,port:0});servers.push(server);return server;}
  function dom(html:string){const d=new JSDOM(html);windows.push(d);return d.window.document;}
  const at='2026-11-18T10:00:00Z';
  function stage(id:string,state='pending',purpose='work'):any{return {id,state,purpose,role:'author',after:purpose==='review'?['work']:[],goal:'Declared goal',instruction:'Opaque instruction',commands:[],revision:'Revision',attempts:0,lastEnding:null,verdict:null,startedAt:null,settledAt:null};}
  function dashboard(run='Run',state:keyof typeof reasons='parked'):RunStatusFile{
    const s=status(run,state);
    const {readiness,...host}=s.host;
    return {...s,version:4,host:{...host,boot:controller.boot,activation:{state:'active',owner:controller,checkedAt:null}},requester:'claude:3f2a9c1e',startedAt:at,lastActivityAt:'2026-11-18T12:00:00Z',
      ...(state==='complete'?{endedAt:'2026-11-18T12:00:00Z'}:{}),
      stages:[{...stage('work','settled','work'),startedAt:'2026-11-18T10:30:00Z',attempts:1,lastEnding:'delivered',segments:[{kind:'attempt',attempt:'Plan',invocation:1,startedAt:at,endedAt:'2026-11-18T10:01:00Z',ending:'delivered'}]},
        stage('review','pending','review'),{...stage('repair',state==='running'?'running':'pending'),attempts:1,lastEnding:'invalid_answer',summary:'Author summary verbatim <safe>.',segments:[
          {kind:'attempt',attempt:'Attempt',invocation:1,startedAt:'2026-11-18T10:01:00Z',endedAt:'2026-11-18T11:00:00Z',ending:'invalid_answer'},
          {kind:'pause',startedAt:'2026-11-18T11:00:00Z',endedAt:'2026-11-18T12:00:00Z'}]}]};
  }
  it.each([false, true])('public monitor serves the CLI default store without --store-root (FC_HOME=%s)', async fcHome => {
    const stateHome = join(temporary, 'state'), xdg = join(temporary, 'xdg');
    const root = join(fcHome ? stateHome : join(xdg, 'flowcrew'), 'store');
    put(root, 'DefaultStore', { ...dashboard('DefaultStore', 'complete'), title: 'Default store boundary witness' });
    vi.resetModules();
    vi.stubEnv('XDG_STATE_HOME', xdg);
    vi.stubEnv('FC_HOME', fcHome ? stateHome : undefined);
    vi.stubEnv('FLOWCREW_STORE_ROOT', undefined);
    const argv = process.argv, exitCode = process.exitCode;
    vi.spyOn(process, 'on').mockReturnValue(process);
    let published!: () => void;
    const ready = new Promise<void>(done => { published = done; });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      expect(String(chunk)).toBe('FlowCrew monitor: http://127.0.0.1:8795\n');
      published(); return true;
    });
    process.argv = [process.execPath, 'flowcrew', 'monitor'];
    const entry = import('../dist-rewrite/cli.js');
    try {
      await Promise.race([ready, entry.then(() => { throw Error('Monitor exited before printing its URL'); })]);
      const response = await get(bound.server!);
      expect(response.code).toBe(200);
      expect(response.body).toContain('Default store boundary witness');
      bound.server!.close();
      await entry;
      expect(process.exitCode).toBe(0);
    } finally {
      bound.server?.close();
      stdout.mockRestore();
      process.argv = argv; process.exitCode = exitCode;
      vi.unstubAllEnvs(); vi.restoreAllMocks();
    }
  });
  const now=Date.parse('2026-11-18T13:00:00Z');
  const card=(s:RunStatusFile,changes?:Changes)=>dom(runCard(s.run,s,now,'key',changes)).querySelector('article')!;
  const text=(node:Element,selector:string)=>node.querySelector(selector)?.textContent;
  it('groups every store into needs you, running and ended, newest end first, with unreadable runs last',async()=>{
    put(roots[0],'Named',{...dashboard('Named','running'),title:'Declared run title'});
    put(roots[0],'Older',{...dashboard('Older','cancelled'),endedAt:'2026-11-16T12:00:00Z'});
    put(roots[1],'Newer',{...dashboard('Newer','complete'),endedAt:'2026-11-18T12:00:00Z'});
    put(roots[1],'Paused',dashboard('Paused'));
    mkdirSync(join(roots[0],'runs','run_without_any_status_file'));
    const d=dom((await get(await start())).body);
    expect([...d.querySelectorAll('main > *')].map(node=>node.tagName==='H2'?node.textContent:text(node,'h3')))
      .toEqual(['Needs you','Paused','Running','Declared run title','Ended, newest first','Newer','Older','run_without_any_status_file']);
    expect(text(d.querySelector('article.unavailable')!,'.state')).toBe('No status');
    expect([...d.querySelectorAll('.sum a')].map(node=>node.textContent)).toEqual(['1Needs you','1Running']);
    expect(d.title).toBe('(1) FlowCrew');
  });
  it.each([2,3] as const)('shows migration guidance for a v%s snapshot without changing it',async version=>{
    put(roots[0],'Historical',{...status('Historical','complete'),version});
    const before=inventory(temporary),d=dom((await get(await start())).body);
    expect(text(d.querySelector('article')!,'.state')).toContain('needs migration or its original reader');
    expect(inventory(temporary)).toEqual(before);
  });
  it('a card that needs you says what is asked and how to reopen its session; other cards keep the entry under details',()=>{
    const reopen={remote:'https://claude.ai/code/session_A',command:"cd '/a b' && claude --resume 3f2a9c1e"};
    const parked=card({...dashboard(),reopen});
    expect(text(parked,'.state')).toBe('Stopped after a failed check, waiting for you');
    expect(text(parked,'.ask')).toContain(asked(dashboard()));
    expect(parked.querySelector('.ask a')!.getAttribute('href')).toBe(reopen.remote);
    expect(text(parked,'.ask .cmd code')).toBe(reopen.command);
    expect(parked.querySelector('.more .cmd')).toBeNull();
    const done=card({...dashboard('Done','complete'),reopen});
    expect(done.querySelector('.ask')).toBeNull();expect(text(done,'.more .cmd code')).toBe(reopen.command);
    expect(done.querySelector('.more')!.hasAttribute('hidden')).toBe(true);
    expect(text(card(dashboard()),'.ask')).toContain('flowcrew status');
  });
  it.each([
    ['backstop',{stopReason:'backstop'},'Stopped, waiting for you'],
    ['resume refused',{attention:{reason:'recovery_unknown',cause:'resume_refused',detail:'Refused'}},'Could not resume, waiting for you'],
    ['interruption',{status:'interrupted',interruption:{detail:'interrupted by restart',resume:'flowcrew resume R'}},'Interrupted by restart'],
    ['writing',{status:'complete',deliveryPending:[controller]},'Writing the result'],
  ] as const)('state in plain words: %s',(_name,extra,words)=>{
    expect(text(card({...dashboard(),...extra} as RunStatusFile),'.state')).toBe(words);
  });
  it('counts attempts across rounds, names a review, and says who is working with the last signal',()=>{
    const s=dashboard('Live','running');
    expect(text(card(s),'.state')).toBe('Working on attempt 2');
    expect(text(card({...s,stages:[{...stage('work','running'),attempts:1}],focus:'work'}),'.state')).toBe('Working on the first attempt');
    const gate=card({...s,stages:[{...stage('review','running','review'),attempts:1}],focus:'review'});
    expect(text(gate,'.state')).toBe('Being reviewed');expect(text(gate,'.activity')).toContain('Review under way');
    const live=card({...s,activity:[{invocation:{charge:'work',address:{kind:'stage',run:s.run,stage:'repair',attempt:'A',invocation:1}},
      source:'command',command:'Unit',stage:'repair',state:'current',lastEventAt:at,lastTool:null,summary:null,toolRunning:true,observation:'progress'}]});
    expect(text(live,'.activity')).toContain('Running the check: Unit');
    expect(live.querySelector('.activity time')!.getAttribute('datetime')).toBe(at);
    expect(live.querySelector('.files')).toBeNull();
  });
  it('quiet work and a command past its limit need you, each under its own words',async()=>{
    const s=dashboard('Limited','running');
    const limited={...s,attention:{reason:'command_limit' as const,cursor:8,detail:'command Long passed its time limit'}};
    expect(needsYou(s)).toBe(false);expect(needsYou(limited)).toBe(true);
    expect(text(card(limited),'.state')).toBe('A command is past its time limit');expect(text(card(limited),'.more')).toContain('command Long passed');
    const quiet=card({...s,commandActivity:[{command:'Unit',stage:'repair',state:'quiet',notice:{cursor:8,message:'no observed progress for 10 min'}}]});
    expect(text(quiet,'.state')).toBe('Nothing has happened for 10 minutes');expect(text(quiet,'.ask')).toContain('command Unit; stage repair');
  });
  const checked=(...progress:['Unit'|'Final','passed'|'failed'|'running'|'not_started'][]):any=>({...stage('work','running'),attempts:1,commands:progress.map(([id])=>id),commandProgress:progress.map(([command,state])=>({command,state}))});
  it.each([
    ['declared',{stages:[{...stage('work'),commands:['Unit']}]},'Check not run yet (1 command declared)'],
    ['running',{stages:[checked(['Unit','passed'],['Final','running'])]},'Check running (1 of 2 passed)'],
    ['failing stage result',{stages:[checked(['Unit','passed'],['Final','failed'])]},'Check failed (Final failed)'],
    ['exit codes after the end',{stages:[checked(['Unit','passed'])],checks:[{id:'Unit',exit:7}]},'Check failed (Unit exited 7)'],
    ['several failures',{stages:[stage('work')],checks:[{id:'Unit',exit:7},{id:'Final',exit:1}]},'Check failed (2 of 2 commands failed)'],
    ['all passed',{stages:[stage('work')],checks:[{id:'Unit',exit:0},{id:'Final',exit:0}]},'Check passed (2 of 2)'],
    ['no result for the delivered tree',{status:'cancelled',stages:[stage('work')],checks:[{id:'Unit',exit:null}]},'Check not run (1 command declared)'],
    ['a review after a passing check',{stages:[{...stage('work','settled'),commands:['Unit']}],lastCheck:{round:2,checks:[{id:'Unit',exit:0}]}},'Check passed (Unit, round 2)'],
    ['a later round after a failing check',{stages:[checked(['Unit','not_started'],['Final','not_started'])],lastCheck:{round:1,checks:[{id:'Unit',exit:0},{id:'Final',exit:null}]}},'Check failed (Final failed, round 1)'],
    ['the next check once it runs',{stages:[checked(['Unit','running'])],lastCheck:{round:1,checks:[{id:'Unit',exit:0}]}},'Check running (0 of 1 passed)'],
    ['a run stopped in a later round',{status:'parked',stages:[stage('work')],checks:[{id:'Unit',exit:null}],lastCheck:{round:1,checks:[{id:'Unit',exit:0}]}},'Check passed (Unit, round 1)'],
    ['none declared',{stages:[stage('work')]},'No check declared'],
  ] as const)('check line: %s',(_name,extra,words)=>{
    expect(text(card({...dashboard('Checks','running'),...extra} as RunStatusFile),'.check')).toBe(words);
  });
  it.each([
    ['rejected',{verdict:'rejected_repairable',summary:'Broken <b>here</b>'},{},'Review rejected: Broken <b>here</b>'],
    ['accepted with notes',{verdict:'accepted'},{advisoryFindings:[{text:'Look',criterionIds:[]}]},'Review accepted, 1 note: Look'],
    ['accepted',{verdict:'accepted'},{},'Review accepted, no findings'],
    ['no answer',{verdict:null},{advisoryFindings:[{text:'No usable answer',criterionIds:[]}]},'Review gave no answer'],
    ['only notes',{verdict:null},{lastReview:{round:1,failures:0,notes:3},reviewFindings:[{text:'Review note: Look',command:'',output:''}]},'Reviewed: no failure, 3 notes (round 1)'],
    ['nothing',{verdict:null},{lastReview:{round:1,failures:0,notes:0}},'Reviewed: no failure, 0 notes (round 1)'],
    ['never attempted',{attempts:0},{advisoryFindings:[{text:'None was attempted',criterionIds:[]}]},'Not reviewed'],
  ] as const)('review line: %s',(_name,gate,extra,words)=>{
    const s={...dashboard('Reviewed','complete'),checks:[{id:'Unit',exit:0}],stages:[{...stage('review','settled','review'),attempts:1,...gate}],...extra} as RunStatusFile;
    expect(text(card(s),'.check')).toBe(`Check passed (Unit) · ${words}`);expect(card(s).querySelector('.check .cl b b')).toBeNull();
  });
  it('shows every review finding by its reason and command without opening Details, and folds only its output',()=>{
    const findings=[{text:'Review failure: Drops <input>',command:'node probe.mjs',output:'Traceback: /store/x'},
      {text:'Review failure: Keeps stale rows',command:'node stale.mjs',output:'2 rows left'},{text:'Review note: Untested on Windows',command:'',output:''}];
    const s={...dashboard('Reviewed','complete'),lastReview:{round:2,failures:2,notes:1},advisoryFindings:[...findings.map(({text})=>({text,criterionIds:[]})),{text:'A later review gave no usable answer.',criterionIds:[]}],
      reviewFindings:findings,stages:[{...stage('review','settled','review'),attempts:1}]} as RunStatusFile;
    const shown=card(s),details=shown.querySelector('.more')!;
    expect(text(shown,'.check')).toContain('Reviewed: 2 failures, 1 note (round 2)');expect(shown.querySelector('.check .rej')).not.toBeNull();
    expect([...details.querySelectorAll('.notes li')].map(node=>node.textContent)).toEqual(['A later review gave no usable answer.']);
    details.remove();
    const items=[...shown.querySelectorAll('[data-key="findings"] li')];
    expect(items.map(item=>item.firstChild!.textContent)).toEqual(findings.map(({text})=>text));
    expect(items.map(item=>item.querySelector('code')?.textContent)).toEqual(['node probe.mjs','node stale.mjs',undefined]);
    const folded=[...shown.querySelectorAll('.fold[hidden]')];
    expect(folded.map(node=>node.textContent)).toEqual(['Traceback: /store/x','2 rows left']);
    expect(folded.map(node=>node.id)).toEqual(items.slice(0,2).map(item=>item.querySelector('button')!.getAttribute('aria-controls')));
    folded.forEach(node=>node.remove());
    expect(shown.textContent).toContain('node stale.mjs');expect(shown.textContent).not.toContain('Traceback');
  });
  it('lists the changed files of a delivery largest first, five at a time, and what went outside the project',()=>{
    const files=Array.from({length:7},(_,index)=>({path:`src/f${index}.ts`,added:index*1000,deleted:1}));
    const block=card(dashboard('Done','complete'),{files,outside:['/elsewhere/report']}).querySelector('.files')!;
    expect(text(block,'.fh')).toBe('7 files changed+21,000−7');
    expect([...block.querySelectorAll('.fl:not([hidden]) .path')].map(node=>node.textContent)).toEqual(['src/f6.ts','src/f5.ts','src/f4.ts','src/f3.ts','src/f2.ts']);
    expect(text(block,'.when-shut')).toBe('Show 2 more files');expect(text(block,'.outside')).toContain('/elsewhere/report');
    expect(text(card(dashboard('Done','complete'),{files:[],outside:[]}),'.files')).toBe('No project files changed');
  });
  it('reads changed files from the written delivery, odd names included, and shows none for an unreadable one',async()=>{
    const directory=join(temporary,'delivery');mkdirSync(directory);
    writeFileSync(join(directory,'manifest.json'),JSON.stringify({outputs:[{path:'/elsewhere/report',archive:'external/0'},{path:'a',archive:'project/a'}]}));
    writeFileSync(join(directory,'changes.patch'),'diff --git "a/t\\303\\251 x.txt" "b/t\\303\\251 x.txt"\nnew file mode 100644\n--- /dev/null\n+++ "b/t\\303\\251 x.txt"\n@@ -0,0 +1,2 @@\n+one\n+two\n');
    put(roots[0],'Read',{...dashboard('Read','complete'),deliveryPaths:{directory,patch:join(directory,'changes.patch')}});
    put(roots[0],'Lost',{...dashboard('Lost','cancelled'),reclaimed:{at,delivery:join(temporary,'absent')}});
    const d=dom((await get(await start())).body),article=(run:string)=>d.querySelector(`[data-key="0-${run}"]`)!;
    expect(text(article('Read'),'.fl li')).toBe('té x.txt+2−0');expect(text(article('Read'),'.outside')).toBe('Also wrote outside the project: /elsewhere/report');
    expect(article('Lost').querySelector('.files')).toBeNull();
  });
  it('shows elapsed time with the end, and tokens; a missing fact is said or left out, never invented',()=>{
    const usage={...dashboard().usage,input:13_000_000,cached:12_500_000,output:81_000};
    expect(text(card({...dashboard('Done','complete'),usage}),'.foot')).toBe('Elapsed 1h 30m · ended 2026-11-18T12:00:00ZTokens 13.0M in (12.5M cached) · 81k outDetails');
    expect(text(card(dashboard('Live','running')),'.foot')).toBe('Elapsed 2h 30mTokens not reported yetDetails');
    expect(text(card({...dashboard('Unstarted','cancelled'),endedAt:at,stages:[stage('work')]}),'.foot')).toBe(`ended ${at}Tokens not reportedDetails`);
    for(const state of states){const old=card(status(`run_${state}`,state));expect(old.querySelector('time,.files,table')).toBeNull();expect(text(old,'.state')).toBeTruthy();}
  });
  it('one details block holds the stop, review, notes, steps, checkpoints, held space and receipts',()=>{
    const s=dashboard('Failed','failed');
    const more=card({...s,attention:{reason:'review_irreparable',detail:'Line one\n<safe>'},heldBytes:1_500_000_000,checkpoints:{count:2,latestAt:at},
      advisoryFindings:[{text:'Look',criterionIds:['C1']}],guidance:[{guide:'g',state:'pending'}],checks:[{id:'Unit',exit:7}],
      stages:[s.stages![0]!,{...s.stages![1]!,state:'settled',attempts:1,verdict:'rejected_repairable',summary:'Full review'},{...s.stages![2]!,state:'settled'}],
      notification:{...s.notification,delivery:{result:'accepted',state:'failed',detail:'accepted by codex'}}}).querySelector('.more')!;
    for(const words of ['Line one\n<safe>','Full review','Look (C1)','Unit exited 7','2 checkpoints saved','1 guidance message queued','Holds 1.50 GB until it is landed','Message to the launching session: accepted (failed): accepted by codex'])
      expect(more.textContent).toContain(words);
    expect([...more.querySelectorAll('tbody tr')].map(row=>[...row.children].map(cell=>cell.textContent))).toEqual([
      ['Work','done','1','1m'],['Review','rejected','1','—'],['Repair','invalid answer','1 (1 without an answer)','59m']]);
    expect(text(card({...s,heldSpacePending:true}),'.more')).toContain('not measured yet');
  });
  it('a destination that failed is visible on the card without opening details',()=>{
    const s=dashboard('Told','complete'),outcome=(result:'accepted'|'failed')=>({result,state:'complete',detail:'sh exited with 3'});
    expect(text(card({...s,notification:{...s.notification,channel:outcome('failed')}}),'.fail')).toBe('Notification command failed: sh exited with 3');
    expect(card({...s,notification:{...s.notification,channel:outcome('accepted')}}).querySelector('.fail')).toBeNull();
  });
  it('serves only GET on every route, including the former real cancel URL, without store changes',async()=>{
    put(roots[0],'Run',dashboard());put(roots[0],'Bad',{});const before=inventory(temporary),server=await start();
    expect(server.listen).toHaveBeenCalledWith(0,'127.0.0.1',expect.any(Function));
    for(const method of METHODS.filter(m=>m!=='GET'))for(const path of ['/','/cancel','/cancel/0/Run']){
      const r=await get(server,method,path,{host:'127.0.0.1',origin:'http://127.0.0.1'});
      expect(r.code,method+' '+path).toBe(405);expect(r.headers.allow).toBe('GET');
    }
    for(const path of ['/cancel/0/Run','/status.json','/../../status.json'])expect((await get(server,'GET',path)).code).toBe(404);
    const r=await get(server);
    for (const root of roots) expect(r.body).not.toContain(root);
    expect(r.body).not.toContain('class="cancel"');expect(r.body).not.toContain("method:'POST'");
    expect(inventory(temporary)).toEqual(before);
  });
  it('reports malformed, unavailable, mismatched and aliased status carriers without opening journal data',async()=>{
    for(const [run,value] of [['Bad',{}],['Mismatch',status('Other')],['Old',dashboard('Old')]] as const)put(roots[0],run,value);
    renameSync(join(roots[0],'runs/Old/status.json'),join(temporary,'outside.json'));
    symlinkSync(join(temporary,'outside.json'),join(roots[0],'runs/Old/status.json'));
    symlinkSync(join(roots[0],'runs/Bad'),join(roots[0],'runs/Alias'));
    const d=dom((await get(await start())).body);expect(d.querySelectorAll('.unavailable')).toHaveLength(3);
    expect(d.querySelector('main time')).toBeNull();
  });
  it('escapes untrusted text and gives each inline program its CSP hash',async()=>{
    const unsafe='<img src=x onerror=alert(1)>';mkdirSync(join(roots[0],'runs',unsafe));
    const r=await get(await start()),d=dom(r.body);
    expect(d.querySelector('article h3')!.textContent).toBe(unsafe);expect(d.querySelector('img')).toBeNull();
    for(const e of d.querySelectorAll('script,style'))expect(r.headers['content-security-policy']).toContain("'sha256-"+createHash('sha256').update(e.textContent!).digest('base64')+"'");
    expect(r.headers['content-security-policy']).toContain("form-action 'none'");
  });
  it.each(['Asia/Tokyo','America/New_York'])('polls with local clocks in %s and retains expansion, focus, theme and facts',async zone=>{
    const at='2026-11-18T14:22:19Z',later='2026-11-18T15:22:19Z';
    put(roots[0],'Run',{...dashboard(),checkpoints:{count:1,latestAt:at}});const server=await start(),first=(await get(server)).body;
    put(roots[0],'Run',{...dashboard(),checkpoints:{count:1,latestAt:later},attention:{reason:'attempt_failed',detail:'New raw message'}});
    let publication=(await get(server)).body,fail=false;
    const timeouts:Array<()=>Promise<void>>=[],intervals:Array<()=>void>=[],calls:unknown[]=[];
    const expected=(at:string)=>new Intl.DateTimeFormat('en-US',{timeZone:zone,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at)).replace(',','');
    vi.stubEnv('TZ',zone);
    const browser=new JSDOM(first,{url:'http://localhost/',runScripts:'dangerously',beforeParse(w){
      w.matchMedia=(()=>({matches:false})) as any;
      w.setTimeout=((callback:()=>Promise<void>)=>{timeouts.push(callback);return 1;}) as any;
      w.setInterval=((callback:()=>void)=>{intervals.push(callback);return 1;}) as any;
      w.fetch=async(...args)=>{calls.push(args);if(fail)throw Error('Unavailable');return {ok:true,text:async()=>publication} as Response;};
    }});windows.push(browser);const d=browser.window.document,card=d.querySelector('article')!,button=card.querySelector<HTMLElement>('.det')!,body=card.querySelector('.more')!;
    expect(d.querySelector('main time[data-clock]')!.textContent).toBe(expected(at));
    button.click();button.focus();d.getElementById('theme')!.click();button.focus();
    expect(button.getAttribute('aria-expanded')).toBe('true');expect(body.hasAttribute('hidden')).toBe(false);
    expect(d.documentElement.dataset.theme).toBe('light');expect(timeouts).toHaveLength(1);
    await timeouts.shift()!();expect(calls).toEqual([['/',{method:'GET',cache:'no-store'}]]);
    expect(d.querySelector('article')).toBe(card);expect(d.activeElement).toBe(button);expect(body.hasAttribute('hidden')).toBe(false);
    expect(d.querySelector('main time[data-clock]')!.textContent).toBe(expected(later));
    expect(d.body.textContent).toContain('New raw message');expect(d.documentElement.dataset.theme).toBe('light');
    put(roots[0],'Run',dashboard('Run','complete'));publication=(await get(server)).body;
    await timeouts.shift()!();expect(d.querySelector('article')).toBe(card);expect(d.activeElement).toBe(button);
    expect(card.querySelector('.more')).toBe(body);expect(body.hasAttribute('hidden')).toBe(false);
    fail=true;await timeouts.shift()!();expect(d.getElementById('poll-health')!.textContent).toContain('Cannot refresh, showing ');
    expect(card.getAttribute('data-status')).toBe('complete');intervals[0]();
    expect(d.querySelector('.foot')!.textContent).toContain(' · ended '+expected('2026-11-18T12:00:00Z'));
    expect(timeouts).toHaveLength(1);vi.unstubAllEnvs();
  });
  it('validates explicit roots, host and port',async()=>{
    for(const config of [{storeRoots:[],port:0},{storeRoots:[''],port:0},{storeRoots:roots,port:-1},{storeRoots:roots,port:65536},{storeRoots:roots,port:1.5},{storeRoots:roots,port:0,host:''}])await expect(startMonitor(config)).rejects.toThrow();
    const before=inventory(temporary);const d=dom((await get(await start([roots[0],join(temporary,'missing')]))).body);
    expect(d.body.textContent).toContain('Store 2 is unavailable.');expect(dom((await get(await start([roots[0]]))).body).body.textContent).toContain('No runs yet.');expect(inventory(temporary)).toEqual(before);
  });
});
