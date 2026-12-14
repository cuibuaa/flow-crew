// The run progress line: elapsed time and stage, in the status line and the run's task entry.
// No remaining-time estimate: medians of earlier runs' stage durations missed the real remainder by a median of 81%
// (repair rounds and waiting), so showing one would mislead.
/** @typedef {import('./runtime.js').RunStatusFile} RunStatusFile */

/** @param {RunStatusFile} status */
const isTerminal = status => !['preparing', 'pending', 'running', 'parked', 'escalated', 'interrupted', 'unknown'].includes(status.status);
/** @param {number} n */
const time = n => n < 60 ? `${n}s` : n < 3600 ? `${Math.floor(n / 60)}m${n % 60}s` : `${Math.floor(n / 3600)}h${Math.floor(n % 3600 / 60)}m`;

/** When the run began to work; `startedAt` is when setup admitted it. @param {RunStatusFile} status */
export const workBegan = status => status.stages?.flatMap(stage => stage.startedAt ?? []).sort()[0];

/** A terminal run's elapsed time ends at its end. @param {RunStatusFile} status @param {number} now @returns {string | null} */
export function elapsed(status, now) {
  const end = isTerminal(status) ? Date.parse(status.endedAt ?? '') : now, began = workBegan(status);
  return began && Number.isFinite(end) ? time(Math.floor(Math.max(0, (end - Date.parse(began)) / 1000) || 0)) : null;
}

/** `<label> · elapsed <t> · <stage>`.
 * @param {string} label @param {RunStatusFile} status @param {number} now */
export function progressLine(label, status, now) {
  const stage = status.status === 'running' ? (status.focus === status.currentStage ? status.step.stageLabel ?? status.focus : status.focus) ?? status.status
    : `${status.interruption?.detail ?? status.status}${status.focus ? `/${status.focus}` : ''}`;
  const spent = elapsed(status, now);
  return `${label}${spent === null ? '' : ` · elapsed ${spent}`} · ${stage}`;
}
