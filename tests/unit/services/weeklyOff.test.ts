/** services/weeklyOff.ts — each person's weekly-off days: their own shift's if they have one, else the workspace default. */
const DEFAULT_OFF = [0, 6];
jest.mock('../../../src/controllers/shift', () => ({ getWorkspaceWeeklyOffDays: jest.fn().mockResolvedValue([0, 6]) }));
jest.mock('../../../src/models/Shift', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/TeamMember', () => ({ __esModule: true, default: { find: jest.fn() } }));

import Shift from '../../../src/models/Shift';
import { getWorkspaceWeeklyOffDays } from '../../../src/controllers/shift';
import TeamMember from '../../../src/models/TeamMember';
import { getWeeklyOffDaysByMember, getWeeklyOffDaysForMemberIds, sameOffDays } from '../../../src/services/weeklyOff';

const find = Shift.find as jest.Mock;
const shifts = (rows: any[]) => find.mockReturnValue({ select: () => ({ lean: async () => rows }) });
const SIX_DAY = { _id: 's6', workDays: [1, 2, 3, 4, 5, 6] };      // works Saturday, off Sunday only
const SEVEN_DAY = { _id: 's7', workDays: [0, 1, 2, 3, 4, 5, 6] }; // never off
const WEEKEND_WORKER = { _id: 'sw', workDays: [0, 6, 1] };         // Sun, Mon, Sat

const memberFind = TeamMember.find as jest.Mock;
const members = (rows: any[]) => memberFind.mockReturnValue({ select: () => ({ lean: async () => rows }) });

beforeEach(() => { find.mockReset(); memberFind.mockReset(); (getWorkspaceWeeklyOffDays as jest.Mock).mockClear(); });

describe('services/weeklyOff — getWeeklyOffDaysByMember', () => {
  it('TC-WFH-WO-001 @smoke people with no shift of their own follow the workspace default — and no shift query is made', async () => {
    const { defaultOff, byMember } = await getWeeklyOffDaysByMember('w1', [{ _id: 'a' }, { _id: 'b', shiftId: null }]);
    expect(defaultOff).toEqual(DEFAULT_OFF);
    expect(byMember.get('a')).toEqual(DEFAULT_OFF);
    expect(byMember.get('b')).toEqual(DEFAULT_OFF);
    expect(find).not.toHaveBeenCalled();
    expect(getWorkspaceWeeklyOffDays).toHaveBeenCalledWith('w1');
  });

  it('TC-WFH-WO-002 @smoke a person on a 6-day shift is off only on Sunday', async () => {
    shifts([SIX_DAY]);
    const { byMember } = await getWeeklyOffDaysByMember('w1', [{ _id: 'a', shiftId: 's6' }]);
    expect(byMember.get('a')).toEqual([0]);
  });

  it('TC-WFH-WO-003 @smoke people on different shifts each get their own days off, in one query', async () => {
    shifts([SIX_DAY, SEVEN_DAY, WEEKEND_WORKER]);
    const { byMember } = await getWeeklyOffDaysByMember('w1', [
      { _id: 'a' }, { _id: 'b', shiftId: 's6' }, { _id: 'c', shiftId: 's7' }, { _id: 'd', shiftId: 'sw' },
    ]);
    expect(byMember.get('a')).toEqual(DEFAULT_OFF);
    expect(byMember.get('b')).toEqual([0]);
    expect(byMember.get('c')).toEqual([]);
    expect(byMember.get('d')).toEqual([2, 3, 4, 5]);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('TC-WFH-WO-004 @regression the same shift shared by many people is looked up once', async () => {
    shifts([SIX_DAY]);
    await getWeeklyOffDaysByMember('w1', [{ _id: 'a', shiftId: 's6' }, { _id: 'b', shiftId: 's6' }, { _id: 'c', shiftId: 's6' }]);
    expect(find.mock.calls[0][0]).toEqual({ _id: { $in: ['s6'] } });
  });

  it('TC-WFH-WO-005 @regression a shift that no longer exists falls back to the default (as resolveShift does)', async () => {
    shifts([]); // 'gone' not found
    const { byMember } = await getWeeklyOffDaysByMember('w1', [{ _id: 'a', shiftId: 'gone' }]);
    expect(byMember.get('a')).toEqual(DEFAULT_OFF);
  });

  it('TC-WFH-WO-006 @regression an old shift with no workDays recorded counts as Mon–Fri', async () => {
    shifts([{ _id: 'old' }]);
    const { byMember } = await getWeeklyOffDaysByMember('w1', [{ _id: 'a', shiftId: 'old' }]);
    expect(byMember.get('a')).toEqual([0, 6]);
  });

  it('TC-WFH-WO-007 @regression ids may be ObjectId-like objects, not just strings', async () => {
    shifts([SIX_DAY]);
    const oid = (v: string) => ({ toString: () => v });
    const { byMember } = await getWeeklyOffDaysByMember('w1', [{ _id: oid('a'), shiftId: oid('s6') }]);
    expect(byMember.get('a')).toEqual([0]);
  });

  it('TC-WFH-WO-008 @regression no members at all is fine', async () => {
    const { byMember, defaultOff } = await getWeeklyOffDaysByMember('w1', []);
    expect(byMember.size).toBe(0);
    expect(defaultOff).toEqual(DEFAULT_OFF);
  });

  it('TC-WFH-WO-009 @smoke the workspace default itself can be anything (a 6-day default shift)', async () => {
    (getWorkspaceWeeklyOffDays as jest.Mock).mockResolvedValueOnce([0]);
    const { byMember } = await getWeeklyOffDaysByMember('w1', [{ _id: 'a' }]);
    expect(byMember.get('a')).toEqual([0]);
  });
});

describe('services/weeklyOff — sameOffDays', () => {
  it('TC-WFH-WO-010 @smoke compares as a set of weekdays, whatever the order', () => {
    expect(sameOffDays([0, 6], [6, 0])).toBe(true);
    expect(sameOffDays([], [])).toBe(true);
    expect(sameOffDays([0, 6], [0])).toBe(false);
    expect(sameOffDays([0], [6])).toBe(false);
  });
});

describe('services/weeklyOff — getWeeklyOffDaysForMemberIds (people you only have ids for, e.g. a leave request\'s owner)', () => {
  it('TC-LV-SH-001 @smoke finds each person\'s shift from their id and counts days by it', async () => {
    members([{ _id: 'a', shiftId: 's6' }, { _id: 'b', shiftId: null }]);
    shifts([SIX_DAY]);
    const { defaultOff, byMember } = await getWeeklyOffDaysForMemberIds('w1', ['a', 'b']);
    expect(defaultOff).toEqual(DEFAULT_OFF);
    expect(byMember.get('a')).toEqual([0]);          // 6-day shift: only Sunday off
    expect(byMember.get('b')).toEqual(DEFAULT_OFF);  // no shift of their own → workspace default
  });

  it('TC-LV-SH-002 @smoke asks for the members ONCE however many ids, and each person only once', async () => {
    members([{ _id: 'a', shiftId: null }, { _id: 'b', shiftId: null }]);
    await getWeeklyOffDaysForMemberIds('w1', ['a', 'b', 'a', 'a', 'b']);
    expect(memberFind).toHaveBeenCalledTimes(1);
    expect(memberFind.mock.calls[0][0]._id.$in).toEqual(['a', 'b']);
  });

  it('TC-LV-SH-003 @smoke people who have left or been archived are still found — an old request keeps the shift its owner was on', async () => {
    members([{ _id: 'gone', shiftId: 's6' }]);
    shifts([SIX_DAY]);
    const { byMember } = await getWeeklyOffDaysForMemberIds('w1', ['gone']);
    expect(byMember.get('gone')).toEqual([0]);
    // the lookup is by id alone — no status / isDeleted filter that would drop them
    expect(Object.keys(memberFind.mock.calls[0][0])).toEqual(['_id']);
  });

  it('TC-LV-SH-004 @regression an id that matches no member simply gets the workspace default', async () => {
    members([]);
    const { byMember } = await getWeeklyOffDaysForMemberIds('w1', ['nobody']);
    expect(byMember.get('nobody')).toEqual(DEFAULT_OFF);
  });

  it('TC-LV-SH-005 @regression ObjectId-like ids and ids given as objects both work', async () => {
    members([{ _id: { toString: () => 'x1' }, shiftId: { toString: () => 's6' } }]);
    shifts([SIX_DAY]);
    const { byMember } = await getWeeklyOffDaysForMemberIds('w1', [{ toString: () => 'x1' }]);
    expect(byMember.get('x1')).toEqual([0]);
  });

  it('TC-LV-SH-006 @regression no ids (or only blanks) → no member query, nothing to look up', async () => {
    const { byMember } = await getWeeklyOffDaysForMemberIds('w1', [undefined, null, '']);
    expect(byMember.size).toBe(0);
    expect(memberFind).not.toHaveBeenCalled();
  });

  it('TC-LV-SH-007 @regression a 7-day shift is never off', async () => {
    members([{ _id: 'a', shiftId: 's7' }]);
    shifts([SEVEN_DAY]);
    expect((await getWeeklyOffDaysForMemberIds('w1', ['a'])).byMember.get('a')).toEqual([]);
  });
});

