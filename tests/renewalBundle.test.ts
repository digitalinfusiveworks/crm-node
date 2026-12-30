import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sumParts } from '../src/services/payments/renewalBundleService';

test('the bundle is the sum of its halves, each taxed on its own', () => {
  const t = sumParts([
    { taxableMinor: 100_000, taxMinor: 18_000, totalMinor: 118_000 },
    { taxableMinor: 50_001, taxMinor: 9_000, totalMinor: 59_001 },
  ]);
  assert.deepEqual(t, { taxableMinor: 150_001, taxMinor: 27_000, totalMinor: 177_001 });
  assert.equal(t.taxableMinor + t.taxMinor, t.totalMinor);
});

test('a plan-only bundle equals the plan alone', () => {
  assert.deepEqual(sumParts([{ taxableMinor: 5, taxMinor: 1, totalMinor: 6 }]), { taxableMinor: 5, taxMinor: 1, totalMinor: 6 });
});
