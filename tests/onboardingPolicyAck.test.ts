import test from 'node:test';
import assert from 'node:assert/strict';
import { computePendingPolicies } from '../src/controllers/onboarding';

// Members who acknowledged policies saved BEFORE the policyVersion field existed
// have no version stored. The Policy page treats that as version 1; onboarding
// (which reads raw rows) must too, or it says "you acknowledged version undefined".

const ME = 'm1';
const P1 = { _id: 'p1', title: 'Parking Policy', version: 1 };
const P2 = { _id: 'p2', title: 'Probation Policy', version: 1 };

test('an acknowledgment with no stored policyVersion counts as version 1 (the reported bug)', () => {
  const acks = [{ policyId: 'p1' }, { policyId: 'p2' }]; // policyVersion missing
  assert.deepEqual(computePendingPolicies([P1, P2], acks, ME), []);
});

test('a normal acknowledgment at the current version is not pending', () => {
  assert.deepEqual(computePendingPolicies([P1], [{ policyId: 'p1', policyVersion: 1 }], ME), []);
});

test('a policy with no version of its own is treated as version 1', () => {
  assert.deepEqual(computePendingPolicies([{ _id: 'p1', title: 'Old' }], [{ policyId: 'p1' }], ME), []);
});

test('an edited policy (version bumped) still requires re-acknowledgment', () => {
  const edited = { ...P1, version: 2 };
  const pending = computePendingPolicies([edited], [{ policyId: 'p1', policyVersion: 1 }], ME);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].requiredVersion, 2);
  assert.equal(pending[0].acknowledgedVersion, 1);
});

test('an edited policy also still blocks a member whose old acknowledgment had no stored version', () => {
  const edited = { ...P1, version: 2 };
  const pending = computePendingPolicies([edited], [{ policyId: 'p1' }], ME);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].acknowledgedVersion, 1);
});

test('a policy the member never acknowledged is pending with acknowledgedVersion null', () => {
  const pending = computePendingPolicies([P1, P2], [{ policyId: 'p1', policyVersion: 1 }], ME);
  assert.deepEqual(pending.map((p) => p._id), ['p2']);
  assert.equal(pending[0].acknowledgedVersion, null);
});