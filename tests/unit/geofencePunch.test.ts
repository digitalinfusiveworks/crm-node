/** Check-in and check-out through the real controller, with the database replaced. */
import { checkIn, checkOut } from '../../src/controllers/attendance';
import Attendance from '../../src/models/Attendance';
import AttendanceAttempt from '../../src/models/AttendanceAttempt';
import User from '../../src/models/User';
import WFHRequest from '../../src/models/WFHRequest';
import TeamMember from '../../src/models/TeamMember';
import Location from '../../src/models/Location';

jest.mock('../../src/controllers/shift', () => ({
  ...jest.requireActual('../../src/controllers/shift'),
  resolveShift: jest.fn().mockResolvedValue({ name: 'Day', startTime: '09:00', endTime: '18:00', gracePeriodMinutes: 0 }),
}));

const geofencing = { officeEnabled: true, wfhEnabled: false, office: { latitude: 28.6, longitude: 77.2 }, version: 3 };
const q = (value: any) => ({ select: () => Promise.resolve(value), then: (ok: any) => Promise.resolve(value).then(ok) }) as any;
const respond = () => { const res: any = {}; res.status = jest.fn(() => res); res.json = jest.fn(() => res); return res; };
const req = (body: any = {}) => ({ body, userId: 'm1', workspaceId: 'w1', accountType: 'member' }) as any;
const here = (latitude: number) => { const at = new Date().toISOString(); return { latitude, longitude: 77.2, accuracy: 8, capturedAt: at, sentAt: at }; };

let created: any;
let attempts: any[];
beforeEach(() => {
  process.env.JWT_SECRET = 'test';
  created = undefined; attempts = [];
  jest.spyOn(User, 'findById').mockReturnValue(q({ geofencing }));
  jest.spyOn(TeamMember, 'findById').mockReturnValue(q({ location: null }));
  jest.spyOn(WFHRequest, 'find').mockReturnValue(q([]));
  jest.spyOn(Location, 'find').mockResolvedValue([] as any);
  jest.spyOn(WFHRequest, 'findOne').mockResolvedValue(null as any);
  jest.spyOn(Attendance, 'findOne').mockResolvedValue(null as any);
  jest.spyOn(Attendance, 'create').mockImplementation((async (d: any) => (created = d)) as any);
  jest.spyOn(AttendanceAttempt, 'create').mockImplementation((async (d: any) => attempts.push(d)) as any);
});
afterEach(() => jest.restoreAllMocks());

/** Do the two-step exchange the app does: first request gets a challenge, the second carries the position. */
async function punch(handler: typeof checkIn, extra: object) {
  const first = respond();
  await handler(req(), first);
  expect(first.status).toHaveBeenCalledWith(400);
  const { challenge } = first.json.mock.calls[0][0];
  const res = respond();
  await handler(req({ challenge, ...extra }), res);
  return res;
}

it('checks in from inside the office and stores what was verified', async () => {
  const res = await punch(checkIn, { location: here(28.6001) });
  expect(res.status).toHaveBeenCalledWith(201);
  expect(created).toMatchObject({ status: 'present', verificationStatus: 'verified', policyVersion: 3 });
  expect(created.checkInLocation.distanceMeters).toBeLessThan(100);
});

it('refuses from outside and logs the attempt without creating attendance', async () => {
  const res = await punch(checkIn, { location: here(28.61) });
  expect(res.status).toHaveBeenCalledWith(403);
  expect(res.json.mock.calls[0][0].code).toBe('OUTSIDE_OFFICE_GEOFENCE');
  expect(created).toBeUndefined();
  expect(attempts[0]).toMatchObject({ outcome: 'rejected', action: 'checkin' });
});

it('refuses when permission was denied', async () => {
  const res = await punch(checkIn, { locationError: 'denied' });
  expect(res.json.mock.calls[0][0].code).toBe('LOCATION_PERMISSION_REQUIRED');
  expect(created).toBeUndefined();
});

it('does not accept a location sent without a valid challenge', async () => {
  const res = respond();
  await checkIn(req({ location: here(28.6), challenge: '1.forged' }), res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(created).toBeUndefined();
});

it('validates check-out separately from check-in', async () => {
  const record = { _id: 'a1', policyVersion: 3, checkIn: new Date(), save: jest.fn() };
  jest.spyOn(Attendance, 'findOne').mockResolvedValue(record as any);
  const res = await punch(checkOut, { location: here(28.61) });
  expect(res.status).toHaveBeenCalledWith(403);
  expect(record.save).not.toHaveBeenCalled();
});

it('lets an open session finish, flagged, when the rules changed after check-in', async () => {
  const record: any = { _id: 'a1', policyVersion: 2, checkIn: new Date(Date.now() - 3600000), workspaceId: 'w1', teamMemberId: 'm1', save: jest.fn(), toObject: () => ({}) };
  jest.spyOn(Attendance, 'findOne').mockResolvedValue(record);
  jest.spyOn(Attendance, 'findById').mockReturnValue(q(null));
  jest.spyOn(User, 'findById').mockReturnValue(q({ geofencing, attendanceSettings: { minimumPresentHours: 8, minimumHalfDayHours: 4 } }));
  jest.spyOn(WFHRequest, 'find').mockReturnValue({ select: () => Object.assign(Promise.resolve([]), { lean: async () => [] }) } as any);
  const res = await punch(checkOut, { location: here(28.61) });
  expect(res.status).not.toHaveBeenCalled();
  expect(record.verificationStatus).toBe('exception');
  expect(record.save).toHaveBeenCalled();
});
