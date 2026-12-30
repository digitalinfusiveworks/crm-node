import test from 'node:test';
import assert from 'node:assert/strict';
import { renderVariables, extractTokens, unknownTokens, reentryDecision, signUnsub, verifyUnsub, validateWorkflow, matchesFilters, nextStepId, evaluateCheck, exitDecision, fingerprint, UNIT_MS } from '../src/services/automation/rules';

test('variables: value, inline fallback, built-in fallback, and missing is reported (never sent blank)', () => {
  assert.equal(renderVariables('Hi {{first_name}}', { first_name: 'Asha' }).text, 'Hi Asha');
  assert.equal(renderVariables('Hi {{first_name|there}}', {}).text, 'Hi there');
  const r = renderVariables('Hi {{deal_name}}', {});
  assert.deepEqual(r.missing, ['deal_name']);
  assert.equal(renderVariables('<b>{{first_name}}</b>', { first_name: '<x>' }, (s) => s.replace(/</g, '&lt;')).text, '<b>&lt;x></b>');
});

test('variables: unknown tokens are detected', () => {
  assert.deepEqual(extractTokens('{{first_name}} {{a|b}}').map((t) => t.key), ['first_name', 'a']);
  assert.deepEqual(unknownTokens('{{first_name}} {{bogus}}'), ['bogus']);
});

test('re-entry: never / cooldown / always / already active', () => {
  assert.equal(reentryDecision({ policy: 'never', cooldownDays: 0, hasActive: false, hasAny: true }).allowed, false);
  assert.equal(reentryDecision({ policy: 'never', cooldownDays: 0, hasActive: false, hasAny: false }).allowed, true);
  assert.equal(reentryDecision({ policy: 'always', cooldownDays: 0, hasActive: true, hasAny: true }).allowed, false);
  const now = new Date('2026-01-31T00:00:00Z');
  assert.equal(reentryDecision({ policy: 'after_completion', cooldownDays: 30, hasActive: false, hasAny: true, lastFinishedAt: new Date(now.getTime() - 10 * UNIT_MS.days), now }).allowed, false);
  assert.equal(reentryDecision({ policy: 'after_completion', cooldownDays: 30, hasActive: false, hasAny: true, lastFinishedAt: new Date(now.getTime() - 31 * UNIT_MS.days), now }).allowed, true);
});

test('unsubscribe token: round-trips and rejects tampering', () => {
  const t = signUnsub({ w: 'w1', e: 'a@b.co' }, 's3cret');
  assert.equal(verifyUnsub(t, 's3cret')?.e, 'a@b.co');
  assert.equal(verifyUnsub(t, 'other'), null);
  const [b, s] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ w: 'w1', e: 'evil@x.co' })).toString('base64url');
  assert.equal(verifyUnsub(`${forged}.${s}`, 's3cret'), null);
  assert.equal(verifyUnsub('garbage', 's3cret'), null);
  assert.ok(b);
});

test('filters: source / status / value', () => {
  assert.equal(matchesFilters({ sources: ['Website'] }, { source: 'Website' }).ok, true);
  assert.equal(matchesFilters({ sources: ['Website'] }, { source: 'Referral' }).ok, false);
  assert.equal(matchesFilters({ minValue: 1000 }, { value: 500 }).ok, false);
});

test('validation: needs a trigger, steps, and an email template that exists', () => {
  const env = { templates: new Map(), emailReady: true };
  const none = validateWorkflow({ name: 'x', trigger: { type: 'lead_created' }, steps: [] }, env as any);
  assert.ok(none.length > 0);
  const missingTpl = validateWorkflow({ name: 'x', trigger: { type: 'lead_created' }, steps: [{ id: 's1', type: 'email', config: { templateId: 'nope' } }] }, env as any);
  assert.ok(missingTpl.some((i) => i.stepId === 's1'));
  const badTrig = validateWorkflow({ name: 'x', trigger: { type: 'nonsense' }, steps: [{ id: 's1', type: 'end' }] }, env as any);
  assert.ok(badTrig.length > 0);
});

test('steps: sequential flow, forward goto, end; response exit; fingerprint is stable and change-sensitive', () => {
  const steps = [{ id: 'a', type: 'wait' }, { id: 'b', type: 'end' }];
  assert.equal(nextStepId(steps as any, 'a'), 'b');
  assert.equal(nextStepId(steps as any, 'b'), null);
  assert.equal(nextStepId(steps as any, 'a', { action: 'end' }), null);
  assert.equal(evaluateCheck('responded', undefined, { responded: true, contactLogged: false }), true);
  assert.ok(exitDecision({ onResponse: true }, { triggerType: 'lead_created', recordType: 'lead', responded: true, recordGone: false } as any));
  assert.equal(exitDecision({ onResponse: false }, { triggerType: 'lead_created', recordType: 'lead', responded: true, recordGone: false } as any), null);
  const d = { trigger: { type: 'lead_created' }, steps, entry: {}, exit: {} };
  assert.equal(fingerprint(d), fingerprint(JSON.parse(JSON.stringify(d))));
  assert.notEqual(fingerprint(d), fingerprint({ ...d, steps: [steps[0]] }));
});

// ── Per-form triggers, new steps and conditions ─────────────────────────────
import { msUntilIstTime, TRIGGER_BY_TYPE, STEP_TYPES } from '../src/services/automation/rules';

test('triggers: form / appointment / popup triggers exist and start from a lead', () => {
  for (const t of ['form_submitted', 'appointment_booked', 'popup_submitted']) {
    assert.equal(TRIGGER_BY_TYPE[t].record, 'lead');
    assert.equal(TRIGGER_BY_TYPE[t].area, 'Forms & bookings');
  }
});

test('filters: originIds targets one specific form; empty list means every form', () => {
  assert.equal(matchesFilters({ originIds: ['f1'] }, { originId: 'f1' }).ok, true);
  assert.equal(matchesFilters({ originIds: ['f1'] }, { originId: 'f2' }).ok, false);
  assert.equal(matchesFilters({ originIds: ['f1'] }, { originId: null }).ok, false);
  assert.equal(matchesFilters({ originIds: [] }, { originId: 'f2' }).ok, true);
});

test('conditions: origin_is / has_email / has_phone', () => {
  const base = { responded: false, contactLogged: false, optedOut: false };
  assert.equal(evaluateCheck('origin_is', 'f1', { ...base, originId: 'f1' }), true);
  assert.equal(evaluateCheck('origin_is', 'f1', { ...base, originId: 'f2' }), false);
  assert.equal(evaluateCheck('has_email', undefined, { ...base, hasEmail: true }), true);
  assert.equal(evaluateCheck('has_phone', undefined, { ...base, hasPhone: false }), false);
});

test('wait_until: next IST clock time, never zero, rolls to tomorrow when already past', () => {
  // 2026-03-01 04:00 UTC = 09:30 IST
  const now = new Date('2026-03-01T04:00:00Z');
  assert.equal(msUntilIstTime(10, 0, now), 30 * 60_000);          // 10:00 IST is 30 min away
  assert.equal(msUntilIstTime(9, 0, now), 23.5 * 3_600_000);      // 09:00 already passed → tomorrow
  assert.equal(msUntilIstTime(9, 30, now), 24 * 3_600_000);       // exactly now → a full day, never 0
});

test('validation: new steps need their settings', () => {
  const env = { templates: new Map(), emailReady: true, memberIds: new Set(['m1']) };
  const run = (steps: any[], trig = 'form_submitted') => validateWorkflow({ name: 'x', trigger: { type: trig }, steps }, env as any);
  assert.ok((STEP_TYPES as readonly string[]).includes('wait_until'));
  assert.ok(run([{ id: 's1', type: 'wait_until', config: {} }]).some((i) => i.stepId === 's1'));
  assert.equal(run([{ id: 's1', type: 'wait_until', config: { hour: 10, minute: 0 } }]).length, 0);
  assert.ok(run([{ id: 's1', type: 'assign_owner', config: {} }]).some((i) => i.stepId === 's1'));
  assert.ok(run([{ id: 's1', type: 'assign_owner', config: { memberId: 'gone' } }]).some((i) => /no longer/.test(i.message)));
  assert.equal(run([{ id: 's1', type: 'assign_owner', config: { memberId: 'm1' } }]).length, 0);
  assert.ok(run([{ id: 's1', type: 'notify_user', config: { memberId: 'm1' } }]).some((i) => /message/.test(i.message)));
  assert.equal(run([{ id: 's1', type: 'notify_user', config: { memberId: 'm1', message: 'Hi {{first_name}}' } }]).length, 0);
  assert.ok(run([{ id: 's1', type: 'assign_owner', config: { memberId: 'm1' } }], 'deal_won').some((i) => i.stepId === 's1')); // deal trigger cannot assign a lead owner
});
