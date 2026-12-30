import { submitCorrection, approveCorrection } from '../../src/controllers/attendanceCorrection';
import Attendance from '../../src/models/Attendance';
import AttendanceCorrectionRequest from '../../src/models/AttendanceCorrectionRequest';

jest.mock('../../src/models/Attendance');
jest.mock('../../src/models/AttendanceCorrectionRequest');

const autoClosed = () => ({
  isAutoCheckout: true, requiresReview: true, correctionStatus: 'pending',
  checkIn: new Date('2026-12-21T04:30:00Z'), checkOut: new Date('2026-12-21T18:29:59Z'), save: jest.fn(),
});
const response = () => { const res: any = {}; res.status = jest.fn(() => res); res.json = jest.fn(() => res); return res; };

describe('correction of a day that was checked out automatically', () => {
  it('cannot be requested with only a check-in time', async () => {
    const record = { ...autoClosed(), correctionStatus: 'none' };
    (Attendance.findOne as jest.Mock).mockResolvedValue(record);
    const res = response();
    await submitCorrection({ userId: 'm1', workspaceId: 'w1', params: { attendanceId: 'a1' }, body: { proposedCheckIn: '2026-12-21T04:00:00Z', reason: 'x' } } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(record.save).not.toHaveBeenCalled();
  });

  it('cannot be approved without a check-out time', async () => {
    const record = autoClosed();
    (AttendanceCorrectionRequest.findById as jest.Mock).mockResolvedValue({ workspaceId: 'w1', reviewerId: 'w1', reviewerModel: 'User', status: 'pending', attendanceId: 'a1' });
    (Attendance.findById as jest.Mock).mockResolvedValue(record);
    const res = response();
    await approveCorrection({ userId: 'w1', accountType: 'owner', params: { correctionId: 'c1' }, body: {} } as any, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(record.save).not.toHaveBeenCalled();
  });
});
