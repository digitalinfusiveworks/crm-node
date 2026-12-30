import test from 'node:test';
import assert from 'node:assert/strict';
import { wfhDaysByMonth, checkWfhMonthlyAllowance, wfhMonthLabel, wfhAllowanceMessage, effectiveWfhLimit } from '../src/utils/wfhRules';

test('days are grouped by calendar month; a half-day counts 0.5', () => {
  assert.deepEqual(wfhDaysByMonth(['2099-03-30', '2099-03-31', '2099-04-01']), { '2099-03': 2, '2099-04': 1 });
  assert.deepEqual(wfhDaysByMonth(['2099-03-30'], 0.5), { '2099-03': 0.5 });
  assert.deepEqual(wfhDaysByMonth([]), {});
});

test('within the allowance: ok, including landing exactly on it', () => {
  assert.deepEqual(checkWfhMonthlyAllowance(2, {}, { '2099-03': 2 }), { ok: true });
  assert.deepEqual(checkWfhMonthlyAllowance(4, { '2099-03': 1 }, { '2099-03': 3 }), { ok: true });
});

test('over the allowance: reports the month, what is used and what is left', () => {
  assert.deepEqual(checkWfhMonthlyAllowance(2, { '2099-03': 2 }, { '2099-03': 1 }),
    { ok: false, month: '2099-03', used: 2, requested: 1, limit: 2, remaining: 0 });
  assert.deepEqual(checkWfhMonthlyAllowance(3, { '2099-03': 2 }, { '2099-03': 2 }),
    { ok: false, month: '2099-03', used: 2, requested: 2, limit: 3, remaining: 1 });
});

test('a request over two months is checked per month, earliest first', () => {
  assert.deepEqual(checkWfhMonthlyAllowance(2, {}, { '2099-03': 2, '2099-04': 2 }), { ok: true });
  const r: any = checkWfhMonthlyAllowance(2, { '2099-04': 1 }, { '2099-04': 2, '2099-03': 2 });
  assert.equal(r.ok, false);
  assert.equal(r.month, '2099-04');
});

test('raising the allowance (admin) makes the same request fit; half-day amounts add up exactly', () => {
  const used = { '2099-03': 1.5 };
  assert.equal((checkWfhMonthlyAllowance(2, used, { '2099-03': 1 }) as any).ok, false);
  assert.deepEqual(checkWfhMonthlyAllowance(4, used, { '2099-03': 1 }), { ok: true });
  assert.deepEqual(checkWfhMonthlyAllowance(2, used, { '2099-03': 0.5 }), { ok: true });
});

test('month labels read naturally', () => {
  assert.equal(wfhMonthLabel('2026-11'), 'November 2026');
  assert.equal(wfhMonthLabel('2099-03'), 'March 2099');
});

test('messages: first-use wording, partly-used wording, singular days, and who set the limit', () => {
  const none: any = checkWfhMonthlyAllowance(2, {}, { '2026-11': 3 });
  assert.equal(wfhAllowanceMessage(none, false), 'This request needs 3 days of WFH in November 2026, but your limit is 2 days per month');
  assert.equal(wfhAllowanceMessage({ ...none, limit: 1 }, true), 'This request needs 3 days of WFH in November 2026, but your limit is 1 day per month (limit set by your admin)');
  const some: any = checkWfhMonthlyAllowance(4, { '2026-11': 3 }, { '2026-11': 2 });
  assert.equal(wfhAllowanceMessage(some, false), 'You have 1 day of WFH left in November 2026 (3 of 4 already used or pending), but this request needs 2');
});

test('the person\'s own allowance still wins over the workspace default', () => {
  assert.deepEqual(effectiveWfhLimit(6, 2), { limit: 6, isCustom: true });
  assert.deepEqual(effectiveWfhLimit(null, 2), { limit: 2, isCustom: false });
});
