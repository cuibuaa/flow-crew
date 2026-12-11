import { JSDOM } from 'jsdom';
import { createHash } from 'node:crypto';
import { lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { METHODS } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { runCard, summary } from '../rewrite-monitor/view.js';
import { currentStatus } from '../rewrite-src/contract/status.mjs';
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
  accepted_blocked: 'accepted_blocked', incomplete: 'command_missing', failed: 'gate_irreparable',
  escalated: 'recovery_unknown', cancelled: 'cancelled',
} as const;
const states = Object.keys(reasons) as Array<keyof typeof reasons>;
function status(run: string, state: keyof typeof reasons = 'running'): RunStatusFile {
  return {
    ...wireStatus(run,state,'frontend:session_A'),host:{interpretation:[],boot:controller.boot,activation:{state:'active',owner:controller,checkedAt:null}},publishedAt:'2001-01-01T00:00:00Z',currentStage:state === 'running' ? 'repair' : null,focus:['running','parked'].includes(state) ? 'repair' : null,
    gates: [
      { stage: 'progress_A', attempt: 'attempt_A', scope: 'delivery', outcome: 'accepted',
        answer: { path: 'evidence/progress.json', sha256: 'a'.repeat(64) }, cursor: 1 },
      ...(['accepted', 'accepted_blocked', 'rejected_repairable', 'rejected_irreparable'] as const)
        .map((outcome, index) => ({ stage: 'delivery_A', attempt: `attempt_${index}`, scope: 'delivery' as const,
        outcome, result: `label_${index}`, answer: { path: 'evidence/final.json', sha256: 'b'.repeat(64) }, cursor: 2 })),
    ],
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
  function stage(id:string,state='pending',purpose='work'):any{return {id,state,purpose,role:'author',after:purpose==='gate'?['work']:[],goal:'Declared goal',instruction:'Opaque instruction',commands:[],revision:'Revision',attempts:0,lastEnding:null,verdict:null,startedAt:null,settledAt:null};}
  function dashboard(run='Run',state:keyof typeof reasons='parked'):RunStatusFile{
    const s=status(run,state);
    const {readiness,...host}=s.host;
    return {...s,version:4,host:{...host,boot:controller.boot,activation:{state:'active',owner:controller,checkedAt:null}},requester:'claude:3f2a9c1e',startedAt:at,lastActivityAt:'2026-11-18T12:00:00Z',
      ...(state==='complete'?{endedAt:'2026-11-18T12:00:00Z'}:{}),
      stages:[{...stage('work','settled','work'),attempts:1,lastEnding:'delivered',segments:[{kind:'attempt',attempt:'Plan',invocation:1,startedAt:at,endedAt:'2026-11-18T10:01:00Z',ending:'delivered'}]},
        stage('gate','pending','gate'),{...stage('repair',state==='running'?'running':'pending'),attempts:1,lastEnding:'invalid_answer',summary:'Author summary verbatim <safe>.',segments:[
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
  it('renders declared titles, one ended heading and compact missing-status rows with short ids',async()=>{
    vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-11-18T13:00:00Z'));
    try {
      put(roots[0],'Named',{...dashboard('Named','running'),title:'Declared run title'});
      put(roots[0],'Old',{...dashboard('Old','cancelled'),endedAt:'2026-11-18T12:00:00Z'});
      put(roots[0],'Ancient',{...dashboard('Ancient','complete'),endedAt:'2026-11-16T12:00:00Z'});
      mkdirSync(join(roots[0],'runs','run_without_any_status_file'));
      const d=dom((await get(await start())).body);
      expect(d.querySelector('h2')!.textContent).toBe('Declared run title');
      expect(d.querySelectorAll('.label')).toHaveLength(1);
      expect(d.querySelectorAll('article.row')).toHaveLength(3);
      expect(d.querySelector('article.unavailable h3')!.textContent).toBe('run_without_any_');
      expect(d.querySelector('article.unavailable .unknown-state')!.textContent).toBe('No status');
      expect([...d.querySelectorAll('.sum b')].map(n=>n.textContent)).toEqual(['0','1','1','unmeasured']);
    } finally {vi.restoreAllMocks();}
  });
  it('shows the space held by ended runs that are not landed: a header total and the bytes on each ended row; landed and unmeasured runs add nothing, and an escalated run is shown like any other the status holds',async()=>{
    const now=Date.parse('2026-11-18T13:00:00Z');
    const values=[
      {...dashboard('Failed','failed'),endedAt:'2026-11-18T12:00:00Z',heldBytes:1_500_000_000},
      {...dashboard('Cancelled','cancelled'),endedAt:'2026-11-18T12:00:00Z',heldBytes:250_000_000},
      {...dashboard('Landed','complete'),endedAt:'2026-11-18T12:00:00Z',reclaimed:{at:'2026-11-18T12:30:00Z',delivery:'/synthetic/delivery'}},
      {...dashboard('Escalated','escalated'),endedAt:'2026-11-18T12:00:00Z',heldBytes:50_000_000},
      {...dashboard('Unmeasured','failed'),heldSpacePending:true},
      {...dashboard('Live','running')},
    ];
    const d=dom(`<nav class="sum">${summary(values,now,false)}</nav>`+values.map(value=>runCard(value.run,value,now,'0-'+value.run)).join(''));
      const held=d.querySelector('.sum a[data-held]')!;
      expect(held.getAttribute('data-held')).toBe('1800000000');
      expect(held.querySelector('b')!.textContent).toBe('1.80 GB');
      expect(held.getAttribute('data-tip')).toBe('Space held by 3 ended runs not yet landed: 1.80 GB; incomplete: some runs are unavailable or unmeasured');
      expect(held.textContent).toContain('incomplete');
      const rows=Object.fromEntries([...d.querySelectorAll('article.row')].map(row=>[row.getAttribute('data-key')!.slice(2),row.textContent!]));
      expect(rows.Failed).toContain('1.50 GB held');expect(rows.Cancelled).toContain('250 MB held');
      expect(rows.Landed).not.toContain(' held');expect(rows.Unmeasured).toContain('held · unmeasured');
      const live=[...d.querySelectorAll('article.run')].map(card=>[card.getAttribute('data-key')!.slice(2),card.textContent!]);
      expect(Object.fromEntries(live).Escalated).toContain('50 MB held');expect(Object.fromEntries(live).Live).not.toContain(' held');
  });
  it('marks an entirely unmeasured ended total incomplete',async()=>{
    expect(summary([{...dashboard('Old','cancelled'),heldSpacePending:true}],Date.now(),false)).toContain('held · incomplete');
  });
  it.each([2,3] as const)('shows migration guidance for a v%s snapshot without changing it',async version=>{
    put(roots[0],'Historical',{...status('Historical','complete'),version});
    const before=inventory(temporary),d=dom((await get(await start())).body);
    expect(d.querySelector('.unknown-state')!.textContent).toContain('needs migration or its original reader');
    expect(d.querySelector('.bar')).toBeNull();expect(inventory(temporary)).toEqual(before);
  });
  it.each([true,false])('shows needs-you state, short owner and tooltips (bound=%s)',async bound=>{
    const s=dashboard();const {requester:_requester,...rest}=s;
    const value=bound?s:{...rest,notification:{...s.notification,session:'unbound' as const}};
    const d=dom(runCard(s.run,value,Date.now(),'key')),card=d.querySelector('article')!;
    expect(card.querySelector('.r3 .status')!.textContent).toBe('Check not passed');
    expect(card.querySelector('.goto')!.textContent).toBe(bound?'Claude Code · 3f2a…':'No session');
    expect(card.querySelector('.goto use')!.getAttribute('href')).toBe('#i-arrow');
    expect(card.querySelectorAll('.goto use')[1].getAttribute('href')).toBe(bound?'#i-bell':'#i-belloff');
    expect(card.querySelector('.goto')!.getAttribute('data-tip')).toContain(bound?'3f2a9c1e':'flowcrew status');
    expect(card.querySelector('.more-body')!.hasAttribute('hidden')).toBe(true);
    expect(card.querySelectorAll('.bar .node')).toHaveLength(3);
    expect(card.querySelectorAll('.bar .node.sq')).toHaveLength(1);
    expect(card.querySelector('.under')!.textContent).toBe('Repair3/3');
    expect(card.querySelectorAll('.bar .p.x')).toHaveLength(1);
    expect(card.querySelectorAll('.bar .p.gap')).toHaveLength(1);
    expect(card.querySelector('.bar .p.x')!.getAttribute('style')).toBe('flex:3540000 1 0');
    expect(card.querySelector('.bar .p.gap')!.getAttribute('style')).toBe('flex:3600000 1 0');
    expect(card.querySelector('.res')!.textContent).toBe('');
    expect(card.querySelectorAll('.res')[2].textContent).toBe('Author summary verbatim <safe>.');
    expect(card.querySelector('safe')).toBeNull();
    expect(card.querySelector('.goto')!.getAttribute('data-tip')).toContain('delivery unobserved');
  });
  it('formats stage kinds and renders recorded checkpoint, attention and park facts',async()=>{
    const base=dashboard('Facts');
    const file={...base,checkpoints:{count:4,latestAt:'2026-11-18T14:22:19Z'},
      stopReason:'recovery_unknown',attention:{reason:'recovery_unknown',condition:null,cause:'resume_refused',detail:'Paused / arbitrary prose <safe>'},
      stages:base.stages!.map((st,i)=>({...st,state:i===2?'pending':st.state}))};
    const d=dom(runCard(base.run,currentStatus(file),Date.now(),'key'));
    expect([...d.querySelectorAll('.nm b')].map(n=>n.textContent)).toEqual(['Work','Gate','Repair']);
    expect([...d.querySelectorAll('.nm small')].map(n=>n.textContent)).toEqual(['Work','Review','Work']);
    expect(d.querySelector('tbody tr')!.getAttribute('data-tip')).toContain('author');
    expect(d.querySelector('.r3 .status')!.textContent).toBe('Resume refused');
    expect(d.querySelector('.why time')!.getAttribute('datetime')).toBe(file.checkpoints.latestAt);
    expect(d.querySelector('.meter .note')).toBeNull();
    expect(dom(runCard(base.run,currentStatus({...file,attention:{...file.attention,cause:undefined,detail:'Resume refused is only prose'}}),Date.now(),'key')).querySelector('.r3 .status')!.textContent).toBe('Paused');
    const limited={...file,stopReason:'backstop' as const,attention:{reason:'backstop' as const,condition:'failure' as const,detail:'Limit recorded'},
      backstop:{...base.backstop,failureSuffix:4,condition:'failure' as const,pausedAt:file.checkpoints.latestAt}};
    const backstop=dom(runCard(base.run,currentStatus(limited),Date.now(),'key'));
    expect(backstop.querySelector('.r3 .status')!.textContent).toBe('Paused at run limit');
    expect(backstop.querySelector('.meter.s-wait .note time')!.getAttribute('datetime')).toBe(file.checkpoints.latestAt);
    expect(dom(runCard(base.run,{...base,checkpoints:{count:1,latestAt:null}},Date.now(),'key')).querySelector('.why')!.textContent).toContain('Work is safe: 1 checkpoint saved.');
    const fresh=dom(runCard(base.run,{...base,checkpoints:{count:0,latestAt:null}},Date.now(),'key')).querySelector('.why')!.textContent;
    expect(fresh).toContain('No checkpoint saved yet.');expect(fresh).not.toContain('Work is safe');
    const old=dom(runCard(base.run,base,Date.now(),'key'));
    expect(old.querySelector('.r3 .status')!.textContent).toBe('Check not passed');
    expect(old.querySelector('.why')!.textContent).not.toContain('checkpoints saved');
    expect(old.querySelector('.meter .note')).toBeNull();
  });
  it('renders the published focus without inferring one from stage disposition',async()=>{
    const s=dashboard();
    const d=dom(runCard(s.run,{...s,focus:'gate'},Date.now(),'key'));
    expect(d.querySelector('[aria-current="step"]')!.getAttribute('data-stage')).toBe('gate');
    expect(d.querySelector('.under')!.textContent).toBe('Gate2/3');
    const empty=dom(runCard(s.run,{...s,focus:null},Date.now(),'key'));
    expect(empty.querySelector('[aria-current="step"],.under')).toBeNull();
  });
  it('displays v4 journal stage facts as needs-correction through the server',async()=>{
    const s=dashboard('Correction','complete'),{readiness,...host}=s.host;
    const value={...s,version:4 as const,host,focus:'repair',
      stages:s.stages!.map(row=>row.id==='repair'?{...row,state:'pending' as const}:row)};
    put(roots[0],s.run,value);
    const before=inventory(temporary),response=await get(await start()),d=dom(response.body);
    expect(response.code).toBe(200);
    expect(d.querySelector('[data-stage="repair"]')!.classList.contains('s-wait')).toBe(true);
    expect(d.querySelectorAll('tbody tr')[2].classList.contains('s-wait')).toBe(true);
    expect(inventory(temporary)).toEqual(before);
  });
  it.each(['delivered','cancelled','invalid_answer','work_failed','technical_failure','auth','refused',
    'input_too_large','quota','duration','isolation_failure','closure_unknown','provider_unknown'] as const)(
    'uses one %s disposition in the track, details and stage tone',async ending=>{
      const s=dashboard('Ending','complete'),tone=ending==='delivered'?'dlv':ending==='cancelled'?'off':['invalid_answer'].includes(ending)?'wait':'bad';
      const value={...s,stages:[{...stage('repair','settled'),attempts:1,lastEnding:ending,segments:[
        {kind:'attempt',attempt:'One',invocation:1,startedAt:at,endedAt:'2026-11-18T10:01:00Z',ending}]}]};
      const d=dom(runCard(s.run,value,Date.now(),'key'));
      expect(d.querySelector(`.bar .stg.s-${tone} .p.s-${tone}`)).not.toBeNull();
      expect(d.querySelector(`tbody tr.s-${tone} .tally use`)!.getAttribute('href')).toBe(`#i-${tone}`);
      expect(d.querySelectorAll('.bar .p.x')).toHaveLength(['bad','wait'].includes(tone)?1:0);
    });
  it('renders a running gate from declared per-command facts, with current command position and moving stripes',async()=>{
    const s=dashboard('Checks','running');
    const gate={...stage('gate','running','gate'),commands:['Unit','Integration','Final'],attempts:1,
      segments:[{kind:'attempt',attempt:'Gate',invocation:1,startedAt:at,endedAt:null}],commandProgress:[
        {command:'Unit',state:'passed'},{command:'Integration',state:'running'},{command:'Final',state:'not_started'}]};
    const d=dom(runCard(s.run,{...s,focus:'gate',stages:[gate]},Date.now(),'key'));
    expect(d.querySelectorAll('.ck')).toHaveLength(3);expect(d.querySelector('.ckn')!.textContent).toBe('2/3');
    expect(d.querySelector('.ck.s-run')!.getAttribute('data-tip')).toContain('Integration');
    expect(d.querySelector('.bar .p.live')).not.toBeNull();expect(d.querySelector('.curlab')!.textContent).toBe('Gate1/1');
  });
  it('renders live author progress before exit, escapes it, and leaves historical activity absent',async()=>{
    const {runCard}=await import('../dist-monitor/rewrite-monitor/view.js');
    const s=dashboard('Live','running'),now=Date.parse('2026-11-18T12:03:00Z');
    const live={...s,activity:[{invocation:{charge:'work' as const,address:{kind:'stage' as const,run:s.run,stage:'repair',attempt:'LiveAttempt',invocation:1}},
      source:'author' as const,stage:'repair',state:'current' as const,lastEventAt:'2026-11-18T12:00:00Z',lastTool:'Bash',summary:'npm test <untrusted>',toolRunning:true,observation:'progress' as const}]};
    const d=dom(runCard(live.run,live,now,'key'));
    expect(d.querySelectorAll('.res')[2].textContent).toContain('running Bash: npm test <untrusted> · last progress 3m ago');
    expect(d.querySelector('.under')!.textContent).toContain('running Bash: npm test <untrusted>');
    expect(d.querySelector('untrusted')).toBeNull();
    const quiet={...live,activity:live.activity.map(item=>({...item,observation:'quiet' as const,notice:{cursor:8,message:'no observed progress for 10 min' as const}}))};
    expect(dom(runCard(quiet.run,quiet,now,'key')).querySelector('.r3')?.textContent).toContain('No observed progress');
    expect(dom(runCard(s.run,s,now,'key')).querySelectorAll('.res')[2].textContent).toBe('Author summary verbatim <safe>.');
  });
  it('a running command past its time limit needs you, under its own label and with its own detail',async()=>{
    const {runCard,needsYou}=await import('../dist-monitor/rewrite-monitor/view.js');
    const s=dashboard('Limited','running'),now=Date.parse('2026-11-18T12:03:00Z');
    const detail='command Long passed its time limit (600000 ms) and is still running; leave it to finish, or flowcrew cancel Limited';
    const limited={...s,attention:{reason:'command_limit' as const,cursor:8,condition:null,detail}};
    expect(needsYou(s)).toBe(false);expect(needsYou(limited)).toBe(true);
    const d=dom(runCard(limited.run,limited,now,'key')).querySelector('.r3')!;
    expect(d.textContent).toContain('Past its time limit');expect(d.textContent).not.toContain('No observed progress');
    expect(d.querySelector('.status')!.getAttribute('data-tip')).toContain('flowcrew cancel Limited');
  });
  it('uses requester prefix as a closed mapping and leaves other declared kinds verbatim',async()=>{
    const d=dom([['Codex','codex:abcd-more'],['Other','tool:efgh-more'],['Prototype','constructor:ijkl-more']]
      .map(([run,requester])=>runCard(run,{...dashboard(run),requester},Date.now(),run)).join(''));
    expect([...d.querySelectorAll('.goto')].map(n=>n.textContent)).toEqual(['Codex · abcd…','tool · efgh…','constructor · ijkl…']);
  });
  it.each(['refused','complete','accepted_blocked','incomplete','failed','cancelled'] as const)('keeps an ended %s run on one row with a mini track and collapsed details',async state=>{
    const value=dashboard('Done',state),d=dom(runCard('Done',value,Date.now(),'key')),row=d.querySelector('article')!;
    expect(row.classList.contains('row')).toBe(true);expect(row.querySelector('.r1 .bar.mini')).not.toBeNull();
    if(state==='complete')expect(row.querySelector('.fresh')!.textContent).toMatch(/^ended .* ago$/);
    else expect(row.querySelector('.fresh')).toBeNull();
    expect(row.querySelector('.under,.r3,.trackrow')).toBeNull();expect(row.querySelector('.more-body')!.hasAttribute('hidden')).toBe(true);
  });
  it('leaves facts absent in historical status files off the page and keeps every lifecycle readable',async()=>{
    const d=dom(states.map(state=>runCard(`run_${state}`,status(`run_${state}`,state),Date.now(),state)).join(''));
    expect(d.querySelectorAll('article')).toHaveLength(states.length);
    expect(d.querySelector('.bar,.under,time,.ubar,.ck')).toBeNull();
    // No current engine counts tries towards an automatic pause; an earlier engine's counts are still shown.
    expect(d.querySelectorAll('.pips')).toHaveLength(0);
    const counted={...status('Counted','parked'),backstop:{...status('Counted','parked').backstop,failureSuffix:2}};
    expect(dom(runCard('Counted',counted,Date.now(),'key')).querySelectorAll('.pips')).toHaveLength(2);
  });
  it('shows the delivery label of an ended run and why a failed check parked one',async()=>{
    const done=dom(runCard('Done',{...status('Done','complete'),delivery:{check:'passed',review:'findings'}},Date.now(),'key'));
    expect(done.querySelector('.why')!.textContent).toContain('Delivery: check passed, review findings');
    const parked=dom(runCard('Parked',status('Parked','parked'),Date.now(),'key'));
    expect(parked.querySelector('.why')!.textContent).toContain('The check did not pass.');
    expect(parked.querySelector('.why')!.textContent).not.toContain('Delivery:');
  });
  it('sums recorded track time and shows untimed outcomes without inventing duration or live stripes',async()=>{
    const s=dashboard('Partial','running');
    const value={...s,startedAt:'2000-01-01T00:00:00Z',stages:s.stages!.map((st,index)=>index===2?{...st,segments:[
      ...st.segments!,{kind:'attempt',attempt:'Older',invocation:2,startedAt:null,endedAt:null,ending:'invalid_answer'}]}:st)};
    const d=dom(runCard(s.run,value,Date.now(),'key'));
    expect(d.querySelector('.total')!.textContent).toBe('2h');
    expect(d.querySelector('.total')!.getAttribute('data-tip')).toContain('some try times unavailable');
    expect(d.querySelectorAll('.bar .p.x')).toHaveLength(2);expect(d.querySelector('.bar .p.live')).toBeNull();
    expect([...d.querySelectorAll('.bar .p.x')].at(-1)!.getAttribute('data-tip')).toContain('time unavailable');
  });
  it('labels three counts, uses recorded end time for 24h, and carries token and automatic-pause facts only in details',async()=>{
    const now=new Date().toISOString();
    const values=[dashboard('Need'),dashboard('Running','running'),{...dashboard('Done','complete'),endedAt:now,heldSpacePending:true,usage:{...dashboard().usage,input:100,cached:80,output:7}}];
    const d=dom(`<nav class="sum">${summary(values,Date.parse(now),false)}</nav>`+values.map(value=>runCard(value.run,value,Date.parse(now),value.run)).join(''));
    expect([...d.querySelectorAll('.sum b')].map(n=>n.textContent)).toEqual(['1','1','1','unmeasured']);
    expect([...d.querySelectorAll('.sum .lb')].map(n=>n.textContent)).toEqual(['Needs you','Running','Ended · 24h','held · incomplete']);
    expect(d.querySelector('.ubar .c')!.getAttribute('style')).toBe('width:80%');
    expect(d.querySelector('.ukey')!.textContent).toContain('output 7');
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
    expect(dom(r.body).querySelector('.store')!.getAttribute('aria-label')).toBe('Store 1');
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
    expect(d.querySelector('time,.bar')).toBeNull();
  });
  it('escapes untrusted text and gives each inline program its CSP hash',async()=>{
    const unsafe='<img src=x onerror=alert(1)>';mkdirSync(join(roots[0],'runs',unsafe));
    const r=await get(await start()),d=dom(r.body);
    expect(d.querySelector('article h3')!.textContent).toBe(unsafe.slice(0,16));expect(d.querySelector('article h3')!.getAttribute('data-tip')).toBe(unsafe);expect(d.querySelector('img')).toBeNull();
    for(const e of d.querySelectorAll('script,style'))expect(r.headers['content-security-policy']).toContain("'sha256-"+createHash('sha256').update(e.textContent!).digest('base64')+"'");
    expect(r.headers['content-security-policy']).toContain("form-action 'none'");
  });
  it.each(['Asia/Tokyo','America/New_York'])('polls with local clocks in %s and retains expansion, focus, theme and facts',async zone=>{
    const at='2026-11-18T14:22:19Z',later='2026-11-18T15:22:19Z';
    put(roots[0],'Run',{...dashboard(),checkpoints:{count:1,latestAt:at}});const server=await start(),first=(await get(server)).body;
    put(roots[0],'Run',{...dashboard(),checkpoints:{count:1,latestAt:later},attention:{reason:'attempt_failed',condition:null,detail:'New raw message'}});
    let publication=(await get(server)).body,fail=false;
    const timeouts:Array<()=>Promise<void>>=[],intervals:Array<()=>void>=[],calls:unknown[]=[];
    const nativeClock=Intl.DateTimeFormat;
    const expected=(at:string)=>new nativeClock(undefined,{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at));
    const browser=new JSDOM(first,{url:'http://localhost/',runScripts:'dangerously',beforeParse(w){
      w.Intl.DateTimeFormat=function(locale:any,options:any){
        expect(locale).toBeUndefined();expect(options).not.toHaveProperty('timeZone');
        return new nativeClock(locale,{...options,timeZone:zone});
      } as any;
      w.setTimeout=((callback:()=>Promise<void>)=>{timeouts.push(callback);return 1;}) as any;
      w.setInterval=((callback:()=>void)=>{intervals.push(callback);return 1;}) as any;
      w.fetch=async(...args)=>{calls.push(args);if(fail)throw Error('Unavailable');return {ok:true,text:async()=>publication} as Response;};
    }});windows.push(browser);const d=browser.window.document,card=d.querySelector('article')!,button=card.querySelector('button')!,body=card.querySelector('.more-body')!;
    expect(d.querySelector('time[data-clock]')!.textContent).toBe(expected(at));
    button.click();button.focus();d.getElementById('theme')!.click();button.focus();
    expect(button.getAttribute('aria-expanded')).toBe('true');expect(body.hasAttribute('hidden')).toBe(false);
    expect(d.documentElement.dataset.theme).toBe('light');expect(timeouts).toHaveLength(1);
    await timeouts.shift()!();expect(calls).toEqual([['/',{method:'GET',cache:'no-store'}]]);
    expect(d.querySelector('article')).toBe(card);expect(d.activeElement).toBe(button);expect(body.hasAttribute('hidden')).toBe(false);
    expect(d.querySelector('time[data-clock]')!.textContent).toBe(expected(later));
    expect(d.body.textContent).toContain('New raw message');expect(d.documentElement.dataset.theme).toBe('light');
    put(roots[0],'Run',dashboard('Run','complete'));publication=(await get(server)).body;
    await timeouts.shift()!();expect(d.querySelector('article')).toBe(card);expect(d.activeElement).toBe(button);
    expect(card.querySelector('.more-body')).toBe(body);expect(body.hasAttribute('hidden')).toBe(false);
    fail=true;await timeouts.shift()!();expect(d.getElementById('poll-health')!.classList.contains('poll-down')).toBe(true);
    expect(card.getAttribute('data-status')).toBe('complete');intervals[0]();
    expect(d.querySelector('.fresh')!.textContent).toMatch(/^ended .* ago$/);
    expect(timeouts).toHaveLength(1);
  });
  it('validates explicit roots, host and port',async()=>{
    for(const config of [{storeRoots:[],port:0},{storeRoots:[''],port:0},{storeRoots:roots,port:-1},{storeRoots:roots,port:65536},{storeRoots:roots,port:1.5},{storeRoots:roots,port:0,host:''}])await expect(startMonitor(config)).rejects.toThrow();
    const before=inventory(temporary);const d=dom((await get(await start([roots[0],join(temporary,'missing')]))).body);
    expect(d.body.textContent).toContain('No run directories.');expect(d.body.textContent).toContain('Store unavailable');expect(inventory(temporary)).toEqual(before);
  });
});
