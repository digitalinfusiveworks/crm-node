import test from 'node:test';
import assert from 'node:assert/strict';
import { computeReminderTimes, dueReminders, morningOfDay } from '../src/services/appointmentReminders';

// Reminder timing rules: 08:00 on the appointment day + 1 hour before, in the form's timezone.
// IST = UTC+5:30, so 17:00 IST = 11:30 UTC, 16:00 IST = 10:30 UTC, 08:00 IST = 02:30 UTC.

const TZ = 'Asia/Kolkata';
const iso = (d: Date | null) => (d ? d.toISOString() : null);

test('5 PM IST on 6 Nov 2026 → reminders at 8:00 AM and 4:00 PM IST the same day', () => {
  const start = new Date('2026-11-06T11:30:00Z'); // 17:00 IST
  const t = computeReminderTimes(start, TZ, new Date('2026-11-01T06:00:00Z'));
  assert.equal(iso(t.morning), '2026-11-06T02:30:00.000Z'); // 08:00 IST
  assert.equal(iso(t.oneHour), '2026-11-06T10:30:00.000Z'); // 16:00 IST
});

test('morning is 8 AM of the slot\'s LOCAL day, not the UTC day (early-morning slot east of UTC)', () => {
  // 06 Nov 00:30 IST == 05 Nov 19:00 UTC — local day is the 6th
  assert.equal(iso(morningOfDay(new Date('2026-11-05T19:00:00Z'), TZ)), '2026-11-06T02:30:00.000Z');
});

test('works in other timezones (America/New_York, EST in November = UTC-5)', () => {
  const start = new Date('2026-11-06T22:00:00Z'); // 17:00 EST
  const t = computeReminderTimes(start, 'America/New_York', new Date('2026-11-01T00:00:00Z'));
  assert.equal(iso(t.morning), '2026-11-06T13:00:00.000Z'); // 08:00 EST
  assert.equal(iso(t.oneHour), '2026-11-06T21:00:00.000Z'); // 16:00 EST
});

test('booked after 8 AM the same day → no morning reminder, 1-hour one still sent', () => {
  const start = new Date('2026-11-06T11:30:00Z');
  const t = computeReminderTimes(start, TZ, new Date('2026-11-06T04:30:00Z')); // booked 10:00 IST
  assert.equal(t.morning, null);
  assert.equal(iso(t.oneHour), '2026-11-06T10:30:00.000Z');
});

test('booked less than 1 hour ahead → neither reminder (nothing stale is ever sent)', () => {
  const start = new Date('2026-11-06T11:30:00Z');
  const t = computeReminderTimes(start, TZ, new Date('2026-11-06T11:00:00Z')); // booked 16:30 IST
  assert.equal(t.morning, null);
  assert.equal(t.oneHour, null);
});

test('8:30 AM appointment → only the 1-hour reminder (8 AM would be 30 min before, redundant)', () => {
  const start = new Date('2026-11-06T03:00:00Z'); // 08:30 IST
  const t = computeReminderTimes(start, TZ, new Date('2026-11-01T00:00:00Z'));
  assert.equal(t.morning, null);
  assert.equal(iso(t.oneHour), '2026-11-06T02:00:00.000Z'); // 07:30 IST
});

test('unknown timezone falls back to Asia/Kolkata instead of throwing', () => {
  const start = new Date('2026-11-06T11:30:00Z');
  const t = computeReminderTimes(start, 'Not/AZone', new Date('2026-11-01T00:00:00Z'));
  assert.equal(iso(t.morning), '2026-11-06T02:30:00.000Z');
});

test('dueReminders: nothing before 8 AM, morning at 8 AM, 1-hour at 4 PM, nothing after the meeting starts', () => {
  const start = new Date('2026-11-06T11:30:00Z');
  const booked = new Date('2026-11-01T00:00:00Z');
  assert.deepEqual(dueReminders(start, TZ, booked, new Date('2026-11-06T02:29:00Z')), []);
  assert.deepEqual(dueReminders(start, TZ, booked, new Date('2026-11-06T02:31:00Z')), ['morning']);
  assert.deepEqual(dueReminders(start, TZ, booked, new Date('2026-11-06T07:00:00Z')), ['morning']);
  assert.deepEqual(dueReminders(start, TZ, booked, new Date('2026-11-06T10:31:00Z')), ['oneHour']); // morning window closed
  assert.deepEqual(dueReminders(start, TZ, booked, new Date('2026-11-06T11:29:00Z')), ['oneHour']);
  assert.deepEqual(dueReminders(start, TZ, booked, new Date('2026-11-06T11:31:00Z')), []);
});

test('catch-up after downtime: server back at 11 AM IST still sends the morning reminder; never after the 1-hour mark', () => {
  const start = new Date('2026-11-06T11:30:00Z');
  const booked = new Date('2026-11-01T00:00:00Z');
  assert.deepEqual(dueReminders(start, TZ, booked, new Date('2026-11-06T05:30:00Z')), ['morning']); // 11:00 IST
});

test('formatSlot renders the slot in the form timezone', () => {
  const { formatSlot } = require('../src/services/appointmentReminders');
  const f = formatSlot(new Date('2026-11-06T11:30:00Z'), new Date('2026-11-06T12:00:00Z'), 'Asia/Kolkata');
  assert.equal(f.date, 'Friday, 6 November 2026');
  assert.match(f.time, /5:00\s?pm\s–\s5:30\s?pm/i);
  assert.match(f.start, /5:00\s?pm/i);
  assert.equal(f.tz, 'Asia/Kolkata');
});
