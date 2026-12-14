// Package sources come exclusively from the Git index, exported by git checkout-index; unstaged working-tree bytes are excluded.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { publicAcceptance } from '../spec/native/fixtures/public-cli.mjs';

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'flowcrew-package-')));
const elapsed = performance.now();
const producer = join(root, 'producer');
// Resolve before the isolated consumer HOME is selected; reuse the user's public npm cache.
const npmCache = process.env.npm_config_cache ?? join(String(process.env.HOME), '.npm');
const execute = promisify(execFile);
/** @param {string} command @param {string[]} argv @param {import('node:child_process').ExecFileOptions} [options] */
const run = async (command, argv, options = {}) => {
  const result = await execute('nice', ['-n', '19', command, ...argv], {
    cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: join(root, 'npm-home'), TMPDIR: root,
      npm_config_userconfig: join(root, 'user.npmrc'), npm_config_globalconfig: join(root, 'global.npmrc') },
    maxBuffer: 16 * 1024 * 1024, ...options
  });
  return result.stdout.toString();
};
/** @param {import('node:crypto').BinaryLike} bytes */
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
try {
  await run('git', ['-C', checkout, 'checkout-index', '--all', `--prefix=${producer}/`]);
  // Build dependencies are a private copy too; preserve their internal relative symlinks.
  await fs.cp(join(checkout, 'node_modules'), join(producer, 'node_modules'),
    { recursive: true, verbatimSymlinks: true });
  await run('npm', ['run', 'build'], { cwd: producer });
  /** @type {{filename:string,size:number,files:{path:string}[]}} */
  const packed = JSON.parse(await run('npm', ['pack', producer, '--pack-destination', root, '--ignore-scripts', '--json', '--offline',
    '--cache', npmCache]))[0];
  const tarball = join(root, packed.filename), prefix = join(root, 'prefix');
  await run('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund',
    '--registry=https://registry.npmjs.org', '--cache', npmCache, tarball]);
  const sourcePrefix = join(root, 'source-prefix');
  await run('npm', ['install', '--prefix', sourcePrefix, '--install-links', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund',
    '--registry=https://registry.npmjs.org', '--cache', npmCache, producer]);
  const sourceInstalled = join(sourcePrefix, 'node_modules', 'flowcrew');
  assert.equal(await fs.realpath(sourceInstalled), sourceInstalled, 'source installation must be a real copy');
  const installed = join(prefix, 'node_modules', 'flowcrew');
  const metadata = JSON.parse(await fs.readFile(join(installed, 'package.json'), 'utf8'));
  assert.equal(metadata.engines.node, '>=22.22.2');
  assert.equal(metadata.main, metadata.bin.flowcrew);
  // One artifact owner checks the manifest, tracked runtime inputs and actual payload bytes.
  const runtimeRequired = [
    { entry: 'skills', mustContain: ['skills/install.sh', 'skills/fc-ship.md'] },
    { entry: '.claude-plugin', mustContain: ['.claude-plugin/marketplace.json', '.claude-plugin/plugin.json'] },
    { entry: 'hooks', mustContain: ['hooks/hooks.json'] },
    { entry: 'examples', mustContain: ['examples/research-instrument.brief.md'] },
    { entry: 'guide', mustContain: ['guide/cli.md'] },
    { entry: 'config', mustContain: ['config/runtime.json'] },
    { entry: 'dist-rewrite', mustContain: ['dist-rewrite/flowcrew-session.mjs'] },
    { entry: 'dist-monitor', mustContain: ['dist-monitor/rewrite-monitor/server.js'] },
    { entry: 'README.md', mustContain: ['README.md'] },
    { entry: 'LICENSE', mustContain: ['LICENSE'] },
  ];
  const tracked = (await run('git', ['-C', checkout, 'ls-files', '-z'])).split('\0');
  const paths = packed.files.map(file => file.path);
  assert(Array.isArray(metadata.files), 'package.json must declare a files allowlist');
  for (const { entry: required, mustContain } of runtimeRequired) {
    assert(metadata.files.includes(required), 'runtime allowlist: ' + required);
    assert(paths.some(path => path === required || path.startsWith(required + '/')), 'nonempty payload: ' + required);
    for (const path of mustContain) {
      assert(paths.includes(path), 'required payload: ' + path);
      if (!path.startsWith('dist-')) assert(tracked.includes(path), 'tracked runtime input: ' + path);
    }
  }
  assert(!paths.some(path => /^(src|ui)\//.test(path)), 'retired engine must not ship');
  assert(!paths.some(path => /\.d\.(?:ts|mts)$/.test(path)), 'TypeScript declarations must not ship');
  const closure = [];
  for (const file of packed.files) {
    const expected = hash(await fs.readFile(join(producer, file.path)));
    assert.equal(hash(await fs.readFile(join(installed, file.path))), expected, file.path);
    closure.push({ path: file.path, sha256: expected });
  }
  assert(paths.includes(metadata.bin.flowcrew), 'public bin is in payload');
  assert((await fs.readFile(join(installed, metadata.bin.flowcrew), 'utf8')).startsWith('#!/usr/bin/env node\n'));
  assert((await fs.stat(join(installed, metadata.bin.flowcrew))).mode & 0o111, 'public bin is executable');
  assert.equal(await fs.realpath(join(prefix, 'node_modules', '.bin', 'flowcrew')), join(installed, metadata.bin.flowcrew));
  await fs.writeFile(join(root, 'closure.json'), JSON.stringify(closure));
  const project = join(root, 'project'); await fs.mkdir(project);
  const brief = join(project, 'brief.md');
  await fs.writeFile(brief, '---\n' + JSON.stringify({ criteria: [{ id: 'reviewed', text: 'Synthetic package acceptance' }],
    inputs: [], outputs: [], commands: [{ id: 'DeclaredOutside', argv: [process.execPath, '-e', 'process.exit(0)'], env: {}, inputs: [], required: false, unconfined: true }], results: [], allowBlocked: false, review: true }) + '\n---\nNo provider call.\n');
  const home = join(root, 'home'); await fs.mkdir(home); await fs.mkdir(join(home, '.codex'));
  const entry = join(prefix, 'node_modules', '.bin', 'flowcrew');
  const driver = join(root, 'installed-driver.mjs');
  await fs.copyFile(new URL('../spec/native/fixtures/provider-protocol.mjs', import.meta.url), join(root, 'provider-protocol.mjs'));
  await fs.writeFile(driver, String.raw`import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
const [installed, entry, brief, producer, sourceEntry, sourceInstalled] = process.argv.slice(2);
await assert.rejects(fs.stat(producer),{code:'ENOENT'},'temporary producer and dependencies are unavailable');
const load = path => import(pathToFileURL(join(installed,'dist-rewrite',path)).href);
const host = await load('host/process.js'), pin = await load('records/pin.js');
const { parsePublicRunStatus } = await load('contract/runtime.js');
// Same history-derived hang backstop as vitest.config.ts, including synchronous fixture children.
const invoke = (args, expected=0, env={}, executable=entry) => {
 const result=spawnSync('nice',['-n','19',executable,...args],{encoding:'utf8',timeout:26*60_000,killSignal:'SIGKILL',env:{...process.env,...env},cwd:dirname(brief)});
 assert.equal(result.status,expected,result.stderr+result.stdout);return result;
};
const waitFor=async(probe,label)=>{const started=performance.now();for(;;){if(await probe())return;
 assert(performance.now()-started<26*60_000,label+' exceeds existing test timeout');await new Promise(resolve=>setTimeout(resolve,10));}};
const help=invoke([]).stdout;
assert(help.includes('flowcrew'));
const preparedResult=invoke(['setup',brief]);const prepared=JSON.parse(preparedResult.stdout);
assert(prepared.executionBoundary);assert(prepared.run.startsWith('run_'));
invoke(['status']);
// Setup records the run: its digest and project are readable, the stored brief prints back byte for byte, and a run that is
// never started is reclaimed with the same controls as any other.
const recorded=JSON.parse(invoke(['status',prepared.run]).stdout);
assert.equal(recorded.status,'pending');assert.equal(recorded.briefDigest,prepared.briefDigest);assert.equal(recorded.sourceProject,dirname(brief));
assert.deepEqual(invoke(['status',prepared.run,'--brief']).stdout,await fs.readFile(brief,'utf8'));
invoke(['cancel',prepared.run]);assert.equal(JSON.parse(invoke(['land',prepared.run]).stdout).state,'reclaimed');
// A run id that names no run is invalid input (exit 2) for every command that addresses a run, before any effect.
for(const command of ['status','cancel','land','start','resume'])invoke([command,'run_mistyped'],2);
// A brief a Windows editor wrote (BOM, CRLF) that declares a bracketed route path, prepared from a fresh project.
const route='app/[id]/page.tsx';await fs.mkdir(join(dirname(brief),'app','[id]'),{recursive:true});await fs.writeFile(join(dirname(brief),route),'page\n');
const routeBrief=join(dirname(brief),'route-brief.md');
const routeBytes=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(('---\n'+JSON.stringify({criteria:[{id:'reviewed',text:'Route rewritten'}],
  inputs:[{id:'page',path:route,kind:'file',frozen:false}],outputs:[{path:route,kind:'file',existing:'update'}],commands:[],results:[],allowBlocked:false})+'\n---\nNo provider call.\n').replaceAll('\n','\r\n'))]);
await fs.writeFile(routeBrief,routeBytes);
const routeRun=JSON.parse(invoke(['setup',routeBrief]).stdout).run;
assert.deepEqual(Buffer.from(invoke(['status',routeRun,'--brief']).stdout),routeBytes);
invoke(['cancel',routeRun]);assert.equal(JSON.parse(invoke(['land',routeRun]).stdout).state,'reclaimed');
await fs.rm(join(dirname(brief),'app'),{recursive:true});await fs.rm(routeBrief);
const config=JSON.parse(await fs.readFile(join(installed,'config/runtime.json'),'utf8'));
const bin=join(dirname(brief),'bin');await fs.mkdir(bin);
// Inert executable only; it never invokes a model or a provider CLI.
await fs.copyFile(new URL('./provider-protocol.mjs',import.meta.url),join(bin,'provider-protocol.mjs'));
await fs.writeFile(join(bin,'package.json'),'{"type":"module"}\n');
const fake=join(bin,'claude');await fs.writeFile(fake,"#!NODE\nimport {providerProtocol} from './provider-protocol.mjs';\nconst schema=JSON.parse(process.argv[process.argv.indexOf('--json-schema')+1]);\nconst kind=schema.properties.kind.const;\nawait providerProtocol('claude',async ()=>{\n if(kind==='review'){process.stdout.write('synthetic review waiting; no model call\\n');await new Promise(()=>{});}\n else {\n  const answer={status:'delivered',summary:'Synthetic work',caveats:[],remainingWork:[],blocks:null};\n  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{kind,answer},\n   usage:{input_tokens:1,output_tokens:1,cache_read_input_tokens:0,cache_creation_input_tokens:0},total_cost_usd:0}));\n }\n});\n".replace('NODE',process.execPath),{mode:0o755});
const custom=join(dirname(brief),'runtime.json');
await fs.writeFile(custom,JSON.stringify({...config,providerHomes:{codex:[],claude:[]},roles:config.roles.map(role=>({...role,backend:'claude',model:'synthetic',effort:'low'}))}));
const humanEnv={PATH:bin+':'+process.env.PATH};
const base=join(process.env.HOME,'.local/state/flowcrew'),store=join(base,'store');
const before=performance.now();
const human=JSON.parse(invoke(['setup',brief,'--config',custom,'--requester','claude:installed-session'],0,humanEnv).stdout),run=human.run;
assert(run.startsWith('run_'));assert.equal(human.executionBoundary,prepared.executionBoundary);assert.equal(human.briefDigest,prepared.briefDigest);
// Start names only the run: the brief file and the config are not read again, so removing them first changes nothing.
await fs.rename(brief,brief+'.moved');await fs.rename(custom,custom+'.moved');
const launched=JSON.parse(invoke(['start',run],0,humanEnv).stdout);
await fs.rename(brief+'.moved',brief);await fs.rename(custom+'.moved',custom);
const startMs=performance.now()-before;
assert.equal(launched.run,run);assert.equal(launched.briefDigest,prepared.briefDigest);assert.equal(launched.operation.state,'acknowledged');
const state=await load('records/state.js');
const database=join(base,'state.sqlite'),journal=(await state.openJournal({database,storeRoot:store,run},'read')).value;
const projection=(await state.readProjection(journal)).value,runtime=projection.launch.runtime,pinned=dirname(join(store,runtime.path));
const size=async path=>{const s=await fs.stat(path);if(!s.isDirectory())return s.size;
 let bytes=0;for(const name of await fs.readdir(path))bytes+=await size(join(path,name));return bytes;};
const pinBytes=await size(pinned);
let cancelled=false;
try {
 const startedStatus=JSON.parse(invoke(['status',run],0,humanEnv).stdout);assert.equal(startedStatus.run,run);assert(parsePublicRunStatus(startedStatus).ok);assert(!Object.hasOwn(startedStatus.host,'readiness'));// The boundary has one owner (setup/start/land report it); status repeats the interpretation this run's setup reported.
 assert(human.interpretation.length>0&&human.interpretation.every(line=>startedStatus.host.interpretation.includes(line)),JSON.stringify({setup:human.interpretation,status:startedStatus.host.interpretation}));
 // Replace the installed runtime with a second install, whose internal executor cannot operate.
 // The public adapter must itself select the original pin; no test supplies a pinned module path.
 await fs.rm(join(installed,'dist-rewrite'),{recursive:true});
 await fs.cp(join(sourceInstalled,'dist-rewrite'),join(installed,'dist-rewrite'),{recursive:true});
 const main=join(installed,'dist-rewrite/ops/main.js');
 const replacement=await fs.readFile(main,'utf8');
 assert(replacement.includes('export async function execute('));
 await fs.writeFile(main,replacement.replace('export async function execute(', 'export async function replacedExecute(')
   +'\nexport async function execute() { throw Error("replacement executor selected"); }\n');
 await waitFor(async()=>{const current=(await state.readProjection(journal)).value;
 assert(['pending','running'].includes(current.status),'Synthetic work did not reach its review: '+JSON.stringify({status:current.status,attempts:current.attempts.map(a=>a.ending),checkpoints:current.checkpoints.map(c=>c.state)}));
 return current.checkpoints.some(c=>c.state==='safe')&&current.invocations.some(i=>i.address.stage==='review');},'waiting independent review');
 const guidance=JSON.parse(invoke(['guide',run,'Pinned runtime after installation replacement'],0,humanEnv).stdout);
 assert.equal(guidance.state,'acknowledged');
 const after=(await state.readProjection(journal)).value;
 assert(after.intents.some(i=>i.kind==='guide'&&i.id===guidance.intent.id));
 assert.deepEqual((await pin.verifyRuntime(store,runtime)).value,runtime);
 // Cancel deliberately belongs to the current installation, including when a pin is lost.
 await fs.writeFile(main,replacement);
 const monitor=spawn('nice',['-n','19',process.execPath,join(installed,'dist-rewrite/cli.js'),'monitor',
   '--store-root',store,'--port','0'],{env:{...process.env,...humanEnv},stdio:['ignore','pipe','pipe']});
 const closed=new Promise(resolve=>monitor.once('close',resolve));let errors='';monitor.stderr.on('data',b=>errors+=b);
 try {
  const url=await new Promise((resolve,reject)=>{let text='';monitor.stdout.on('data',b=>{text+=b;
    const match=text.match(/http:\/\/[^\s]+/);if(match)resolve(match[0]);});
    monitor.once('error',reject);closed.then(()=>reject(Error('Monitor exited before listening: '+errors)));});
  const page=await (await fetch(url)).text();assert(page.includes(run));assert(page.includes('data-status='));
  const response=await fetch(url+'/cancel/0/'+run,{method:'POST',headers:{Origin:url}});
  assert.equal(response.status,405);assert.equal(response.headers.get('allow'),'GET');
  const cancellation=JSON.parse(invoke(['cancel',run],0,humanEnv).stdout);
  assert.equal(cancellation.state,'acknowledged');assert.equal(cancellation.observation.state,'inactive');cancelled=true;
 } finally {monitor.kill('SIGTERM');await closed;}
 const controllerClosure=state.readHostState(journal).value;
 assert.equal(controllerClosure.pending.length,0,'cancel retains every receipt before returning');
 assert(!controllerClosure.observation?.owner||host.groupState(controllerClosure.observation.owner)==='dead','cancel confirms controller closure');
 assert.equal(JSON.parse(invoke(['status',run]).stdout).status,'cancelled');
 const landed=JSON.parse(invoke(['land',run],0,humanEnv).stdout);assert.equal(landed.state,'reclaimed');assert.equal(landed.executionBoundary,prepared.executionBoundary);
 assert.equal(JSON.parse(invoke(['status',run],0,{},sourceEntry).stdout).status,'cancelled');
 assert.equal(JSON.parse(invoke(['setup',brief],0,{},sourceEntry).stdout).executionBoundary,prepared.executionBoundary);
 const hook=await import(pathToFileURL(join(installed,'dist-rewrite/flowcrew-session.mjs')).href);
 assert(hook.valid(JSON.parse(invoke(['status',run]).stdout)));
 const hookConfig={storeRoots:[store],tasksRoot:join(dirname(brief),'tasks')};
 const hookConfigPath=join(dirname(brief),'flowcrew-session.json');
 await fs.writeFile(hookConfigPath,JSON.stringify(hookConfig));
 const hookResult=spawnSync('nice',['-n','19',process.execPath,join(installed,'dist-rewrite/flowcrew-session.mjs'),'Stop',hookConfigPath],{
   encoding:'utf8',timeout:26*60_000,killSignal:'SIGKILL',env:process.env,input:JSON.stringify({session_id:'installed-session'})});
 assert.equal(hookResult.status,0,hookResult.stderr);assert.equal(hookResult.stderr,'');
 assert((await hook.observe(hookConfig,'installed-session','--statusline')).observed.some(item=>item.run===run&&item.status.status==='cancelled'));
 console.log(JSON.stringify({run,pinBytes,startMs,runtime,publicPinSelection:true,publicLand:landed,
   packedMonitorCancel:true,producerUnavailable:true}));
} finally {
 await fs.copyFile(join(sourceInstalled,'dist-rewrite/ops/main.js'),join(installed,'dist-rewrite/ops/main.js'));
 // Cleanup after an earlier failure: its exit must not replace that failure.
 if(!cancelled)spawnSync('nice',['-n','19',entry,'cancel',run],{encoding:'utf8',timeout:26*60_000,killSignal:'SIGKILL',env:{...process.env,...humanEnv},cwd:dirname(brief)});
}
`);
  const environment = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(root, 'xdg-config'), TMPDIR: root, TMP: root, TEMP: root };
  // An installed file reaching back into its build/install producer now finds nothing.
  await fs.rm(producer, { recursive: true });
  const output = await run(process.execPath, [driver, installed, entry, brief, producer,
    join(sourcePrefix, 'node_modules', '.bin', 'flowcrew'), sourceInstalled], { env: environment });
  process.stdout.write(output);
  // Only the delivered artifact owns this coherent host-feedback/repair chain.
  const coherent = await publicAcceptance({ packageRoot: installed, scenario: 'host-claude' });
  console.log(JSON.stringify({ publicAcceptance: { scenario: 'host-claude', ok: true, wallMs: coherent.wallMs } }));

  console.log(JSON.stringify({ packageBytes: packed.size, closureFiles: closure.length, wallMs: performance.now() - elapsed }));
} catch (error) {
  console.error(error);
  throw error;
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
