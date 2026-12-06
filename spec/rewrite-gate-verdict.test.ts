import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { answerSchema, type AnswerContext } from '../dist-rewrite/contract/answers.js';

const context: AnswerContext = {
  purpose: 'gate', criterionIds: ['first', 'last'], resultIds: [], commandIds: [], checkpointIds: [],
  roleIds: ['reviewer'], allowBlocked: true, final: true, revision: 'revision',
};
const pass = { status: 'pass', evidence: 'Independent observation.' };
const fail = { status: 'fail', evidence: 'Trailing input was accepted.' };
const finding = { id: 'defect', paths: [], reason: 'Observed defect.', criterionIds: ['last'],
  class: 'regression' };
const answer = (outcome = 'accepted', criteria = { first: pass, last: pass }, findings: unknown[] = []) =>
  ({ kind: 'gate', answer: { outcome, reason: 'Independent review.', criteria, findings, remainingWork: [] } });

describe('gate verdict slim', () => {
  it.each(['accepted', 'accepted_blocked'])('refuses %s with a fail criterion', outcome => {
    for (const final of [false, true]) {
      const schema = answerSchema({ ...context, final });
      const value = answer(outcome, { first: pass, last: fail });
      expect(schema.parse(value).ok).toBe(false);
      expect(z.fromJSONSchema(schema.json).safeParse(value).success).toBe(false);
    }
  });
  it.each(['accepted', 'accepted_blocked'])('refuses %s with a regression finding', outcome => {
    for (const final of [false, true]) for (const kind of ['regression', 'criterion_unmet']) {
      const schema = answerSchema({ ...context, final });
      const value = answer(outcome, undefined, [{ ...finding, class: kind }]);
      expect(schema.parse(value).ok).toBe(false);
      expect(z.fromJSONSchema(schema.json).safeParse(value).success).toBe(false);
    }
  });
  it.each(['accepted', 'accepted_blocked'])('admits an advisory finding with %s', outcome => {
    const value = answer(outcome, undefined, [{ ...finding, class: 'advisory' }]);
    const schema = answerSchema(context);
    expect(schema.parse(value).ok).toBe(true);
    expect(z.fromJSONSchema(schema.json).safeParse(value).success).toBe(true);
  });
  it('needs no brief quote on a failing criterion or a blocking finding, and the wire schema offers none', () => {
    const schema = answerSchema(context);
    expect(schema.parse(answer('rejected_repairable', { first: pass, last: fail }, [finding])).ok).toBe(true);
    expect(JSON.stringify(schema.json)).not.toContain('briefQuote');
    expect(schema.parse(answer('rejected_repairable', { first: pass, last: { ...fail, briefQuote: 'Reject trailing input.' } }, [finding])).ok).toBe(false);
  });
  it('keeps rejection without a violation and final assessment requirements unchanged', () => {
    expect(answerSchema(context).parse(answer('rejected_irreparable')).ok).toBe(true);
    expect(answerSchema(context).parse(answer('rejected_repairable', undefined, [finding])).ok).toBe(true);
    // A repairable rejection must name a blocking finding; advisories and criteria alone do not count.
    const refused = answerSchema(context).parse(answer('rejected_repairable', { first: pass, last: fail }, [{ ...finding, class: 'advisory' }]));
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(refused)).toContain('A repairable rejection must list at least one criterion_unmet or regression finding.');
    expect(answerSchema(context).parse(answer('rejected_repairable', { first: pass, last: fail }, [])).ok).toBe(false);
    expect(answerSchema(context).parse(answer('rejected_repairable', undefined, [{ ...finding, class: 'criterion_unmet' }])).ok).toBe(true);
    const pending = { status: 'not_assessed', evidence: 'Later work remains.', reason: 'pending_work' };
    for (const outcome of ['accepted', 'accepted_blocked']) {
      const value = answer(outcome, { first: pass, last: pending });
      expect(answerSchema(context).parse(value).ok).toBe(false);
      expect(answerSchema({ ...context, final: false }).parse(value).ok).toBe(false);
    }
  });
});
