import type { RunProjection } from '../../rewrite-src/contract/runtime.js';
// Independently authored facts: no SQL, Git, workflow or expected-state reducer.
export function coreProjection(completed = false): RunProjection {
  const ref = { path: 'authored/ref', sha256: 'a'.repeat(64) }, tree = 'b'.repeat(64);
  const declaration = { criteria: [{id:'correct',text:'Delivered result'}],inputs:[],outputs:[],commands:[],results:[],body:'Opaque goal' };
  const brief = {bytes:ref,digest:ref.sha256,declaration};
  const role = {id:'author',description:'',backend:'codex' as const,model:'fixture',effort:'fixture'};
  const plan = {stages:[{id:'work',role:'author',purpose:'work' as const,after:[],instruction:'Work'}]};
  const admitted = {revision:'Revision',plan,digest:tree,executed:[]};
  const unit = {run:'Run',authority:'authored',runtime:ref};
  const address = {run:'Run',stage:'work',attempt:'WorkAttempt',invocation:1};
  const checkpoint = {id:'RoundCheckpoint',address,parent:null,state:'safe' as const,manifest:ref,tree,brief:brief.digest,inputHashes:[],evidence:[]};
  return {run:'Run',cursor:5,statusSince:5,status:'running',currentStage:null,brief,
    launch:{run:'Run',project:'/synthetic/project',brief,runtime:ref,roles:[role],unit,plan,
      setup:{project:'/synthetic/source',target:'/synthetic/project',brief:brief.digest,inputs:[],outputs:[],commands:[],}},
    plan:admitted,revisions:[admitted],attempts:completed?[{address,ending:'delivered',before:tree,after:tree,audit:ref,
      closure:'dead',usage:{state:'unknown',raw:[]},evidence:[],inputChars:1,answerRef:ref,
      answer:{kind:'work',answer:{status:'delivered',summary:'Observed',caveats:[],remainingWork:[],blocks:null}}}]:[],
    ...(completed?{rounds:[{round:1,address,checkpoint:checkpoint.id,check:'none' as const}]}:{}),
    stageStates:plan.stages.map(s=>({stage:s.id,state:completed?'settled' as const:'pending' as const})),
    checkpoints:completed?[checkpoint]:[],received:[],obligations:[],closedInvocations:[],closedOwners:[],invocations:[],lineage:[],reservations:[],intervals:[],intents:[],operations:[],commands:[],
    owners:[],restoring:null,outputs:[],backstop:{gateSuffix:0,failureSuffix:0,bestPassCount:null,segment:0,settlement:null,obligation:null}};
}
