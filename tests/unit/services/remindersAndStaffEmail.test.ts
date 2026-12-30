/**
 * Appointment reminder timing rules and the admin-staff access email.
 */
import { morningOfDay, computeReminderTimes, dueReminders, formatSlot, ONE_HOUR_MS } from '../../../src/services/appointmentReminders';

jest.mock('../../../src/services/emailProvider', () => {
  const send = jest.fn();
  return { getEmailProvider: () => ({ send }), __send: send };
});
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __send: send } = require('../../../src/services/emailProvider');
import { safeLoginUrl, buildStaffAccessEmail, sendStaffAccessEmail } from '../../../src/services/adminStaffEmail';

const IST = 'Asia/Kolkata';
const at = (s: string) => new Date(s);

describe('services/appointmentReminders', () => {
  it('TC-UNIT-APPTREM-001 morning reminder is 08:00 local on the appointment day; bad zones fall back to IST', () => {
    expect(morningOfDay(at('2026-11-06T11:30:00Z'), IST).toISOString()).toBe('2026-11-06T02:30:00.000Z');
    expect(morningOfDay(at('2026-11-06T11:30:00Z'), 'Not/AZone').toISOString()).toBe('2026-11-06T02:30:00.000Z');
    expect(morningOfDay(at('2026-11-06T20:00:00Z'), 'America/New_York').toISOString()).toBe('2026-11-06T13:00:00.000Z');
  });

  it('TC-UNIT-APPTREM-002 reminders already in the past at booking time, or too close to the slot, are dropped', () => {
    const slot = at('2026-11-06T11:30:00Z'); // 17:00 IST
    expect(computeReminderTimes(slot, IST, at('2026-11-01T00:00:00Z'))).toEqual({ morning: at('2026-11-06T02:30:00Z'), oneHour: new Date(slot.getTime() - ONE_HOUR_MS) });
    expect(computeReminderTimes(slot, IST, at('2026-11-06T04:30:00Z')).morning).toBeNull(); // booked 10:00 IST
    expect(computeReminderTimes(slot, IST, at('2026-11-06T11:00:00Z'))).toEqual({ morning: null, oneHour: null }); // booked 16:30 IST
    expect(computeReminderTimes(at('2026-11-06T03:00:00Z'), IST, at('2026-11-01T00:00:00Z')).morning).toBeNull(); // 8:30 IST slot
  });

  it('TC-UNIT-APPTREM-003 dueReminders catches up until each reminder stops being useful', () => {
    const slot = at('2026-11-06T11:30:00Z'), booked = at('2026-11-01T00:00:00Z');
    expect(dueReminders(slot, IST, booked, at('2026-11-06T02:00:00Z'))).toEqual([]);
    expect(dueReminders(slot, IST, booked, at('2026-11-06T03:00:00Z'))).toEqual(['morning']);
    expect(dueReminders(slot, IST, booked, at('2026-11-06T10:45:00Z'))).toEqual(['oneHour']);
    expect(dueReminders(slot, IST, booked, at('2026-11-06T12:00:00Z'))).toEqual([]);
  });

  it('TC-UNIT-APPTREM-004 formatSlot renders the date and time range in the form timezone', () => {
    const s = formatSlot(at('2026-11-06T11:30:00Z'), at('2026-11-06T12:00:00Z'), undefined);
    expect(s.tz).toBe(IST);
    expect(s.date).toMatch(/Friday.*6.*November.*2026/);
    expect(s.time).toMatch(/5:00.*pm.*5:30.*pm/i);
    expect(s.start).toMatch(/5:00/);
  });
});

describe('services/adminStaffEmail', () => {
  afterEach(() => { delete process.env.ADMIN_PANEL_URL; send.mockReset(); });

  it('TC-UNIT-STAFFMAIL-001 safeLoginUrl only allows http(s) and always points at /login', () => {
    expect(safeLoginUrl('https://admin.test/dashboard?x=1#y')).toBe('https://admin.test/login');
    expect(safeLoginUrl('javascript:alert(1)')).toBeNull();
    expect(safeLoginUrl('not a url')).toBeNull();
    expect(safeLoginUrl(42)).toBeNull();
    process.env.ADMIN_PANEL_URL = 'https://admin.keywordsfly.com/app';
    expect(safeLoginUrl('https://evil.test')).toBe('https://admin.keywordsfly.com/login');
  });

  it('TC-UNIT-STAFFMAIL-002 the email escapes names and differs for invites vs resets', () => {
    const base = { to: 'sam@x.test', name: '<Sam>', loginUrl: 'https://admin.test/login', password: 'P@ss"1', reset: false, invitedBy: 'Olivia & Co' };
    const invite = buildStaffAccessEmail(base);
    expect(invite.subject).toBe('Your admin panel login details');
    expect(invite.html).toContain('&lt;Sam&gt;');
    expect(invite.html).toContain('Olivia &amp; Co has');
    expect(invite.html).toContain('P@ss&quot;1');
    expect(buildStaffAccessEmail({ ...base, invitedBy: undefined }).html).toContain('You have been');
    expect(buildStaffAccessEmail({ ...base, reset: true }).subject).toMatch(/reset/);
  });

  it('TC-UNIT-STAFFMAIL-003 sending never throws', async () => {
    const p = { to: 'sam@x.test', name: 'Sam', loginUrl: 'https://admin.test/login', password: 'x', reset: true };
    send.mockResolvedValueOnce(undefined);
    expect(await sendStaffAccessEmail(p)).toEqual({ sent: true });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error('SMTP down'));
    expect(await sendStaffAccessEmail(p)).toEqual({ sent: false, error: 'SMTP down' });
  });
});
