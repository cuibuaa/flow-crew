import { expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as records from '../dist-rewrite/records/state.js';
import { putAuthored } from './fixtures/rewrite-bytes.js';
import * as evidence from '../dist-rewrite/records/evidence.js';
import { settleFrozenInputs } from '../dist-rewrite/records/content.js';
import type { ContentScope } from '../dist-rewrite/records/content.js';
import type { Ref } from '../dist-rewrite/contract/brief.js';
import { sqlFixture, type SqlFixture } from './fixtures/rewrite-sql.js';
import { coreProjection } from './fixtures/rewrite-core-projection.js';
vi.mock('../dist-rewrite/records/state.js', async original => ({
  ...await original<typeof import('../dist-rewrite/records/state.js')>(),
  async putEvidence(_journal: unknown, bytes: Uint8Array) { return {ok:true,value:putAuthored(bytes)}; },
}));
const brief = {...coreProjection().brief,declaration:{...coreProjection().brief.declaration,
  inputs:[{id:'frozen',path:'input',kind:'file' as const,frozen:true}]}};
const scope = (f: SqlFixture, inputBaseline: readonly Ref[]): ContentScope => ({...f.scope,journal:f.journal,brief:f.brief,
  layout:{location:f.location,project:f.project,protectedRoots:[f.journal.root]},inputBaseline,outputBaseline:[],
  projectClaim:{resource:f.project,owner:f.owner,epoch:f.execution.epoch,database:f.database,holder:f.journal.root,unit:null}});
it.each(['unknown','unavailable'] as const)('carries the exact %s baseline observation instead of inventing a mismatch',async kind=>{
  const failure={ok:false as const,kind,detail:'Original baseline observation failed in its reader'};
  vi.spyOn(evidence,'readEvidence').mockResolvedValue(failure);
  const ref={path:'authored/original',sha256:'a'.repeat(64)};
  const f=await sqlFixture(brief.declaration);
  try {expect(await settleFrozenInputs(scope(f,[ref]))).toEqual(failure);}
  finally {await f.close();}
});
it('retains a proven mismatch with the exact restoration failure instead of claiming quarantine alone',async()=>{
  const f=await sqlFixture(brief.declaration);
  try {
    await writeFile(join(f.project,'input'),'changed');
    const snapshot={tree:'a'.repeat(40),kind:'file',mode:0o644,leaf:'696e707574',modes:[],empty:[],specials:[],sha256:'original'};
    const baseline=putAuthored(Buffer.from(JSON.stringify({format:'flowcrew-baseline-v2',path:'input',snapshot})));
    const failure={ok:false as const,kind:'unavailable' as const,detail:'Original restore write refused at the filesystem'};
    vi.spyOn(records,'recordOperation').mockImplementation(async(_journal,_kind,request)=>request.method==='snapshotTask'
      ? {ok:true,value:{...snapshot,sha256:'changed'}} : failure);
    const settled=await settleFrozenInputs(scope(f,[baseline]));
    expect(settled).toMatchObject({...failure,detail:expect.stringContaining(failure.detail+'; frozen input frozen differs from its baseline; mismatch evidence: ')});
  } finally {await f.close();}
});
