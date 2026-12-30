/** Flexi holidays: hidden from "office closed" lookups, and booked leave is cancelled when the day is withdrawn. Models are mocked. */
jest.mock('../../../src/services/weeklyOff', () => ({ getWeeklyOffDaysForMemberIds: jest.fn() }));
jest.mock('../../../src/services/notificationService', () => ({ createActivityNotification: jest.fn() }));
jest.mock('../../../src/services/autoDeductions', () => ({ reverseDeductions: jest.fn() }));
jest.mock('../../../src/models/Holiday', () => ({ __esModule: true, default: { find: jest.fn(), findOne: jest.fn() } }));
jest.mock('../../../src/models/LeaveType', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/LeaveRequest', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../../src/models/LeaveBalance', () => ({ __esModule: true, default: { findOne: jest.fn() } }));

import Holiday from '../../../src/models/Holiday';
import LeaveType from '../../../src/models/LeaveType';
import LeaveRequest from '../../../src/models/LeaveRequest';
import LeaveBalance from '../../../src/models/LeaveBalance';
import { createActivityNotification } from '../../../src/services/notificationService';
import { cancelFlexiLeave, getFlexiHoliday, getHolidayMap } from '../../../src/services/holidayService';

const M = (x: any) => x as jest.Mock;
const selecting = (v: any) => ({ select: jest.fn().mockResolvedValue(v) });
const request = (over: any = {}) => ({
  _id: 'r1', requestedBy: 'm1', leaveTypeId: 'flexi', status: 'approved', totalDays: 1, workedDays: [],
  startDate: new Date('2099-01-13'), reviewNote: '', save: jest.fn(), ...over,
});
const run = (dateKey = '2099-01-13') => cancelFlexiLeave({ workspaceId: 'w', dateKey, holidayName: 'Lohri' });

describe('flexi holidays are working days', () => {
  it('the holiday calendar used by attendance, payroll and leave leaves flexi days out', async () => {
    M(Holiday.find).mockReturnValue({ select: () => ({ lean: async () => [] }) });
    await getHolidayMap('w', new Date('2099-01-01'), new Date('2099-01-31'));
    expect(M(Holiday.find).mock.calls[0][0].type).toEqual({ $ne: 'flexi' });
  });
  it('the flexi lookup only matches flexi days', async () => {
    M(Holiday.findOne).mockReturnValueOnce(selecting(null)).mockReturnValueOnce(selecting({ name: 'Lohri' }));
    expect(await getFlexiHoliday('w', new Date('2099-01-13'))).toBeNull();
    expect(await getFlexiHoliday('w', new Date('2099-01-13'))).toEqual({ name: 'Lohri' });
    expect(M(Holiday.findOne).mock.calls[0][0]).toMatchObject({ type: 'flexi', dateKey: '2099-01-13' });
  });
});

describe('cancelFlexiLeave', () => {
  let balance: any;
  beforeEach(() => {
    jest.clearAllMocks();
    balance = { used: 2, save: jest.fn() };
    M(LeaveType.find).mockReturnValue(selecting([{ _id: 'flexi', name: 'Flexi', creditMode: 'flexi' }, { _id: 'cl', name: 'Casual Leave' }]));
    M(LeaveBalance.findOne).mockResolvedValue(balance);
  });

  it('cancels approved leave, returns the day and tells the person', async () => {
    const r = request();
    M(LeaveRequest.find).mockResolvedValue([r]);
    expect(await run()).toEqual({ adjusted: 0, cancelled: 1, refundedDays: 1 });
    expect(r.status).toBe('cancelled');
    expect(balance.used).toBe(1);
    expect(createActivityNotification).toHaveBeenCalledTimes(1);
    expect(M(LeaveRequest.find).mock.calls[0][0].leaveTypeId).toEqual({ $in: ['flexi'] });
  });
  it('a pending request is cancelled with nothing to refund', async () => {
    M(LeaveRequest.find).mockResolvedValue([request({ status: 'pending' })]);
    expect(await run()).toEqual({ adjusted: 0, cancelled: 1, refundedDays: 0 });
    expect(balance.used).toBe(2);
  });
  it('a day already returned because they worked is not refunded twice', async () => {
    M(LeaveRequest.find).mockResolvedValue([request({ workedDays: [{ days: 1 }] })]);
    expect((await run()).refundedDays).toBe(0);
    expect(balance.used).toBe(2);
  });
  it('past dates are history and stay untouched', async () => {
    expect(await run('2020-01-13')).toEqual({ adjusted: 0, cancelled: 0, refundedDays: 0 });
    expect(LeaveRequest.find).not.toHaveBeenCalled();
  });
  it('no flexi leave type means nothing to do', async () => {
    M(LeaveType.find).mockReturnValue(selecting([{ _id: 'cl', name: 'Casual Leave' }]));
    expect((await run()).cancelled).toBe(0);
    expect(LeaveRequest.find).not.toHaveBeenCalled();
  });
  it('a failed notification does not undo the cancellation', async () => {
    M(LeaveRequest.find).mockResolvedValue([request()]);
    M(createActivityNotification).mockRejectedValueOnce(new Error('down'));
    jest.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    expect((await run()).cancelled).toBe(1);
  });
});
