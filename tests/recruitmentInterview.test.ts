import test from 'node:test';
import assert from 'node:assert/strict';
import { interviewSelectionBlocker, validInterviewStage, validateInterviewStatus, syncInterviewStage } from '../src/services/recruitmentInterviewFlow';
test('future interviews cannot complete or become no-shows; duplicate confirmations are rejected', () => {
  const now = new Date('2026-10-28T08:00:00Z'), i = { start: new Date('2026-10-30T08:00:00Z'), status: 'CONFIRMED' };
  assert.throws(() => validateInterviewStatus(i, 'COMPLETED', now)); assert.throws(() => validateInterviewStatus(i, 'NO_SHOW', now)); assert.throws(() => validateInterviewStatus(i, 'CONFIRMED', now));
  validateInterviewStatus(i, 'CANCELLED', now); validateInterviewStatus(i, 'COMPLETED', new Date('2026-10-30T08:01:00Z'));
});
test('selection needs resolved interviews and feedback; cancelled/no-show sessions do not count as completed', () => {
  assert.equal(interviewSelectionBlocker([]), '');
  assert.match(interviewSelectionBlocker([{ status: 'SCHEDULED' }]), /Finish/);
  assert.match(interviewSelectionBlocker([{ status: 'COMPLETED', feedback: [] }]), /feedback/);
  assert.match(interviewSelectionBlocker([{ status: 'NO_SHOW' }, { status: 'CANCELLED' }]), /No completed/);
  assert.equal(interviewSelectionBlocker([{ status: 'CANCELLED' }, { status: 'COMPLETED', feedback: [{}] }]), '');
});
test('Final interviews use the final round and stage synchronisation preserves advanced rounds and decisions', () => {
  const a = { stage: 'INTERVIEW_1', stages: ['APPLIED', 'SCREENING', 'INTERVIEW_1', 'FINAL_INTERVIEW', 'SELECTED'], interviews: [{ stage: 'INTERVIEW_1', status: 'RESCHEDULED' }, { stage: 'FINAL_INTERVIEW', status: 'COMPLETED' }] };
  assert.throws(() => validInterviewStage(a, 'INTERVIEW_1', 'Final')); assert.throws(() => validInterviewStage(a, 'SELECTED', 'Video'));
  validInterviewStage(a, 'FINAL_INTERVIEW', 'Final'); syncInterviewStage(a); assert.equal(a.stage, 'FINAL_INTERVIEW');
  a.stage = 'SELECTED'; syncInterviewStage(a); assert.equal(a.stage, 'SELECTED');
});
