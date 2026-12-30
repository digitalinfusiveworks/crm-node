import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lapsedPackDeduction } from '../src/services/emailCreditService';

test('removes the whole pack when nothing was spent from it', () => {
  assert.equal(lapsedPackDeduction({ planCredits: 100, purchasedCredits: 1000, usedCredits: 40 }, 1000), 1000);
});

test('plan credits are spent first, so only the overflow touched the pack', () => {
  // 100 plan + 1000 pack; 400 used -> 300 came from the pack, 700 left
  assert.equal(lapsedPackDeduction({ planCredits: 100, purchasedCredits: 1000, usedCredits: 400 }, 1000), 700);
});

test('never removes more than the pack holds or more than is unspent', () => {
  assert.equal(lapsedPackDeduction({ planCredits: 0, purchasedCredits: 5000, usedCredits: 0 }, 1000), 1000);
  assert.equal(lapsedPackDeduction({ planCredits: 0, purchasedCredits: 1000, usedCredits: 1000 }, 1000), 0);
});
