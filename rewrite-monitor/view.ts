import {activityDetails, activityNotices, advisoryLines, asked, commandLimit, consumerDisposition, reviewLine} from '../rewrite-src/contract/status.mjs';
import {workBegan} from '../rewrite-src/contract/progress.mjs';
import type { RunStatusFile, RunStageStatus, StageSegment } from '../rewrite-src/contract/runtime.js';

/** What a written delivery holds; the server reads it from the delivery itself. */
export interface Changes { readonly files: readonly { readonly path: string; readonly added: number; readonly deleted: number }[]; readonly outside: readonly string[] }

export const styles = `
:root{
  color-scheme:dark;
  /* palette from codex round 2: deep navy ground, frosted panels, pastel state colours */
  --bg:#0d1723; --glass:rgba(24,32,43,.74); --well:rgba(255,255,255,.03); --code:rgba(11,19,29,.4);
  --line:rgba(255,255,255,.19); --line-2:rgba(255,255,255,.11); --hi:rgba(255,255,255,.05);
  --ink:#f0f2f5; --muted:#a7b5c8; --faint:#7f93ac;
  --run:#aacdff; --wait:#edc79d; --ok:#a1d8cc; --bad:#eba8a8; --idle:#7f93ac;
  --run-s:rgba(170,205,255,.15); --wait-s:rgba(237,199,157,.15); --ok-s:rgba(161,216,204,.15); --bad-s:rgba(235,168,168,.15); --idle-s:rgba(127,147,172,.10);
  --blob-a:rgba(74,119,127,.28); --blob-b:rgba(76,87,156,.22); --blob-c:rgba(118,96,141,.15);
  --shadow:0 18px 65px rgba(0,0,0,.17);
  --font:system-ui,"Segoe UI","Microsoft YaHei",-apple-system,sans-serif;
  --mono:ui-monospace,Consolas,"SF Mono",Menlo,monospace;
}
:root[data-theme="light"]{
  color-scheme:light;
  --bg:#e7edf2; --glass:rgba(255,255,255,.67); --well:rgba(255,255,255,.31); --code:rgba(205,218,229,.18);
  --line:rgba(36,62,85,.19); --line-2:rgba(36,62,85,.10); --hi:rgba(255,255,255,.7);
  --ink:#1d2a38; --muted:#526579; --faint:#63778b;
  --run:#3e6399; --wait:#8e5b23; --ok:#267463; --bad:#9c4646; --idle:#63778b;
  --run-s:rgba(62,99,153,.12); --wait-s:rgba(142,91,35,.13); --ok-s:rgba(38,116,99,.12); --bad-s:rgba(156,70,70,.12); --idle-s:rgba(99,119,139,.09);
  --blob-a:rgba(74,119,127,.10); --blob-b:rgba(76,87,156,.08); --blob-c:rgba(118,96,141,.06);
  --shadow:0 18px 65px rgba(66,89,109,.06);
}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{position:relative;min-height:100vh;margin:0;background:var(--bg);color:var(--ink);font:14.5px/1.5 var(--font);-webkit-font-smoothing:antialiased}
.backdrop{position:absolute;inset:0;z-index:-1;pointer-events:none;background:radial-gradient(ellipse at 90% 5%,var(--blob-a),transparent 53%),radial-gradient(ellipse at 2% 54%,var(--blob-b),transparent 52%),radial-gradient(ellipse at 85% 98%,var(--blob-c),transparent 45%)}
.wrap{max-width:920px;margin:0 auto;padding:24px 16px 56px;display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
.i{width:14px;height:14px;flex:none;stroke:currentColor;fill:none;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.glass{background:var(--glass);-webkit-backdrop-filter:blur(26px);backdrop-filter:blur(26px);border:1px solid var(--line);border-radius:22px;box-shadow:var(--shadow),inset 0 1px 0 var(--hi)}
.s-ok{--x:var(--ok);--xs:var(--ok-s)} .s-run{--x:var(--run);--xs:var(--run-s)} .s-wait{--x:var(--wait);--xs:var(--wait-s)}
.s-bad{--x:var(--bad);--xs:var(--bad-s)} .s-idle,.s-off{--x:var(--idle);--xs:var(--idle-s)}
button{font:inherit;cursor:pointer;color:inherit}
:focus-visible{outline:2px solid var(--run);outline-offset:2px}
p{margin:0}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:10px 12px}
.brand{display:flex;align-items:center;gap:9px;margin-right:6px}
.brand h1{margin:0;font-size:19px;font-weight:650;letter-spacing:-.01em}
.logo{width:30px;height:30px;border-radius:10px;display:grid;place-items:center;background:var(--well);border:1px solid var(--line)}
.logo .i{width:18px;height:18px}
.sum{display:flex;flex-wrap:wrap;gap:6px}
.sum a{display:inline-flex;align-items:center;gap:6px;text-decoration:none;color:var(--ink);padding:4px 11px 4px 6px;border-radius:999px;border:1px solid var(--line);background:var(--glass);font-variant-numeric:tabular-nums}
.sum a b{font-size:15px;font-weight:650}
.sum .lb{font-size:12.5px;color:var(--muted)}
.sum a.s-wait{border-color:color-mix(in srgb,var(--wait) 45%,var(--line))}
.sum a.s-wait .lb{color:var(--wait)}
.sum .ic{width:22px;height:22px;border-radius:50%;display:grid;place-items:center;color:var(--x);background:var(--xs)}
.sum .ic .i{width:12px;height:12px}
.tools{margin-left:auto;display:flex;align-items:center;gap:10px}
.snap{font-size:11.5px;color:var(--muted);border:1px dashed var(--line);border-radius:999px;padding:2px 9px}
.iconbtn{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;border:1px solid var(--line);background:var(--well);color:var(--muted);padding:0}
.iconbtn .i{width:15px;height:15px}
main{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
.sym{position:absolute}
h2{margin:10px 4px 0;font-size:11.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--faint)}
.card{padding:18px 20px 14px;display:grid;gap:11px;grid-template-columns:minmax(0,1fr)}
.need{border-color:color-mix(in srgb,var(--wait) 40%,var(--line));box-shadow:var(--shadow),inset 0 1px 0 var(--hi),0 0 0 1px color-mix(in srgb,var(--wait) 18%,transparent),0 0 34px -6px var(--wait-s)}
.r1{display:flex;align-items:flex-start;gap:12px}
.badge{width:26px;height:26px;margin-top:1px;border-radius:50%;flex:none;display:grid;place-items:center;color:var(--x);background:var(--xs);border:1px solid color-mix(in srgb,var(--x) 40%,transparent)}
.badge .i{width:13px;height:13px}
.hd{min-width:0}
h3{margin:0;font-size:17px;font-weight:640;letter-spacing:-.01em;line-height:1.35;overflow-wrap:anywhere}
.sub{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:13px;margin-top:3px}
.proj{font-family:var(--mono);font-size:12.5px;color:var(--muted)}
.state{color:var(--x);font-weight:620}
.s-off .state{color:var(--muted)}
.quiet,.state.quiet{color:var(--muted)}
.ask{background:var(--wait-s);border-radius:14px;padding:11px 14px;display:grid;gap:5px}
.ask .quiet{font-size:12.5px}
.cmd{display:flex;align-items:center;gap:8px;background:var(--code);border:1px solid var(--line-2);border-radius:10px;padding:6px 6px 6px 11px;min-width:0}
.cmd code{flex:1;min-width:0;overflow-wrap:anywhere;font:12.5px/1.5 var(--mono)}
.copy{display:inline-flex;align-items:center;gap:5px;flex:none;border:1px solid var(--line);background:var(--well);border-radius:8px;padding:2px 9px;font-size:12px;color:var(--muted)}
.activity{display:flex;flex-wrap:wrap;align-items:center;gap:8px;color:var(--ink)}
.activity .i{color:var(--run)}
.ago{font-size:12.5px;color:var(--muted)}
.check{display:flex;align-items:center;gap:8px;min-width:0;font-size:13.5px}
.check>.i{color:var(--x)}
.cl{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.check b{color:var(--x);font-weight:620}
.check.s-idle b{color:var(--ink)}
.rej{color:var(--wait);font-weight:620}
.files{border-top:1px solid var(--line-2);padding-top:9px}
.fh{display:flex;flex-wrap:wrap;gap:10px;align-items:baseline;font-size:13px}
.fh>b{font-weight:600}
.fl{list-style:none;margin:5px 0 0;padding:0}
.fl+.fl{margin-top:0}
.fl li{display:flex;gap:12px;align-items:baseline;font:12px/1.7 var(--mono)}
.path{min-width:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dir{color:var(--muted)}
.pm{display:inline-flex;gap:8px;flex:none;font-family:var(--mono);font-size:12px;font-variant-numeric:tabular-nums}
.pm b{font-weight:600;min-width:4.6ch;text-align:right}
.add{color:var(--ok)} .del{color:var(--bad)}
.outside{font-size:12.5px;color:var(--muted);margin-top:4px;overflow-wrap:anywhere}
code{font-family:var(--mono);font-size:12px}
.log{white-space:pre-wrap;color:var(--muted)}
.fail{font-size:12.5px;color:var(--bad);overflow-wrap:anywhere}
a{color:var(--run)}
.link{border:0;background:none;padding:2px 0;font-size:12.5px;color:var(--run);display:inline-flex;align-items:center;gap:4px}
.foot{display:flex;flex-wrap:wrap;gap:4px 22px;align-items:center;font-size:13px;font-variant-numeric:tabular-nums}
.foot b{font-weight:620}
[aria-expanded="true"]>.when-shut,[aria-expanded="false"]>.when-open{display:none}
.det{margin-left:auto;color:var(--muted)}
.det[aria-expanded="true"] .i{transform:rotate(180deg)}
.more{border-top:1px solid var(--line);padding-top:12px;display:grid;gap:9px;grid-template-columns:minmax(0,1fr);font-size:13px;overflow-wrap:anywhere}
.more h4{margin:4px 0 0;font-size:11.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--faint)}
.notes{margin:0;padding-left:18px;font-size:13px;overflow-wrap:anywhere}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:5px 8px 5px 0;border-bottom:1px solid var(--line-2)}
th{font-size:11.5px;color:var(--faint);font-weight:600}
.src{font-size:12px}
@media(max-width:560px){.card{padding:15px 14px 12px}.cl{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}.det{margin-left:0}}
`;

export const symbols = `<svg class="sym" width="0" height="0" aria-hidden="true">
  <symbol id="i-ok" viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7"/></symbol>
  <symbol id="i-run" viewBox="0 0 16 16"><circle cx="8" cy="8" r="3.4" fill="currentColor" stroke="none"/></symbol>
  <symbol id="i-wait" viewBox="0 0 16 16"><path d="M6 4.5v7M10 4.5v7"/></symbol>
  <symbol id="i-bad" viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></symbol>
  <symbol id="i-off" viewBox="0 0 16 16"><rect x="4.8" y="4.8" width="6.4" height="6.4" rx="1.2" fill="currentColor" stroke="none"/></symbol>
  <symbol id="i-idle" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" stroke-dasharray="2.5 2.5"/></symbol>
  <symbol id="i-pulse" viewBox="0 0 16 16"><path d="M1.5 8.5h3l1.6-4 2.6 8 1.8-5 1 1h3"/></symbol>
  <symbol id="i-copy" viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.8c0-.7-.6-1.3-1.3-1.3H3.8c-.7 0-1.3.6-1.3 1.3v5.4c0 .7.6 1.3 1.3 1.3h1.7"/></symbol>
  <symbol id="i-chev" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4"/></symbol>
  <symbol id="i-sun" viewBox="0 0 16 16"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"/></symbol>
  <symbol id="i-moon" viewBox="0 0 16 16"><path d="M13 9.6A5.5 5.5 0 0 1 6.4 3a5.5 5.5 0 1 0 6.6 6.6z"/></symbol>
  <symbol id="i-logo" viewBox="0 0 18 18"><circle cx="3.5" cy="9" r="2"/><circle cx="9" cy="9" r="2"/><circle cx="14.5" cy="9" r="2"/><path d="M5.5 9h1.5M11 9h1.5"/></symbol>
</svg>`;

const escape = (value: string | number) => String(value).replace(/[&<>"']/g,
  character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[character]!);
export const icon = (name: string) => `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const bytes = (n: number) => n < 1e6 ? `${Math.round(n/1e3)} KB` : n < 1e9 ? `${(n/1e6).toFixed(n < 1e7 ? 1 : 0)} MB` : `${(n/1e9).toFixed(2)} GB`;
const duration = (ms: number) => {
  const m = Math.round(Math.max(0,ms)/60000);
  return m < 1 ? `${Math.round(Math.max(0,ms)/1000)}s` : m < 60 ? `${m}m` : `${Math.floor(m/60)}h ${String(m%60).padStart(2,'0')}m`;
};
const tokens = (n: number) => n < 1e3 ? `${n}` : n < 1e6 ? `${Math.round(n/1e3)}k` : `${(n/1e6).toFixed(1)}M`;
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const clock = (at: string) => `<time data-clock datetime="${escape(at)}">${escape(at)}</time>`;
export const needsYou = (s: RunStatusFile) => consumerDisposition(s).report && consumerDisposition(s).task !== 'completed' || activityNotices(s).length > 0 || commandLimit(s) !== null;
export const ended = (s: RunStatusFile) => consumerDisposition(s).task === 'completed';

const states: Partial<Record<RunStatusFile['status'],readonly [string,string]>> = {
  preparing:['idle','Getting ready'],pending:['idle','Waiting to start'],running:['run','Working'],parked:['wait','Stopped, waiting for you'],
  escalated:['wait','Stopped, waiting for you'],unknown:['wait','FlowCrew cannot tell whether it is still going'],
  complete:['ok','Finished'],accepted_blocked:['ok','Finished, except what was blocked'],incomplete:['bad','Ended without passing'],
  failed:['bad','Failed'],refused:['bad','Could not be set up'],cancelled:['off','Cancelled'],
};
const reviewing = 'Review under way';
const focused = (s: RunStatusFile) => s.stages?.find(stage => stage.id === s.focus);
function state(s: RunStatusFile): readonly [string,string] {
  if (s.deliveryPending) return ['run','Writing the result'];
  if (s.interruption) return ['wait',`${s.interruption.detail.charAt(0).toUpperCase()}${s.interruption.detail.slice(1)}`];
  if (commandLimit(s)) return ['wait','A command is past its time limit'];
  if (activityNotices(s).length) return ['wait','Nothing has happened for 10 minutes'];
  const stage = focused(s);
  if (s.status === 'running' && stage?.purpose === 'review') return ['run','Being reviewed'];
  if (s.status === 'running' && stage) {
    const attempt = s.stages!.reduce((sum,item) => sum + (item.purpose === 'review' ? 0 : item.attempts),0);
    return ['run',attempt > 1 ? `Working on attempt ${attempt}` : 'Working on the first attempt'];
  }
  if (s.status === 'parked' && s.attention?.cause === 'resume_refused') return ['wait','Could not resume, waiting for you'];
  if (s.status === 'parked' && s.stopReason === 'attempt_failed') return ['wait','Stopped after a failed check, waiting for you'];
  return states[s.status] ?? ['idle',s.status];
}

type Progress = NonNullable<RunStageStatus['commandProgress']>[number]['state'];
/** Each required command's latest result: the engine's own list for the tree the run stopped at, otherwise the check now running, otherwise the last completed one with its round. */
function results(s: RunStatusFile): { id: string; state: Progress; exit?: number; round?: number }[] {
  if (s.checks && (ended(s) || s.checks.some(({exit}) => exit !== null))) return s.checks.map(({id,exit}) => exit === null ? {id,state:'not_started'} : {id,state:exit ? 'failed' : 'passed',exit});
  const latest = (s.stages ?? []).filter(stage => stage.commandProgress?.length).sort((a,b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? '')).at(-1);
  if (s.lastCheck && !latest?.commandProgress!.some(item => item.state !== 'not_started'))
    return s.lastCheck.checks.map(({id,exit}) => ({id,state:exit === 0 ? 'passed' : 'failed',...(exit === null ? {} : {exit}),round:s.lastCheck!.round}));
  return latest ? latest.commandProgress!.map(item => ({id:item.command,state:item.state}))
    : (s.stages?.find(stage => stage.commands.length)?.commands ?? []).map(id => ({id,state:'not_started'}));
}
const resultWords = ({state,exit}: { state: Progress; exit?: number }) => state === 'failed' && exit !== undefined ? `exited ${exit}` : state.replace('_',' ');
function check(s: RunStatusFile): readonly [string,string,string] {
  const all = results(s), having = (state: Progress) => all.filter(item => item.state === state), failed = having('failed'), passed = having('passed').length, round = all[0]?.round ? `, round ${all[0].round}` : '';
  if (!all.length) return ['idle','No check declared',''];
  if (failed.length) return ['bad','Check failed',(failed.length === 1 ? `${failed[0]!.id} ${resultWords(failed[0]!)}` : `${failed.length} of ${all.length} commands failed`) + round];
  if (passed === all.length) return ['ok','Check passed',(passed === 1 ? all[0]!.id : `${passed} of ${passed}`) + round];
  if (having('running').length) return ['run','Check running',`${passed} of ${all.length} passed`];
  if (passed) return ['idle','Check not finished',`${passed} of ${all.length} passed`];
  return ['idle',ended(s) ? 'Check not run' : 'Check not run yet',`${count(all.length,'command')} declared`];
}
/** Headline, its tone, and what a stored verdict said. */
function review(s: RunStatusFile): readonly [string,boolean,string] | null {
  const stage = s.stages?.filter(stage => stage.purpose === 'review').at(-1), findings = s.advisoryFindings ?? [];
  if (!stage) return null;
  if (stage.state === 'running') return [reviewing,false,''];
  if (!stage.attempts) return [ended(s) ? 'Not reviewed' : 'Review not started',false,''];
  if (stage.verdict?.startsWith('rejected')) return ['Review rejected',true,stage.summary ?? ''];
  if (stage.verdict) return [`Review accepted, ${findings.length ? count(findings.length,'note') : 'no findings'}`,false,findings[0]?.text ?? ''];
  if (s.lastReview) return [`Reviewed: ${reviewLine(s)}`,s.lastReview.failures > 0,''];
  return ['Review gave no answer',false,''];
}
function checkLine(s: RunStatusFile): string {
  if (!s.stages?.length) return '';
  const [tone,headline,detail] = check(s), reviewed = review(s);
  const full = `${headline}${detail && ` (${detail})`}${reviewed ? `. ${reviewed[0]}${reviewed[2] && `: ${reviewed[2]}`}` : ''}`;
  return `<p class="check s-${tone}" data-key="check" title="${escape(full)}">${icon(tone)}<span class="cl"><b>${escape(headline)}</b>${detail && ` <span class="quiet">(${escape(detail)})</span>`}${reviewed
    ? ` · <span${reviewed[1] ? ' class="rej"' : ''}>${escape(reviewed[0])}</span>${reviewed[2] && `: ${escape(reviewed[2])}`}` : ''}</span></p>`;
}

/** Every review finding's reason and command; only its output is folded. */
function reviewFindings(s: RunStatusFile, key: string): string {
  const items = (s.reviewFindings ?? []).map(({text,command,output},index) => `<li>${escape(text)}${command && `<p>Command: <code class="log">${escape(command)}</code></p>`}${output
    && `<button type="button" class="link" aria-expanded="false" aria-controls="o-${key}-${index}"><span class="when-shut">Show output</span><span class="when-open">Hide output</span></button><p class="log fold" id="o-${key}-${index}" hidden>${escape(output)}</p>`}</li>`);
  return items.length ? `<ul class="notes" data-key="findings">${items.join('')}</ul>` : '';
}

function reopen(s: RunStatusFile): string {
  if (!s.reopen) return '<p class="quiet">No session is bound to this run. Ask any Claude Code or Codex session; it finds the run with <code>flowcrew status</code>.</p>';
  const {remote,command} = s.reopen;
  return `${remote ? `<p><a href="${escape(remote)}" target="_blank" rel="noreferrer">Open it on your phone or in a browser</a></p>` : ''}<div class="cmd"><code>${escape(command)}</code><button type="button" class="copy">${icon('copy')}<span>Copy</span></button></div>`;
}
const ask = (s: RunStatusFile) => `<div class="ask" data-key="ask"><p><b>Your call:</b> ${escape(asked(s))}</p>${activityDetails(s) ? `<p class="quiet">${escape(activityDetails(s))}</p>` : ''}${s.reopen ? '<p class="quiet">Reopen the session that launched it:</p>' : ''}${reopen(s)}</div>`;

function activity(s: RunStatusFile): string {
  if (s.status !== 'running') return '';
  const items = s.activity?.filter(item => item.state === 'current') ?? [], item = items.at(-1), at = item?.lastEventAt ?? s.lastActivityAt;
  const words = item?.source === 'command' ? `Running the check${item.command ? `: ${item.command}` : ''}` : (item ? item.source === 'review' : focused(s)?.purpose === 'review') ? reviewing : 'The author is working';
  return `<div class="activity" data-key="activity">${icon('pulse')}<span>${escape(words)}</span>${at ? `<span class="ago">last signal <time data-age datetime="${escape(at)}">${escape(at)}</time> ago</span>` : ''}</div>`;
}

const plusMinus = (added: number, deleted: number) => `<span class="pm"><b class="add">+${added.toLocaleString('en')}</b><b class="del">−${deleted.toLocaleString('en')}</b></span>`;
function changed({files,outside}: Changes, key: string): string {
  const rows = [...files].sort((a,b) => b.added + b.deleted - a.added - a.deleted).map(({path,added,deleted}) => {
    const name = path.lastIndexOf('/') + 1;
    return `<li title="${escape(path)}"><span class="path"><span class="dir">${escape(path.slice(0,name))}</span>${escape(path.slice(name))}</span>${plusMinus(added,deleted)}</li>`;
  }), rest = rows.slice(5), total = (side: 'added' | 'deleted') => files.reduce((sum,file) => sum + file[side],0);
  return `<div class="files" data-key="files"><p class="fh"><b>${files.length ? `${count(files.length,'file')} changed` : 'No project files changed'}</b>${files.length ? plusMinus(total('added'),total('deleted')) : ''}</p>${rows.length ? `<ul class="fl">${rows.slice(0,5).join('')}</ul>` : ''}${rest.length
    ? `<ul class="fl fold" id="f-${key}" hidden>${rest.join('')}</ul><button type="button" class="link" aria-expanded="false" aria-controls="f-${key}"><span class="when-shut">Show ${count(rest.length,'more file')}</span><span class="when-open">Show fewer</span></button>` : ''}${outside.length
    ? `<p class="outside">Also wrote outside the project: ${outside.map(path => `<code>${escape(path)}</code>`).join(', ')}</p>` : ''}</div>`;
}

const channels = [['delivery','Message to the launching session'],['channel','Notification command']] as const;
const failures = (s: RunStatusFile) => channels.flatMap(([field,name]) => {
  const outcome = s.notification[field];
  return outcome && ['failed','timeout'].includes(outcome.result) ? [`<p class="fail" data-key="${field}">${name} failed: ${escape(outcome.detail)}</p>`] : [];
}).join('');

function foot(s: RunStatusFile, now: number, key: string): string {
  const stopped = s.endedAt ?? (s.status === 'running' ? undefined : s.lastActivityAt), {input,cached,output} = s.usage;
  const began = workBegan(s), elapsed = [began && `Elapsed <b>${duration((stopped ? Date.parse(stopped) : now) - Date.parse(began))}</b>`, s.endedAt && `ended ${clock(s.endedAt)}`].filter(Boolean).join(' · ');
  const used = input === undefined ? `<span class="quiet">not reported${ended(s) ? '' : ' yet'}</span>`
    : `<b>${tokens(input)}</b> in${cached === undefined ? '' : ` <span class="quiet">(${tokens(cached)} cached)</span>`}${output === undefined ? '' : ` · <b>${tokens(output)}</b> out`}`;
  return `<div class="foot" data-key="foot">${elapsed && `<span>${elapsed}</span>`}<span>Tokens ${used}</span><button type="button" class="link det" aria-expanded="false" aria-controls="m-${key}">Details${icon('chev')}</button></div>`;
}

function spent(stage: RunStageStatus, s: RunStatusFile, now: number): string {
  const ms = (part: StageSegment) => part.elapsedMs ?? (part.startedAt === null ? null : Math.max(0,Date.parse(part.endedAt ?? (s.status === 'running' ? new Date(now).toISOString() : s.lastActivityAt ?? part.startedAt)) - Date.parse(part.startedAt)));
  const known = (stage.segments ?? []).filter(part => part.kind === 'attempt').map(ms).filter(time => time !== null);
  return known.length ? duration(known.reduce((sum,time) => sum + time,0)) : '—';
}
function step(stage: RunStageStatus, s: RunStatusFile, now: number): string {
  const name = stage.purpose === 'review' ? 'Review' : stage.id.charAt(0).toUpperCase() + stage.id.slice(1).replaceAll('_',' ');
  const result = !stage.attempts && ['pending','dormant'].includes(stage.state) ? 'not started' : stage.state !== 'settled' ? stage.state
    : (stage.verdict ?? (stage.lastEnding === 'delivered' ? 'done' : stage.lastEnding) ?? 'done').replace(/_(repairable|irreparable)$/,'').replaceAll('_',' ');
  const failed = stage.segments?.filter(part => part.ending && part.ending !== 'delivered').length;
  return `<tr data-stage="${escape(stage.id)}"><td>${escape(name)}</td><td>${escape(result)}</td><td>${stage.attempts || '—'}${failed ? ` <span class="quiet">(${failed} without an answer)</span>` : ''}</td><td>${spent(stage,s,now)}</td></tr>`;
}
function details(s: RunStatusFile, now: number, changes: Changes | undefined): string {
  const why = [s.preparationReason,['complete','cancelled'].includes(s.status) ? undefined : s.attention?.detail].filter(Boolean).join('\n');
  const reviewed = s.stages?.filter(stage => stage.purpose === 'review' && stage.summary).at(-1)?.summary, found = s.reviewFindings ?? [], checks = results(s);
  const lines = advisoryLines({...s,advisoryFindings:s.advisoryFindings?.slice(found.length)}).map(escape);
  const queued = s.guidance?.filter(item => item.state === 'pending').length ?? 0;
  const facts = [
    s.checkpoints && `${count(s.checkpoints.count,'checkpoint')} saved${s.checkpoints.latestAt ? `, the latest ${clock(s.checkpoints.latestAt)}` : ''}.`,
    queued && `${count(queued,'guidance message')} queued.`,
    // status decides who holds bytes: only an ended run that is not landed publishes them
    s.heldBytes !== undefined ? `Holds ${bytes(s.heldBytes)} until it is landed.` : s.heldSpacePending && 'Holds space until it is landed; not measured yet.',
  ].filter(Boolean).join(' ');
  const receipts = channels.flatMap(([field,name]) => {
    const outcome = s.notification[field];
    return outcome ? [`<p><span class="quiet">${name}:</span> ${escape(`${outcome.result} (${outcome.state}): ${outcome.detail}`)}</p>`] : [];
  }).join('');
  return `${why ? `<h4>Why it stopped</h4><p class="log">${escape(why)}</p>` : ''}${reviewed ? `<h4>Review, in full</h4><p>${escape(reviewed)}</p>` : ''}${lines.length
    ? `<h4>To check before accepting</h4><ul class="notes">${lines.map(line => `<li>${line}</li>`).join('')}</ul>` : ''}${s.stages?.length
    ? `<h4>Steps</h4><table><thead><tr><th>Step</th><th>Result</th><th>Tries</th><th>Time</th></tr></thead><tbody>${s.stages.map(stage => step(stage,s,now)).join('')}</tbody></table>` : ''}${checks.length
    ? `<p><span class="quiet">Check commands:</span> ${checks.map(item => `<code>${escape(item.id)}</code> ${escape(resultWords(item))}`).join(', ')}</p>` : ''}${facts && `<p>${facts}</p>`}${receipts}${needsYou(s) ? ''
    : `<h4>Reopen the session that launched it</h4>${reopen(s)}`}<p class="quiet src">Run ${escape(s.run)}${s.sourceProject ? `<br>Project ${escape(s.sourceProject)}` : ''}${changes ? '<br>Changed files from the delivery patch (git apply --numstat).' : ''}</p>`;
}

export function runCard(run: string, s: RunStatusFile | string | null, now: number, runKey: string, changes?: Changes): string {
  const key = escape(runKey), head = (tone: string, title: string, sub: string) => `<div class="r1" data-key="heading"><span class="badge" aria-hidden="true">${icon(tone)}</span><div class="hd"><h3>${escape(title)}</h3><p class="sub">${sub}</p></div></div>`;
  if (!s || typeof s === 'string') return `<article class="glass card unavailable s-idle" data-key="${key}" data-status="unavailable">${head('idle',run,`<span class="state quiet">${escape(s || 'No status')}</span>`)}</article>`;
  const [tone,words] = state(s), needs = needsYou(s);
  return `<article class="glass card s-${tone}${needs ? ' need' : ''}" data-key="${key}" data-status="${escape(s.status)}">${head(tone,s.title ?? run,
    `${s.sourceProject ? `<span class="proj">${escape(s.sourceProject.slice(s.sourceProject.lastIndexOf('/') + 1))}</span>` : ''}<span class="state">${escape(words)}</span>`)}${needs ? ask(s) : activity(s)}${checkLine(s)}${reviewFindings(s,key)}${changes
    ? changed(changes,key) : ''}${failures(s)}${foot(s,now,key)}<div class="more fold" data-key="details" id="m-${key}" hidden>${details(s,now,changes)}</div></article>`;
}
export const summary = (statuses: readonly RunStatusFile[]) => ([['wait','Needs you','needs',statuses.filter(needsYou).length],['run','Running','running',statuses.filter(s => !ended(s) && !needsYou(s)).length]] as const)
  .map(([tone,label,id,n]) => `<a class="s-${tone}" href="#${id}"><span class="ic">${icon(tone)}</span><b>${n}</b><span class="lb">${label}</span></a>`).join('');

export const script = `
document.addEventListener('click', e => {
  const fold = e.target.closest('[aria-controls]'), copy = e.target.closest('.copy');
  if (fold) { const open = fold.getAttribute('aria-expanded') !== 'true'; fold.setAttribute('aria-expanded', open); document.getElementById(fold.getAttribute('aria-controls')).hidden = !open; }
  if (copy) {
    const code = copy.previousElementSibling, select = () => getSelection().selectAllChildren(code);
    // Browsers offer the clipboard on localhost and https only.
    if (navigator.clipboard) navigator.clipboard.writeText(code.textContent).then(() => { copy.lastElementChild.textContent = 'Copied'; }, select); else select();
  }
});
const root = document.documentElement, themeBtn = document.getElementById('theme');
const setTheme = theme => {
  const other = theme === 'light' ? 'dark' : 'light';
  root.dataset.theme = theme; themeBtn.title = 'Switch to ' + other + ' theme'; themeBtn.setAttribute('aria-label', themeBtn.title);
  themeBtn.querySelector('use').setAttribute('href', other === 'light' ? '#i-sun' : '#i-moon');
};
themeBtn.onclick = () => setTheme(root.dataset.theme === 'light' ? 'dark' : 'light');
setTheme(matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
function reconcile(current, next) {
  if (current.nodeType === Node.TEXT_NODE) {
    if (current.data !== next.data) current.data = next.data;
    return;
  }
  if (current.nodeType !== Node.ELEMENT_NODE) return;
  // What the reader opened stays open.
  const local = name => name === 'aria-expanded' || name === 'hidden' && current.classList.contains('fold');
  for (const attribute of [...current.attributes]) {
    if (!local(attribute.name) && !next.hasAttribute(attribute.name)) current.removeAttribute(attribute.name);
  }
  for (const attribute of next.attributes) {
    if (!local(attribute.name) && current.getAttribute(attribute.name) !== attribute.value)
      current.setAttribute(attribute.name, attribute.value);
  }
  if (current.tagName === 'TIME') return;
  const keyed = new Map([...current.children].filter(node => node.hasAttribute('data-key'))
    .map(node => [node.getAttribute('data-key'), node]));
  const nextKeys = new Set([...next.children].map(node => node.getAttribute('data-key')));
  for (const [key, node] of keyed) if (!nextKeys.has(key)) node.remove();
  let cursor = current.firstChild;
  for (const incoming of [...next.childNodes]) {
    const key = incoming.nodeType === Node.ELEMENT_NODE ? incoming.getAttribute('data-key') : null;
    let node = key === null ? cursor : keyed.get(key);
    if (!node || node.nodeType !== incoming.nodeType || node.nodeName !== incoming.nodeName
      || key === null && node.nodeType === Node.ELEMENT_NODE && node.hasAttribute('data-key')) {
      node = incoming.cloneNode(true);
      current.insertBefore(node, cursor);
    } else {
      if (node !== cursor) current.insertBefore(node, cursor);
      reconcile(node, incoming);
    }
    cursor = node.nextSibling;
  }
  while (cursor) { const removed = cursor; cursor = cursor.nextSibling; removed.remove(); }
}


const two = n => String(n).padStart(2, '0');
const local = at => { const d = new Date(at); return two(d.getMonth() + 1) + '/' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes()); };
const age = at => { const s = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000)); return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : Math.floor(s / 3600) + 'h'; };
function updateTimes() {
  for (const time of document.querySelectorAll('time')) {
    const value = (time.hasAttribute('data-age') ? age : local)(time.dateTime);
    if (time.textContent !== value) time.textContent = value;
  }
}
async function poll() {
  const health = document.getElementById('poll-health');
  try {
    const response = await fetch('/',{method:'GET',cache:'no-store'});
    if (!response.ok) throw new Error('Refresh unavailable');
    const next = new DOMParser().parseFromString(await response.text(),'text/html');
    const focused = document.activeElement;
    for (const id of ['runs','sum','poll-health']) reconcile(document.getElementById(id),next.getElementById(id));
    if (focused.isConnected && document.activeElement !== focused) focused.focus({preventScroll:true});
    document.title = next.title;
    updateTimes();
  } catch {
    health.firstChild.data = 'Cannot refresh, showing ';
  } finally { setTimeout(poll,5000); }
}
updateTimes(); setInterval(updateTimes,1000); setTimeout(poll,5000);
`;
