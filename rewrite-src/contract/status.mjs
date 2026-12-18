import {ignoreRetired} from './retirement.mjs';
import { nextLifecycle } from './lifecycle.mjs';
import { workBegan } from './progress.mjs';
// Shared wire fields for journal files and public read-only availability output, bundled into the session hook.
/** @typedef {import('./runtime.js').RunStatusFile} RunStatusFile */
/** @typedef {(value: any) => boolean} Check */
/** @param {any} value */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {Record<string, Check>} required @param {Record<string, Check>} optional @param {boolean} extensible @returns {Check} */
const record = (required, optional = {}, extensible = false) => value => object(value)
  && Object.entries(required).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]))
  && Object.entries(optional).every(([key, check]) => value[key] === undefined || check(value[key]))
  && (extensible || Object.keys(value).every(key => Object.hasOwn(required, key) || Object.hasOwn(optional, key)));
/** @param {Check} check @returns {Check} */
const array = check => value => Array.isArray(value) && value.every(check);
/** @param {any[]} values @returns {Check} */
const one = (...values) => value => values.includes(value);
/** @param {Check} check @returns {Check} */
const nullable = check => value => value === null || check(value);
/** @type {Check} */
const text = value => typeof value === 'string';
/** @type {Check} */
const bool = value => typeof value === 'boolean';
// Requester is an opaque identity, shared with launch parsing.
export const validRequester = text;
/** The `<frontend>:<id>` requester for a session id, or undefined when the id cannot name a watchable session. Shared by setup, start and the session hook.
 * @param {'claude'|'codex'} frontend @param {unknown} session @returns {string | undefined} */
export const sessionRequester = (frontend, session) => typeof session === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(session)
  && /^[A-Za-z0-9._:-]{1,200}$/.test(`${frontend}:${session}`) ? `${frontend}:${session}` : undefined;
/** @param {unknown} session */
export const claudeRequester = session => sessionRequester('claude', session);
/** Every session the environment names; setup binds only when exactly one does. @param {Readonly<Record<string, string | undefined>>} environment */
export const sessionRequesters = environment => /** @type {string[]} */ ([sessionRequester('claude', environment.CLAUDE_CODE_SESSION_ID),
  sessionRequester('codex', environment.CODEX_SESSION_ID)].filter(Boolean));
/** @type {Check} */
const natural = value => Number.isSafeInteger(value) && value >= 0;
/** @type {Check} */
const number = value => typeof value === 'number' && Number.isFinite(value);
/** @type {Check} */
const id = value => text(value) && /^[A-Za-z][A-Za-z0-9_-]*$/.test(value);
/** Canonical literal components, shared by declarations and status. @param {unknown} value @param {boolean} absolute */
export function literalPath(value, absolute) {
  return typeof value === 'string' && (absolute && value.startsWith('/') ? value.slice(1) : value).split('/')
    .every(s => !!s && s !== '.' && s !== '..' && !/[\x00-\x1f\x7f\\]/.test(s));
}
/** @type {Check} */
const path = value => literalPath(value, true);
/** @type {Check} */
const hash = value => text(value) && /^[a-f0-9]{64}$/.test(value);
const ref = record({path: value => literalPath(value, false), sha256: hash});
/** @type {Check} */
const timestamp = value => text(value) && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value.slice(0,10);
const backend = one('codex', 'claude'), roots = array(path), grant = record({writableRoots: roots, protectedRoots: roots});
const original = one('absent','file','directory','other'), admission = one('absent','present','either');
/** @type {Check} */
const dictionary = value => object(value) && Object.values(value).every(item => text(item));
const authorityFields = {
  project: path, interpretation: array(text),
  preferences: array(record({role:id, backend, settings:record({source:record({model:one('role','settings','builtin'),
    effort:one('role','settings','builtin')})},{model:text,effort:text})})),
  parents:array(record({path, original, mode:value => natural(value) && value <= 0o7777})),
  outputs:array(record({path,absolute:path,kind:one('file','directory'),admission,original,write:one('project','exact'),
    baseline:one('original-manifest'),
    delivery:record({original:admission,append:bool,nonempty:bool})},{provision:bool,mutation:one('tree','in-place')})),
  resources:array(record({path,access:one('exclusive-write','shared-write','stable-read')})),
  commands:array(record({id:text,scratch:path,env:dictionary},{grant}))
};
const authorityOptional = {backend,purposes:record({plan:grant,work:grant,gate:grant,command:grant}),
  providers:record({codex:roots,claude:roots}),aliases:array(record({source:path,destination:path,dev:number,ino:number,sourceDev:number,sourceIno:number,
  nlink:number,sourceNlink:number,writable:bool}))};
// Persisted views accept additive metadata from older writers; current fields still validate.
export const validAuthority = record(authorityFields, authorityOptional, true);
const identity = record({run:id,authority:value => text(value) && !!value},{runtime:ref});
const stopReasons = ['completed','accepted_blocked','review_irreparable','command_missing','command_nonzero','command_unfinished',
  'outputs_unpreserved','backstop','attempt_failed','contract_refused','isolation_refused','cancelled','run_limit','recovery_unknown','closure_unconfirmed','accounting_unsettled','claim_unreleased'];
const stop = one(...stopReasons);
const positive = /** @param {any} value */ value => natural(value) && value > 0;
const birth = /** @param {any} value */ value => text(value) && !!value;
const owner = record({pid:positive,start:birth,boot:birth,group:positive,authority:birth}, {}, true);
const activation = record({state:one('active','inactive','unknown'),owner:nullable(owner),checkedAt:nullable(timestamp)});
const ending = one('delivered','invalid_answer','work_failed','technical_failure','auth','refused',
  'input_too_large','quota','duration','cancelled','time_box','isolation_failure','closure_unknown','provider_unknown');
const attentionFields = {reason:one(...stopReasons,'command_limit'),detail:text};
const attentionOptional = {cursor:positive,obligations:array(record({kind:one('closure-unconfirmed','accounting-unsettled','claim-unreleased'),detail:text,members:array(record({pid:natural,state:text,parent:nullable(natural)}))},{owner:object}))};
/** One delivery outcome for every frontend, read next to status.json and never published in it; `accepted` is acceptance, not a read receipt. */
export const validDelivery = record({result:one('accepted','failed','timeout','unconfirmed'),detail:text,state:text},{exit:nullable(number),at:timestamp});
const statusFields = {
  version:one(4),publishedAt:timestamp,run:id,identity,status:one('preparing','refused','pending','running','parked','complete','accepted_blocked',
    'incomplete','failed','escalated','cancelled','interrupted','unknown'),statusSince:natural,currentStage:nullable(id),focus:nullable(id),journalCursor:natural,
  stopReason:nullable(stop),
  step:record({startedAt:nullable(timestamp),elapsedMs:nullable(natural)},{label:nullable(text),stageLabel:nullable(text),attempt:nullable(id)}),
  usage:record({state:one('known','partial','unknown'),raw:array(ref),invocations:natural,activeDurationMs:nullable(natural)},
    {input:natural,output:natural,cached:natural,costUsd:value => number(value) && value >= 0}),
  attention:nullable(record(attentionFields,{...attentionOptional,cause:one('resume_refused')})),
  host:record({interpretation:array(text)},{activation,boot:text,readiness:one('applied','unavailable','refused')}),
  notification:record({session:one('bound','unbound'),scope:one('persistent-status; optional bound-session wake'),
    transport:one('unobserved')},{delivery:validDelivery,channel:validDelivery})
};
/** A work stage must carry `carried`; a review has none of them, so only a review may omit them (older files still show some).
 * @param {Record<string, Check>} required @param {Record<string, Check>} optional @param {Record<string, Check>} carried @returns {Check} */
const withCarried = (required, optional, carried) => {
  const review = record(required, {...optional, ...carried}), other = record({...required, ...carried}, optional);
  return value => (object(value) && value.purpose === 'review' ? review : other)(value);
};
const stageFields = {id,purpose:one('work','review'),role:id,after:array(id),
  commands:array(id),revision:id,state:one('pending','dormant','running','settled','skipped'),attempts:natural,
  lastEnding:nullable(ending),
  verdict:nullable(one('accepted','accepted_blocked','rejected_repairable','rejected_irreparable')),
  startedAt:nullable(timestamp),settledAt:nullable(timestamp)};
const segmentFields = {kind:one('attempt','pause'),startedAt:nullable(timestamp),endedAt:nullable(timestamp)};
const segmentOptional = {attempt:id,invocation:positive,ending};
const stageDefinitions = array(withCarried({id,role:id,purpose:one('work','review'),after:array(id)},
  {commands:array(id),skills:array(id),repair:record({stage:id,returnsTo:id})},{instruction:text}));
const stageCarried = {goal:text,instruction:text};
const stageOptional = {summary:text,
  segments:array(record(segmentFields,{...segmentOptional,elapsedMs:natural})),
  commandProgress:array(record({command:id,state:one('passed','running','not_started','failed','unfinished')},{reused:text,source:text,basis:one('pre-existing','introduced')}))};
const invocationAddress = record({run:id,stage:id,attempt:id,invocation:positive});
const invocation = record({charge:one('work','continuation','technical','correction','command'),address:value =>
  record({kind:one('stage'),run:id,stage:id,attempt:id,invocation:positive})(value) || record({kind:one('setup','final'),run:id})(value)});
const activity = record({invocation,source:one('author','review','command'),stage:nullable(id),state:one('current','ended'),lastEventAt:nullable(timestamp),
  lastTool:nullable(text),summary:nullable(text),toolRunning:bool,observation:one('observing','progress','quiet','unknown')},
  {command:id,notice:record({cursor:positive,message:one('no observed progress for 10 min')})});
const v4Optional = {acceptedRound:positive,activity:array(activity),guidance:array(record({guide:id,state:one('pending','delivered')},{invocation:invocationAddress})),checkpoints:record({count:natural,latestAt:nullable(timestamp)}),title:text,heldBytes:natural,heldSpacePending:one(true),retainedPaths:record({run:path,project:path,work:path,pin:path}),briefDigest:hash,sourceProject:text,preparationReason:text};
const statusOptional = {...v4Optional,delivery:record({check:one('passed','not_passed','none'),review:one('none','no_failure','failures','unavailable','clean','findings')}),
  deliveryPaths:record({directory:path,patch:path},{reviews:path}),
  lastCheck:record({round:positive,checks:array(record({id,exit:nullable(number)}))}),lastReview:record({failures:natural,notes:natural},{round:positive}),reviewFindings:array(record({text,command:text,output:text})),
  deliveryPending:array(owner),checks:array(record({id,exit:nullable(number)})),reopen:record({command:text},{remote:text}),
  acceptedUnmet:array(record({criterionId:id,status:one('fail','not_assessed'),evidence:text,reason:text,at:timestamp})),
  authorResult:id,
  advisoryFindings:array(record({text,criterionIds:array(text)})),startedAt:timestamp,lastActivityAt:timestamp,endedAt:timestamp,stages:array(withCarried(stageFields,stageOptional,stageCarried)),plan:record({revision:id,pending:record({stages:stageDefinitions},
  {observations:array(object)})}),journalStatus:one('preparing','refused','pending','running','parked','complete','accepted_blocked','incomplete','failed','escalated','cancelled'),commandActivity:array(record({command:id,stage:nullable(id),state:one('observing','progress','quiet','unknown')},
  {notice:record({cursor:value => natural(value) && value > 0,message:one('no observed progress for 10 min')})})),unconfinedCommands:array(id),reclaimed:record({at:timestamp,delivery:path}),
  interruption:record({detail:one('interrupted by restart','interrupted'),resume:text}),requester:validRequester,authority:validAuthority};
const journalShape = record({...statusFields,version:one(4),status:statusOptional.journalStatus}, statusOptional, true);

const displayedStages = array(withCarried({...stageFields,
  state:one('pending','running','settled','skipped','parked','needs-correction','interrupted','unknown')},stageOptional,stageCarried));
const journalOutputShape = record(statusFields,{...statusOptional,stages:displayedStages},true);

/** @type {Record<string, (string|null)[]>} */
const reasons = {preparing:[null],refused:[null],pending:[null],running:[null],parked:['backstop','attempt_failed','recovery_unknown','closure_unconfirmed','accounting_unsettled','claim_unreleased','command_unfinished'],complete:['completed'],
  accepted_blocked:['accepted_blocked'],incomplete:['command_missing','command_nonzero','command_unfinished','outputs_unpreserved','attempt_failed'],
  failed:['review_irreparable','attempt_failed','contract_refused','isolation_refused'],escalated:['recovery_unknown'],cancelled:['cancelled','run_limit']};
/** @param {any} value @param {Check} shape */
function validSnapshot(value, shape) {
  if (!shape(value) || Object.hasOwn(value.host, 'readiness') || Object.hasOwn(value, 'unconfinedCommands')
    || value.identity.run !== value.run || value.statusSince > value.journalCursor
    || !reasons[value.journalStatus ?? value.status]?.includes(value.stopReason)
    || value.notification.session !== (value.requester === undefined ? 'unbound' : 'bound')) return false;
  if (value.currentStage !== null && value.status !== 'running') return false;
  const obligations = value.attention?.obligations, limited = value.attention?.reason === 'command_limit';
  // A command past its time limit is the one attention a running run carries without an obligation: it names no stop.
  if (limited && (value.status !== 'running' || value.stopReason !== null || obligations?.length)) return false;
  const attention = !['preparing','refused','pending','running'].includes(value.status) || !!obligations?.length;
  if (attention && value.attention === null || !attention && value.attention !== null && !limited && !value.interruption && value.host.activation?.state !== 'unknown' || !limited && value.attention && (obligations?.length || value.interruption || ['running','unknown'].includes(value.status) && value.host.activation?.state === 'unknown'
    ? value.attention.reason !== (obligations?.length ? obligations[0].kind.replaceAll('-','_') : 'recovery_unknown')
    : value.attention.reason !== value.stopReason)) return false;
  return true;
}
/** @param {any} value @returns {value is RunStatusFile} */
export const validStatus = value => validSnapshot(value,journalShape);
/** Keep only fields in the current view, including its nested authority.
 * @param {any} value @param {Record<string, Check>} required @param {Record<string, Check>} optional
 */
const project = (value, required, optional) => Object.fromEntries(Object.keys({...required,...optional})
  .filter(key => Object.hasOwn(value, key)).map(key => [key,value[key]]));
/** Project historical authority onto the content/execution facts used by new writes.
 * Validation is owned by validAuthority; this function never grants filesystem access.
 * @param {any} value @returns {import('./runtime.js').RunAuthority}
 */
export function currentAuthority(value) {
  const current = project(ignoreRetired(value, 'authority'), authorityFields, {backend});
  return /** @type {import('./runtime.js').RunAuthority} */ (current);
}
/** @param {unknown} value @returns {import('./brief.js').Result<RunStatusFile>} */
export function parseRunStatusFile(value) {
  return decodeStatus(value,journalShape,'status.json');
}
/** Decode displayed CLI single/list values; never feed them back through the availability overlay.
 * @param {unknown} value @returns {import('./brief.js').Result<RunStatusFile>}
 */
export function parsePublicRunStatus(value) {
  return decodeStatus(value,journalOutputShape,'public status output');
}
/** @param {any} value @param {Check} shape @param {string} contract
 * @returns {import('./brief.js').Result<RunStatusFile>}
 */
function decodeStatus(value,shape,contract) {
  if (value?.version === 2 || value?.version === 3) return {ok:false,kind:'unavailable',detail:`${contract} v${value.version} needs migration or its original reader`};
  value = ignoreRetired(value,'status');
  if (!validSnapshot(value,shape)) return {ok:false,kind:'invalid',detail:`Unsupported or invalid ${contract} v4`};
  const current = project(value, statusFields, statusOptional);
  // Files written before `lastReview` hold the findings it counts, the earliest of them only as the review's lines among the advisories.
  if (!current.lastReview) {
    const findings = current.reviewFindings ?? (current.advisoryFindings ?? []).flatMap((/** @type {{text: string}} */ item) => {
      const [,text,command = '',output = ''] = /^(Review finding.*?)(?: Command: (.*?) Output: (.*))?$/s.exec(item.text) ?? [];
      return text ? [{text,command,output}] : [];
    });
    if (findings.length) current.reviewFindings = findings;
    if (findings.length || value.reviewedRound || current.delivery?.review === 'clean')
      current.lastReview = {...(value.reviewedRound ? {round:value.reviewedRound} : {}),...countFindings(findings)};
    const named = (/** @type {{text: string}} */ item) => { const finding = findings.find((/** @type {{text: string}} */ {text}) => item.text.startsWith(text));
      return finding ? {...item,text:item.text.replace('finding',isFailure(finding) ? 'failure' : 'note')} : item; };
    for (const key of ['advisoryFindings','reviewFindings']) if (current[key]) current[key] = current[key].map(named);
    if (current.delivery && current.lastReview) current.delivery = {...current.delivery,review:reviewResult(current.lastReview)};
  }
  if (current.authority) current.authority = currentAuthority(current.authority);
  return {ok:true,value:/** @type {RunStatusFile} */ (current)};
}
export const RUN_STATUS_LAYOUT = {runsDirectory:'runs',fileName:'status.json'};

/** Journal ending/disposition owns correction eligibility for both focus and display.
 * @param {import('./runtime.js').RunStageStatus} stage
 */
export const stageNeedsCorrection = stage => stage.lastEnding !== null && stage.lastEnding !== 'delivered' && stage.lastEnding !== 'time_box'
  && !['settled','skipped'].includes(stage.state);

/** The only journal disposition/ending + observed availability + published focus -> display decision.
 * @param {import('./runtime.js').RunStageStatus} stage @param {RunStatusFile} snapshot
 * @returns {import('./runtime.js').RunStageStatus['state']}
 */
export function displayedStageState(stage, snapshot) {
  const raw = stage.state;
  return raw === 'running' && ['running','interrupted','unknown'].includes(snapshot.status)
    ? /** @type {'running'|'interrupted'|'unknown'} */ (snapshot.status)
    : (snapshot.journalStatus ?? snapshot.status) === 'parked' && stage.id === snapshot.focus
      && !['settled','skipped'].includes(raw) ? 'parked'
    : stageNeedsCorrection(stage) ? 'needs-correction'
    : raw === 'dormant' || raw === 'running' ? 'pending' : raw;
}
/** @param {RunStatusFile} snapshot @returns {RunStatusFile} */
export function currentStatus(snapshot) { return journalDisplay(snapshot); }
/** One projection of journal lifecycle and observed controller availability.
 * @param {RunStatusFile} snapshot @returns {RunStatusFile}
 */
function availableStatus(snapshot) {
  const journalStatus = snapshot.journalStatus ?? /** @type {import('./runtime.js').RunStatus} */ (snapshot.status);
  const state = snapshot.host.activation?.state ?? 'unknown';
  // A pending activation may already be restoring bytes before its first invocation.
  const executing = journalStatus === 'running' || journalStatus === 'pending' && !!snapshot.host.activation?.owner;
  const status = snapshot.interruption || executing && state === 'inactive' ? 'interrupted'
    : executing && state === 'unknown' ? 'unknown' : journalStatus;
  const interruption = status === 'interrupted' ? snapshot.interruption ?? {detail:'interrupted',resume:`flowcrew resume ${snapshot.run}`} : undefined;
  return {...snapshot,journalStatus,status,currentStage:status === 'running' ? snapshot.currentStage : null,
    ...(interruption ? {interruption} : {}),
    ...(status === 'running' && !snapshot.attention?.obligations?.length && snapshot.attention?.reason !== 'command_limit' ? {attention:null} : {}),
    ...(status === 'running' ? {} : {step:{label:null,stageLabel:null,attempt:null,startedAt:null,elapsedMs:null}}),
    ...(['interrupted','unknown'].includes(status) ? {
      usage:{...snapshot.usage,activeDurationMs:null},
      attention:snapshot.attention?.obligations?.length || status === 'unknown' && snapshot.attention?.reason === 'recovery_unknown' ? snapshot.attention : {reason:'recovery_unknown',
        detail:`${interruption?.detail ?? 'controller observation unknown'}; flowcrew resume ${snapshot.run}`}}
      : {})};
}
/** @param {RunStatusFile} snapshot @returns {RunStatusFile} */
function journalDisplay(snapshot) {
  const current = availableStatus(snapshot);
  return {...current,...(snapshot.stages ? {stages:snapshot.stages.map(stage => {
    const {commandProgress,...facts} = stage, state = displayedStageState(stage,{...snapshot,status:current.status});
    return {...facts,state,...(commandProgress && (state === 'running' || commandProgress.some(command => command.source || command.reused || command.basis)) ? {commandProgress} : {})};
  })} : {})};
}
/** Reader interpretation of the recorded boot; no state change or automatic resume.
 * @param {RunStatusFile} status @param {string | undefined} boot @returns {RunStatusFile}
 */
export function withCurrentBoot(status, boot) {
  const { interruption: _previous, ...snapshot } = status;
  const journalStatus = status.journalStatus ?? status.status;
  return currentStatus(boot && status.host.boot && boot !== status.host.boot
    && nextLifecycle(/** @type {import('./runtime.js').RunStatus} */ (journalStatus), 'resume') !== null && !status.reclaimed ? {...snapshot,
      step:{...snapshot.step,elapsedMs:null},usage:{...snapshot.usage,activeDurationMs:null},
      attention:{reason:'recovery_unknown',detail:`interrupted by restart; flowcrew resume ${status.run}`},
      interruption:{detail:'interrupted by restart',resume:`flowcrew resume ${status.run}`}} : snapshot);
}
/** @param {RunStatusFile} status */
export function statusLabel(status) { return status.interruption?.detail ?? status.status; }

/** Quiet is an advisory notice, independent of lifecycle attention and stop reasons.
 * @param {RunStatusFile} status
 */
export const activityNotices = status => status.status === 'running'
  ? status.activity?.length ? status.activity.filter(item=>item.state === 'current' && item.observation === 'quiet' && item.notice)
    : (status.commandActivity ?? []).filter(item=>item.state === 'quiet' && item.notice) : [];
/** A running run whose command passed its declared time limit and keeps running: the operator lets it finish or cancels the run.
 * The one predicate the monitor and the session hook share; the journal's `command_limit` fact raises it and the command's end clears it.
 * @param {RunStatusFile} status */
export const commandLimit = status => status.status === 'running' && status.attention?.reason === 'command_limit' ? status.attention : null;

/** Public display disposition, including availability states; escalation remains actionable retained work. An ended run whose delivery is
 * still being written is in progress, so every report of an ended run can name its patch.
 * A run cancelled before any stage began owes no report: nobody has work to act on, and the cancel is the operator's own act.
 * @param {RunStatusFile} snapshot
 */
export const consumerDisposition = snapshot => snapshot.deliveryPending ? {task:'in_progress',report:false} : ({
  preparing:{task:'in_progress',report:false}, pending:{task:'pending',report:false}, running:{task:'in_progress',report:false},
  refused:{task:'completed',report:true}, complete:{task:'completed',report:true}, accepted_blocked:{task:'completed',report:true},
  incomplete:{task:'completed',report:true}, failed:{task:'completed',report:true}, cancelled:{task:'completed',report:snapshot.stages === undefined || workBegan(snapshot) !== undefined},
  parked:{task:'in_progress',report:true}, escalated:{task:'in_progress',report:true},
  interrupted:{task:'in_progress',report:true}, unknown:{task:'in_progress',report:true}
})[snapshot.status];

/** Action identity excludes additive observation metadata and object field order.
 * @param {RunStatusFile} status */
const actionIdentity = status => [
  status.attention && [status.attention.reason, ...(commandLimit(status) ? [status.attention.cursor] : []), status.attention.detail, null, // the place of a retired member: recorded identities still match
    (status.attention.obligations ?? []).map(({kind,detail,owner,members}) => [kind,detail,
      owner && [owner.pid,owner.start,owner.boot,owner.group,owner.authority],
      members.map(({pid,state,parent}) => [pid,state,parent]).sort((a,b) => Number(a[0])-Number(b[0]))])],
  status.interruption && [status.interruption.detail,status.interruption.resume]
];
/** The one Wake rule, shared by the Claude hook and every push transport: a terminal or attention state, a quiet notice, or a command past its limit.
 * Landing follows the end and asks nothing, so a landed run owes no report of how it ended.
 * @param {RunStatusFile} status */
export const reportable = status => !status.reclaimed && (consumerDisposition(status).report || !!status.interruption || activityNotices(status).length > 0 || !!commandLimit(status));
/** The transition a snapshot shows (the Claude hook prefixes its run key). @param {RunStatusFile} status */
export const wakeIdentity = status => [statusLabel(status), status.statusSince, actionIdentity(status), ...activityNotices(status).map(item => item.notice?.cursor)];

/** @param {RunStatusFile} status */
export const activityDetails = status => activityNotices(status).map(item => `${'source' in item ? `${item.source} ${item.lastTool ?? 'execution'}` : `command ${item.command}`}; stage ${item.stage ?? 'none'}: ${item.notice?.message}`).join('; ');

const again = 'FlowCrew could not go on by itself. Resume it to try again, or end it here and keep the work.';
/** @type {Record<string, string>} */
const asks = {
  command_limit:'A command has passed its time limit and is still running. Let it finish, or cancel the run and keep the work.',
  quiet:'Nothing has happened for 10 minutes. Keep waiting, or cancel the run and keep the work.',
  interrupted:'The run was cut off. Resume it, or cancel it and keep the work.',
  unknown:'FlowCrew cannot tell whether the run is still going. Check it, then resume or cancel it.',
  parked:'Give it another round (say what to fix), or end it here and keep the work.',
  'parked recovery_unknown':again,'parked closure_unconfirmed':again,'parked accounting_unsettled':again,'parked claim_unreleased':again,
  'parked command_unfinished':again,escalated:again,
  complete:'Check the result before you accept it.',accepted_blocked:'Check the result and what blocked the rest before you accept it.',
  incomplete:'The work did not pass its check. Decide whether to finish it, start a new run or drop it.',
  failed:'The run failed. Decide whether to keep what it did, start a new run or drop it.',
  cancelled:'Nothing is needed. The work so far is kept.',refused:'Fix what setup refused, then set the run up again.',
};
/** What is asked of the user, in plain words: the one table from state and stop reason, for the notification command and the dashboard.
 * @param {RunStatusFile} status @returns {string} */
export const asked = status => asks[commandLimit(status) ? 'command_limit' : activityNotices(status).length ? 'quiet' : `${status.status} ${status.stopReason}`]
  ?? asks[status.interruption ? 'interrupted' : status.status] ?? 'Nothing is needed.';

/** A finding goes back to the author as a failure only when it shows a command and its output; any other is a note.
 * @param {{command: string, output: string}} finding */
export const isFailure = ({command,output}) => command.trim() !== '' && output.trim() !== '';
/** @param {readonly {command: string, output: string}[]} findings */
export const countFindings = findings => { const failures = findings.filter(isFailure).length; return {failures,notes:findings.length - failures}; };
/** @param {{failures: number}} counts @returns {'failures' | 'no_failure'} */
export const reviewResult = ({failures}) => failures ? 'failures' : 'no_failure';
/** What the last review came to, in one wording for every reader; empty when none ended. @param {RunStatusFile} status */
export const reviewLine = ({lastReview:last,delivery}) => last
  ? `${last.failures ? `${last.failures} failure${last.failures === 1 ? '' : 's'}` : 'no failure'}, ${last.notes} note${last.notes === 1 ? '' : 's'}${last.round ? ` (round ${last.round})` : ''}`
  : delivery?.review === 'unavailable' ? 'no usable answer' : '';

/** The advisory findings to check before accepting, as plain lines; empty when there are none. One wording for the CLI-adjacent readers, the monitor and the end-of-run message.
 * @param {RunStatusFile} status @returns {string[]} */
export const advisoryLines = status => [
  ...(status.delivery?.check === 'not_passed' ? ['The delivered tree did not pass the required commands.']
    : status.delivery?.check === 'none' ? ['Unverified: the brief declares no required command.'] : []),
  ...(status.authorResult ? [`Result claimed by the author: ${status.authorResult}`] : []),
  ...(status.advisoryFindings ?? []).map(item => `${item.text}${item.criterionIds.length ? ` (${item.criterionIds.join(', ')})` : ''}`),
];
/** Those lines as a list, one item to a line. @param {RunStatusFile} status */
export const advisoryList = status => ['to check before accepting:', ...advisoryLines(status)].join('\n- ');
