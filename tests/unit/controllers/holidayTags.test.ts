/** Changing or deleting a holiday's tag moves the right leave. Services and models are mocked. */
jest.mock('../../../src/services/holidayService', () => ({
  holidayDateFromKey: (k: string) => new Date(k), isValidDateKey: () => true,
  reconcileLeaveForHoliday: jest.fn(), cancelFlexiLeave: jest.fn(),
}));
jest.mock('../../../src/models/Holiday', () => ({ __esModule: true, default: { findOne: jest.fn(), findOneAndUpdate: jest.fn() } }));

import Holiday from '../../../src/models/Holiday';
import { cancelFlexiLeave, reconcileLeaveForHoliday } from '../../../src/services/holidayService';
import { deleteHoliday, updateHoliday } from '../../../src/controllers/holidays';

const M = (x: any) => x as jest.Mock;
const ID = '0'.repeat(23) + '1';
const res = () => { const r: any = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const req = (body: any = {}) => ({ body, params: { id: ID }, userId: ID, workspaceId: ID, accountType: 'owner' }) as any;
const holiday = (type: string) => ({ _id: ID, date: new Date('2099-01-13'), dateKey: '2099-01-13', name: 'Lohri', type, description: '', save: jest.fn() });
const modes = () => M(reconcileLeaveForHoliday).mock.calls.map((c) => `${c[0].mode} ${c[0].dateKey}`);

beforeEach(() => {
  jest.clearAllMocks();
  M(reconcileLeaveForHoliday).mockResolvedValue({ adjusted: 0, cancelled: 0, refundedDays: 0 });
  M(cancelFlexiLeave).mockResolvedValue({ adjusted: 0, cancelled: 1, refundedDays: 1 });
});

async function update(from: string, body: any) {
  M(Holiday.findOne).mockResolvedValue(holiday(from));
  const r = res();
  await updateHoliday(req(body), r);
  return r;
}

describe('editing a holiday', () => {
  it('gazetted → flexi: the day is a working day again', async () => {
    await update('gazetted', { type: 'flexi' });
    expect(modes()).toEqual(['removed 2099-01-13']);
    expect(cancelFlexiLeave).not.toHaveBeenCalled();
  });
  it('flexi → gazetted: the day is given back to anyone who booked leave on it', async () => {
    await update('flexi', { type: 'gazetted' });
    expect(modes()).toEqual(['added 2099-01-13']);
  });
  it('moving a flexi day cancels the leave booked on the old date', async () => {
    await update('flexi', { date: '2099-01-20' });
    expect(M(cancelFlexiLeave).mock.calls[0][0].dateKey).toBe('2099-01-13');
    expect(reconcileLeaveForHoliday).not.toHaveBeenCalled();
  });
  it('a name change touches no leave', async () => {
    await update('flexi', { name: 'Lohri festival' });
    expect(reconcileLeaveForHoliday).not.toHaveBeenCalled();
    expect(cancelFlexiLeave).not.toHaveBeenCalled();
  });
  it('rejects an unknown tag', async () => {
    const r = await update('flexi', { type: 'optional' });
    expect(r.status).toHaveBeenCalledWith(400);
  });
});

describe('deleting a holiday', () => {
  it.each([['flexi', 1, 0], ['gazetted', 0, 1]])('a %s day', async (type, flexiCalls, reconcileCalls) => {
    M(Holiday.findOneAndUpdate).mockResolvedValue(holiday(type as string));
    await deleteHoliday(req(), res());
    expect(cancelFlexiLeave).toHaveBeenCalledTimes(flexiCalls as number);
    expect(reconcileLeaveForHoliday).toHaveBeenCalledTimes(reconcileCalls as number);
  });
});
