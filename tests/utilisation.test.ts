import test from 'node:test';
import assert from 'node:assert/strict';
import TimeLog from '../src/models/TimeLog';
import TeamMember from '../src/models/TeamMember';
import User from '../src/models/User';
import Attendance from '../src/models/Attendance';
import { utilisationReport } from '../src/controllers/timeLogs';

const WS = '66f1aaaaaaaaaaaaaaaaaa01';          // the workspace owner is a User with this id
const MEMBER = '66f1aaaaaaaaaaaaaaaaaa02';

const chain = (v: any): any => { const c: any = { select: () => c, lean: () => Promise.resolve(v), then: (r: any, j: any) => Promise.resolve(v).then(r, j) }; return c; };
const mockRes = (): any => ({ statusCode: 200, body: null, status(n: number) { this.statusCode = n; return this; }, json(b: any) { this.body = b; return this; } });
const req = (): any => ({ workspaceId: WS, query: { from: '2026-10-12', to: '2026-10-18' } });

test('utilisation: time logged by the workspace owner shows their name, not "Unknown"', async (t) => {
  t.mock.method(TimeLog, 'aggregate', () => Promise.resolve([{ _id: WS, minutes: 120, billable: 60 }]));
  t.mock.method(TeamMember, 'find', () => chain([]));
  t.mock.method(User, 'find', () => chain([{ _id: WS, name: 'Tushar' }]));
  t.mock.method(Attendance, 'aggregate', () => Promise.resolve([]));
  const res = mockRes();
  await utilisationReport(req(), res);
  assert.equal(res.body.rows[0].name, 'Tushar');
  assert.equal(res.body.rows[0].loggedHours, 2);
  assert.equal(res.body.rows[0].utilisationPct, null, 'the owner has no Attendance, so no percentage is guessed');
});

test('utilisation: a team member with attendance gets logged / attended', async (t) => {
  t.mock.method(TimeLog, 'aggregate', () => Promise.resolve([{ _id: MEMBER, minutes: 360, billable: 180 }]));
  t.mock.method(TeamMember, 'find', () => chain([{ _id: MEMBER, name: 'Ravi' }]));
  t.mock.method(User, 'find', () => chain([]));
  t.mock.method(Attendance, 'aggregate', () => Promise.resolve([{ _id: null, hours: 8 }]));
  const res = mockRes();
  await utilisationReport(req(), res);
  const row = res.body.rows[0];
  assert.equal(row.name, 'Ravi');
  assert.equal(row.loggedHours, 6);
  assert.equal(row.attendedHours, 8);
  assert.equal(row.utilisationPct, 75);
  assert.equal(row.billablePct, 50);
});

test('utilisation: time a reviewer sent back (rejected) is not counted', async (t) => {
  const agg = t.mock.method(TimeLog, 'aggregate', () => Promise.resolve([]));
  t.mock.method(TeamMember, 'find', () => chain([]));
  t.mock.method(User, 'find', () => chain([]));
  const res = mockRes();
  await utilisationReport(req(), res);
  const match = (agg.mock.calls[0].arguments[0] as any[])[0].$match;
  assert.deepEqual(match.status, { $ne: 'rejected' });
});
