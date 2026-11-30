import { mkdir, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { reclaimRecordOperations } from '../../dist-rewrite/records/state.js';
import { hashInputs, captureTree, type ContentScope } from '../../dist-rewrite/records/content.js';
import { journalFixture, get, digest } from './rewrite-state-base.js';
export { get, digest } from './rewrite-state-base.js';
export async function stateFixture(...args: Parameters<typeof journalFixture>) {
  const f = await journalFixture(...args);
  const {root,location,journal,project,brief,configuration} = f, storeRoot=location.storeRoot, declaration=brief.declaration;
  const runtimeRoot = join(storeRoot, 'runtime'), configRoot = join(runtimeRoot, 'config');
  await mkdir(configRoot, { recursive: true });
  const cli = Buffer.from('// inert fixture runtime'), config = Buffer.from(JSON.stringify(configuration));
  await writeFile(join(runtimeRoot, 'cli.js'), cli);
  await writeFile(join(configRoot, 'runtime.json'), config);
  const manifest = Buffer.from(JSON.stringify([{ path: 'cli.js', sha256: digest(cli), executable: false }, {
   path: 'config/runtime.json', sha256: digest(config), executable: false }]));
  await writeFile(join(runtimeRoot, '.pin'), manifest);
  for (const path of ['cli.js', 'config/runtime.json', '.pin'])
    await chmod(join(runtimeRoot, path), 0o444);
  const runtime = { path: 'runtime/.pin', sha256: digest(manifest) };
  const unit = {...f.launch.unit,runtime};
  const launch = {...f.launch,runtime,unit};
  const scope: ContentScope = f.scope;
  const outputBaseline = get(await hashInputs({ ...scope, brief: { ...brief, declaration: { ...declaration,
   inputs: declaration.outputs.map((output, index) => ({ id: 'original_' + index, path: output.path, kind: output.kind, frozen: false })) } } }));
  const inputBaseline = get(await hashInputs(scope));
  const preparedScope = { ...scope, inputBaseline, outputBaseline }, baseTree = get(await captureTree(preparedScope));
  const preparedLaunch = { ...launch, setup: { ...launch.setup, inputs: inputBaseline, outputs: outputBaseline, tree: baseTree } };
  f.launch = preparedLaunch;
  return {...f,runtime,configRoot,scope:preparedScope,tree:async()=>get(await captureTree(preparedScope)),
    close:async()=>{get(await reclaimRecordOperations(journal));await f.close();}};
}
export type StateFixture = Awaited<ReturnType<typeof stateFixture>>;
