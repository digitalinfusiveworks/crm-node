import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPurchase } from '../src/services/entitlementService';
import { FREE_OWNER_SEATS } from '../src/config/plans';
import { poolSeatLimit } from '../src/services/extraPool';
import { PLAN_SEEDS } from '../src/config/plans';

const limits = { ...PLAN_SEEDS.find((p) => p.code === 'base')!.limits, seats: 1 };

test('10 seats = 10 in total: the owner takes one of them (you pay for 10: you + 9 teammates)', () => {
  assert.equal(FREE_OWNER_SEATS, 0);
  assert.equal(applyPurchase(limits, { seats: 10, status: 'active' }, null, true).seats, 10);
});

test('extras add to that; with no paid main plan the owner is the one seat plus extras', () => {
  assert.equal(poolSeatLimit(10, true, { count: 1, seats: 5, modules: [] }), 15);
  assert.equal(poolSeatLimit(1, false, { count: 1, seats: 5, modules: [] }), 6);
});

test('when the paid plan ends the limit falls back to the owner alone', () => {
  assert.equal(applyPurchase(limits, { seats: 10, status: 'expired' }, null, false).seats, 1);
});
