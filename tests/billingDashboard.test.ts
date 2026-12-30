import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRows, summarise, cycleLabel, PurchaseInput } from '../src/services/payments/dashboardService';

const NOW = new Date('2027-01-20T00:00:00Z');
const main: PurchaseInput = { id: 'm', source: 'main', billing: 'monthly', termMonths: 1, status: 'active', validUntil: new Date('2027-02-01'), nextChargeAt: new Date('2027-02-01'), seats: 10, seatMonthlyMinor: 199000, modules: [{ key: 'crm', monthlyMinor: 99900 }] };
const hrms: PurchaseInput = { id: 'x1', source: 'extra', billing: 'prepaid', termMonths: 12, status: 'active', validUntil: new Date('2028-01-13'), seats: 0, seatMonthlyMinor: 0, modules: [{ key: 'hrms', monthlyMinor: 99900 }] };

test('cycle labels', () => { assert.equal(cycleLabel(1), 'Monthly'); assert.equal(cycleLabel(12), 'Yearly'); assert.equal(cycleLabel(24), '24 months'); });

test('seats and each module are separate rows with their own date and amount', () => {
  const rows = buildRows([main, hrms], NOW);
  assert.deepEqual(rows.map((r) => r.name), ['10 paid seats', 'CRM', 'HRMS']);
  const h = rows.find((r) => r.name === 'HRMS')!;
  assert.equal(h.cycleLabel, 'Yearly'); assert.equal(h.amountMinor, 99900 * 12); assert.equal(h.validUntil?.toISOString().slice(0, 10), '2028-01-13');
  assert.equal(rows[0].amountMinor, 199000); assert.equal(rows[0].autoRenew, true); assert.equal(h.autoRenew, false);
});

test('metrics: monthly recurring, prepaid per year, the seats bought are the total (owner included) when no pool figure', () => {
  const m = summarise(buildRows([main, hrms], NOW), null);
  assert.equal(m.monthlyRecurringMinor, 199000 + 99900); assert.equal(m.prepaidPerYearMinor, 99900 * 12);
  assert.equal(m.activeSubscriptions, 3); assert.equal(m.paidSeatsActive, 10); assert.equal(m.totalSeats, 10);
});

test('paid seats and CRM expired: CRM blocked, annual HRMS stays and is owner access only', () => {
  const rows = buildRows([{ ...main, status: 'expired' }, hrms], NOW);
  assert.equal(rows.find((r) => r.name === 'CRM')!.access, 'blocked');
  assert.equal(rows.find((r) => r.name === '10 paid seats')!.state, 'expired');
  const h = rows.find((r) => r.name === 'HRMS')!;
  assert.equal(h.state, 'active'); assert.equal(h.access, 'owner_access');
  assert.equal(summarise(rows, null).totalSeats, 1);
});

test('past due is grace; a stopped monthly extra is ending and not counted as recurring', () => {
  const extraMonthly: PurchaseInput = { id: 'x2', source: 'extra', billing: 'monthly', termMonths: 1, status: 'active', cancelAtPeriodEnd: true, validUntil: new Date('2027-02-01'), seats: 5, seatMonthlyMinor: 100000, modules: [] };
  const rows = buildRows([{ ...main, status: 'past_due' }, extraMonthly], NOW);
  assert.equal(rows.find((r) => r.id === 'm:seats')!.access, 'grace');
  const e = rows.find((r) => r.id === 'x2:seats')!;
  assert.equal(e.state, 'ending'); assert.equal(e.canReactivate, true); assert.equal(e.canCancel, false); assert.equal(e.nextChargeAt, undefined);
  assert.equal(summarise(rows, null).monthlyRecurringMinor, 199000 + 99900);
});

test('prepaid row past its end date reads expired even if status still says active', () => {
  const rows = buildRows([{ ...hrms, validUntil: new Date('2027-01-01') }], NOW);
  assert.equal(rows[0].state, 'expired'); assert.equal(rows[0].access, 'blocked');
});

test('main plan rows carry no per-purchase actions; extras do', () => {
  const rows = buildRows([main, { id: 'x3', source: 'extra', billing: 'monthly', termMonths: 1, status: 'past_due', validUntil: new Date('2027-02-01'), seats: 2, seatMonthlyMinor: 1, modules: [] }], NOW);
  assert.equal(rows.find((r) => r.id === 'm:seats')!.canCancel, false);
  assert.equal(rows.find((r) => r.id === 'x3:seats')!.canPayNow, true);
});
