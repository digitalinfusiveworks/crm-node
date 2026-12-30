import { test, expect } from '../support/fixtures';

/** Next weekday at least `minDays` ahead, as YYYY-MM-DD (IST-agnostic enough for date-only APIs). */
function nextWeekday(minDays: number): string {
  const d = new Date(Date.now() + minDays * 86_400_000);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

test.describe('HR: leave, WFH, policies', () => {
  test('TC-HR-E2E-001 @smoke leave: owner creates a type → member applies → owner approves → balance drops', async ({ owner, member }) => {
    const type = (await (await owner.api.post('/api/leaves/types', { name: 'Casual', daysPerYear: 6, creditMode: 'yearly' })).json()).leaveType;
    // Stay close to today: there is no balance yet for next year's dates.
    const day = nextWeekday(1);
    const apply = await member.api.post('/api/leaves/request', { leaveTypeId: type._id, startDate: day, endDate: day, reason: 'Personal' });
    expect(apply.status(), await apply.text()).toBe(201);
    const req = (await apply.json()).leaveRequest;
    expect((await owner.api.patch(`/api/leaves/${req._id}/approve`, { reviewNote: 'OK' })).status()).toBe(200);
    const bal = await (await member.api.get('/api/leaves/balance')).json();
    const casual = bal.balances.find((b: any) => (b.leaveType?._id ?? b.leaveType) === type._id);
    expect(casual).toMatchObject({ used: 1, remaining: 5 });
  });

  test('TC-HR-E2E-002 @smoke WFH request is approved by the owner', async ({ owner, member }) => {
    const day = nextWeekday(3);
    const sub = await member.api.post('/api/attendance/wfh/request', { startDate: day, endDate: day, reason: 'Internet install' });
    expect(sub.status(), await sub.text()).toBe(201);
    const id = (await sub.json()).wfhRequest._id;
    expect((await owner.api.patch(`/api/attendance/wfh/${id}/approve`, {})).status()).toBe(200);
    expect((await (await member.api.get('/api/attendance/wfh/my', { status: 'approved' })).json()).total).toBe(1);
  });

  test('TC-HR-E2E-003 @regression policy publish → acknowledge → re-acknowledge after update', async ({ owner, member }) => {
    const p = (await (await owner.api.post('/api/policies', { title: 'Code of Conduct', category: 'HR', content: 'Be kind.' })).json()).policy;
    expect((await member.api.post(`/api/policies/${p._id}/acknowledge`)).status()).toBe(201);
    await owner.api.put(`/api/policies/${p._id}`, { content: 'Be kind. Be on time.' });
    const view = await (await member.api.get('/api/policies')).json();
    expect(view.categories[0].policies[0]).toMatchObject({ acknowledged: false, needsReacknowledgment: true });
  });

  test('TC-HR-E2E-004 @regression member check-in creates today\'s attendance once', async ({ member }) => {
    const first = await member.api.patch('/api/attendance/checkin');
    expect(first.status()).toBe(201);
    expect((await member.api.patch('/api/attendance/checkin')).status()).toBe(409);
    expect((await (await member.api.get('/api/attendance/today')).json()).attendance).not.toBeNull();
  });
});
