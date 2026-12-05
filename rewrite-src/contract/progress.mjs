// The run progress line: elapsed time and stage, in the status line and the run's task entry.
// No remaining-time estimate: medians of earlier runs' stage durations missed the real remainder by a median of 81%
// (repair rounds and waiting), so showing one would mislead.
/** @typedef {import('./runtime.js').RunStatusFile} RunStatusFile */

/** @param {RunStatusFile} status */
const isTerminal = status => !['preparing', 'pending', 'running', 'parked', 'escalated', 'interrupted', 'unknown'].includes(status.status);
/** @param {number} n */
const time = n => n < 60 ? `${n}s` : n < 3600 ? `${Math.floor(n / 60)}m${n % 60}s` : `${Math.floor(n / 3600)}h${Math.floor(n % 3600 / 60)}m`;

/** `<label> · elapsed <t> · <stage>`; a terminal run's elapsed time ends at its end.
 * @param {string} label @param {RunStatusFile} status @param {number} now */
export function progressLine(label, status, now) {
  const stage = status.status === 'running' ? (status.focus === status.currentStage ? status.step.stageLabel ?? status.focus : status.focus) ?? status.status
    : `${status.interruption?.detail ?? status.status}${status.focus ? `/${status.focus}` : ''}`;
  const end = isTerminal(status) ? Date.parse(status.endedAt ?? '') : now;
  const elapsed = status.startedAt && Number.isFinite(end) ? Math.floor(Math.max(0, (end - Date.parse(status.startedAt)) / 1000) || 0) : null;
  return `${label}${elapsed === null ? '' : ` · elapsed ${time(elapsed)}`} · ${stage}`;
}
