import TeamMember from '../../src/models/TeamMember';
import Attendance from '../../src/models/Attendance';
import AttendanceAttempt from '../../src/models/AttendanceAttempt';
import WFHRequest from '../../src/models/WFHRequest';
import User from '../../src/models/User';
import { getLocationReport } from '../../src/controllers/geofence';

jest.mock('../../src/models/TeamMember', () => ({ __esModule: true, default: { find: jest.fn(), findById: jest.fn() } }));
jest.mock('../../src/models/Attendance', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/models/AttendanceAttempt', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/models/WFHRequest', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/models/User', () => ({ __esModule: true, default: { findById: jest.fn() } }));
jest.mock('../../src/controllers/shift', () => ({ __esModule: true, resolveShift: jest.fn() }));

const [boss, a, b] = ['64b000000000000000000001', '64b000000000000000000002', '64b000000000000000000003'];
const members = [
  { _id: a, name: 'Asha', department: { _id: 'd1', name: 'Sales' }, reportingManager: { _id: boss, name: 'Boss' } },
  { _id: b, name: 'Ben', department: { _id: 'd2', name: 'Ops' } },
];
const thenable = (value: unknown) => {
  const q: any = { select: () => q, populate: () => q, sort: () => q, limit: () => q, then: (ok: any, no: any) => Promise.resolve(value).then(ok, no) };
  return q;
};
const record = (memberId: string) => ({
  _id: `r-${memberId}`, teamMemberId: memberId, date: new Date('2026-12-23T00:00:00+05:30'), status: 'wfh',
  checkIn: new Date(), checkInLocation: { latitude: 28.6, longitude: 77.2, distanceMeters: 4 },
});

async function run(accountType: string, userId: string, query: Record<string, string> = {}) {
  const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json(body: any) { this.body = body; return this; } };
  await getLocationReport({ accountType, userId, workspaceId: 'w1', user: { id: userId, workspaceId: 'w1', accountType }, query } as any, res);
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  (User.findById as jest.Mock).mockReturnValue(thenable({ name: 'Owner' }));
  (TeamMember.find as jest.Mock).mockReturnValue(thenable(members));
  (TeamMember.findById as jest.Mock).mockReturnValue(thenable({ role: { accessLevel: 'Member' } }));
  (Attendance.find as jest.Mock).mockImplementation((f: any) => thenable(f.teamMemberId.$in.map(record)));
  (AttendanceAttempt.find as jest.Mock).mockReturnValue(thenable([]));
  (WFHRequest.find as jest.Mock).mockReturnValue(thenable([{ requestedBy: a, status: 'approved' }]));
});

test('exact positions are shown to a manager only for their own reports', async () => {
  const res = await run('member', boss);
  const [asha, ben] = res.body.records;
  expect(asha.checkInLocation.latitude).toBe(28.6);
  expect(ben.checkInLocation.latitude).toBeUndefined();
  expect(ben.checkInLocation.distanceMeters).toBe(4);
});

test('filters by department and WFH status, keeping every filter choice', async () => {
  const res = await run('owner', 'o1', { departmentId: '64b000000000000000000009' });
  expect(res.body.records).toHaveLength(0);
  expect(res.body.options.departments).toHaveLength(2);
  const byStatus = await run('owner', 'o1', { wfhStatus: 'approved' });
  expect(byStatus.body.records.map((r: any) => r.name)).toEqual(['Asha']);
});

test('rejects an unknown WFH status and an oversized range', async () => {
  expect((await run('owner', 'o1', { wfhStatus: 'x' })).statusCode).toBe(400);
  expect((await run('owner', 'o1', { from: '2026-01-01', to: '2026-12-01' })).statusCode).toBe(400);
});
