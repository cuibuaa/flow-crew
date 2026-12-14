// All compatibility retirement belongs here; decoders retain their own live-field validation.
// Recorded fixed graphs may carry obsolete gate instructions; live writes remain strict.
// `renamed` reads a recorded value under its current name.
const renamedReason = { gate_irreparable: 'review_irreparable' };
const inventory = {
  journalPayload: { fields: [], children: { launch: 'launch', plan: 'admittedPlan', checkpoint: 'checkpoint',
    receipt: 'commandReceipt', reservation: 'reservation', measured: 'setupEvidence', conclusion: 'conclusion',
    invocation: 'invocation', intent: 'intent', operation: 'operation' } },
  projection: { fields: [], children: { launch: 'launch', plan: 'admittedPlan', revisions: 'admittedPlan',
    received: 'attempt', attempts: 'attempt', commands: 'commandReceipt', reservations: 'reservation',
    checkpoints: 'checkpoint', lineage: 'lineage', timeline: 'timeline', invocations: 'invocation',
    closedInvocations: 'invocation', intents: 'intent', operations: 'operation', transitions: 'gateTransition', conclusion: 'conclusion' } },
  conclusion: { fields: [], renamed: { reason: renamedReason } },
  status: { fields: ['gates', 'backstop'], renamed: { stopReason: renamedReason },
    children: { attention: 'attention', stages: 'recordedStage', plan: 'statusPlan', activity: 'activity' } },
  attention: { fields: ['condition'], renamed: { reason: renamedReason } },
  statusPlan: { fields: [], children: { pending: 'recordedPlan' } },
  activity: { fields: [], renamed: { source: { gate: 'review' } } },
  launch: { fields: [], children: { plan: 'recordedPlan', setup: 'setupEvidence', roles: 'recordedRole' } },
  recordedRole: { fields: ['prompt'] },
  admittedPlan: { fields: [], children: { plan: 'recordedPlan' } },
  reservation: { fields: [], children: { key: 'commandKey', receipt: 'commandReceipt', invocation: 'invocation' } },
  timeline: { fields: [], children: { stages: 'stageHistory' } },
  stageHistory: { fields: [], children: { definition: 'recordedStage', segments: 'stageSegment' } },
  stageSegment: { fields: [] },
  invocation: { fields: [] },
  intent: { fields: [], children: { intervention: 'intervention' } },
  intervention: { fields: [] },
  operation: { fields: [], children: { intent: 'intent' } },
  gateTransition: { fields: [] },
  lineage: { fields: [], children: { receipt: 'commandReceipt', checkpoint: 'checkpoint' } },
  plan: { fields: ['observations'], children: { stages: 'stage' } },
  recordedPlan: { fields: ['observations'], children: { stages: 'recordedStage' } },
  stage: { fields: ['skills'] },
  recordedStage: { fields: ['skills'], gateFields: ['instruction'], renamed: { purpose: { gate: 'review' } } },
  attempt: { fields: [], children: { answer: 'stageAnswer' } },
  stageAnswer: { fields: [], children: { answer: 'answer' } },
  answer: { fields: ['observations'] },
  commandKey: { fields: ['observation'] },
  commandReceipt: { fields: ['observed'], children: { key: 'commandKey', answer: 'stageAnswer' } },
  checkpoint: { fields: ['observed'] },
  brief: { fields: ['bounds'], children: { commands: 'command' } },
  command: { fields: ['unconfined'] },
  config: { fields: ['bounds', 'adapterInputLimitChars', 'sharedCaches', 'devices', 'providerHomes'] },
  owner: { fields: ['unconfined'] },
  processReceipt: { fields: ['grant'], children: { owner: 'owner' } },
  setupEvidence: { fields: ['nativeGrant'], children: { commands: 'commandReceipt' } },
  authority: { fields: ['purposes', 'providers', 'aliases'], children: { commands: 'commandContext', outputs: 'output' } },
  commandContext: { fields: ['grant'] },
  output: { fields: ['provision', 'mutation'] },
};
/** Discard retired keys without interpreting their values and give renamed values their current name; unknown keys reach the receiving schema.
 * @param {unknown} value @param {keyof typeof inventory} scope @param {(line:string)=>void} [advisory]
 * @param {(value:any, scope:keyof typeof inventory)=>any} [decode]
 * @returns {any}
 */
export function ignoreRetired(value, scope, advisory, decode) {
  /** @type {string[]} */
  const removed = [];
  /** @param {any} value @param {keyof typeof inventory} scope @param {string} prefix @returns {any} */
  const visit = (value, scope, prefix) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const entry = inventory[scope];
    const gateFields = /** @type {readonly string[]} */ ('gateFields' in entry && value.purpose === 'gate' ? entry.gateFields : []);
    const renamed = /** @type {Record<string,Record<string,string>>} */ ('renamed' in entry ? entry.renamed : {});
    const valueType = value.type;
    const result = Object.fromEntries(Object.entries(value).flatMap(([key, value]) => {
      if (entry.fields.some(field => field === key) || gateFields.includes(key)) { removed.push(prefix + key); return []; }
      const children = /** @type {Record<string,keyof typeof inventory>} */ ('children' in entry ? entry.children : {});
      const child = scope === 'journalPayload' && key === 'receipt' && ['attempt_received', 'attempt_settled'].includes(valueType)
        ? 'attempt' : Object.hasOwn(children, key) ? children[key] : undefined;
      if (child) value = Array.isArray(value) ? value.map((item, index) => visit(item, child, `${prefix}${key}[${index}].`))
        : visit(value, child, `${prefix}${key}.`);
      else if (Object.hasOwn(renamed, key) && typeof value === 'string' && Object.hasOwn(renamed[key], value)) value = renamed[key][value];
      return [[key, value]];
    }));
    return decode ? decode(result, scope) : result;
  };
  const result = visit(value, scope, '');
  if (removed.length) advisory?.(`${removed.join(', ')}: retired and ignored; all authors/providers/commands run with host-account rights; these keys constrain nothing.`);
  return result;
}
