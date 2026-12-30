/** Owner/Admin WFH locations and self-approval, several offices, and office assignment by the reporting manager. */
import TeamMember from '../../src/models/TeamMember';
import { as } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { freezeTime, unfreezeTime, ist } from '../helpers/clock';

afterEach(() => unfreezeTime());

const home = (label: string, latitude = 28.5) => ({ label, address: `${label} street`, latitude, longitude: 77.1 });
const mine = async (token: string) => (await as(token).get('/api/attendance/wfh/places').expect(200)).body.places;
const fix = (latitude: number, longitude = 77.2) => {
  const at = new Date().toISOString();
  return { latitude, longitude, accuracy: 8, capturedAt: at, sentAt: at };
};
/** The two-step check-in the app does. */
async function checkIn(token: string, location: object) {
  const first = await as(token).patch('/api/attendance/checkin').send({});
  return as(token).patch('/api/attendance/checkin').send({ challenge: first.body.challenge, location });
}
async function office(token: string, name: string, latitude: number) {
  const entry = (await as(token).post('/api/employees/locations').send({ name }).expect(201)).body.entry;
  await as(token).put(`/api/attendance/geofence/locations/${entry._id}`).send({ latitude, longitude: 77.2, address: name }).expect(200);
  return String(entry._id);
}

it('the owner and each Admin keep their own locations, approved at once; others wait', async () => {
  const owner = await createOwner();
  const a1 = await createMember(owner, { accessLevel: 'Admin' });
  const a2 = await createMember(owner, { accessLevel: 'Admin' });
  const staff = await createMember(owner);
  for (const [who, label] of [[owner, 'Owner home'], [a1, 'A1 home'], [a2, 'A2 home']] as const) {
    const res = await as(who.token).post('/api/attendance/wfh/places').send(home(label)).expect(201);
    expect(res.body.place.status).toBe('approved');
  }
  expect((await mine(owner.token)).map((p: any) => p.label)).toEqual(['Owner home']);
  expect((await mine(a2.token)).map((p: any) => p.label)).toEqual(['A2 home']);

  const id = (await mine(a1.token))[0]._id;
  const edited = await as(a1.token).put(`/api/attendance/wfh/places/${id}`).send(home('A1 new flat', 28.9)).expect(200);
  expect(edited.body.place).toMatchObject({ label: 'A1 new flat', status: 'approved' });
  expect((await mine(a2.token))[0].label).toBe('A2 home');
  await as(a2.token).put(`/api/attendance/wfh/places/${id}`).send(home('Hijack')).expect(404);

  const waiting = await as(staff.token).post('/api/attendance/wfh/places').send(home('Staff home')).expect(201);
  expect(waiting.body.place.status).toBe('pending');

  // An Admin cannot withdraw the owner's location.
  const ownerPlace = (await mine(owner.token))[0]._id;
  await as(a1.token).patch(`/api/attendance/wfh/places/${ownerPlace}/review`).send({ approve: false, note: 'no' }).expect(403);
  const review = (await as(owner.token).get('/api/attendance/wfh/places/review')).body.places;
  expect(review.find((p: any) => p._id === ownerPlace).memberName).not.toBe('Former member');
});

it('owner and Admin approve their own WFH and must check in from the saved location', async () => {
  freezeTime(ist('2026-06-10', '09:00'));
  const owner = await createOwner();
  const admin = await createMember(owner, { accessLevel: 'Admin' });
  await as(owner.token).put('/api/attendance/wfh/settings').send({ enabled: true }).expect(200);
  await as(owner.token).put('/api/attendance/geofence/settings').send({ wfhEnabled: true }).expect(200);

  for (const who of [owner, admin]) {
    await as(who.token).post('/api/attendance/wfh/places').send(home('Home')).expect(201);
    const res = await as(who.token).post('/api/attendance/wfh/request')
      .send({ startDate: '2026-06-10', endDate: '2026-06-10', reason: 'Focus day' }).expect(201);
    expect(res.body.wfhRequest.status).toBe('approved');
    expect((await checkIn(who.token, fix(10))).status).toBe(403); // far from home
    const ok = await checkIn(who.token, fix(28.5, 77.1));
    expect(ok.status).toBe(201);
    expect(ok.body.attendance.status).toBe('wfh');
  }
});

it('the reporting manager assigns an office and check-in is then limited to it', async () => {
  freezeTime(ist('2026-06-10', '09:00'));
  const owner = await createOwner();
  const manager = await createMember(owner);
  const stranger = await createMember(owner);
  const newJoiner = await createMember(owner);
  await TeamMember.updateOne({ _id: newJoiner.id }, { reportingManager: manager.id, reportingManagerModel: 'TeamMember' });
  const delhi = await office(owner.token, 'Delhi', 28.6);
  const pune = await office(owner.token, 'Pune', 18.5);
  await as(owner.token).put('/api/attendance/geofence/settings').send({ officeEnabled: true }).expect(200);

  const list = (await as(manager.token).get('/api/attendance/geofence/assignments').expect(200)).body;
  expect(list.people.map((p: any) => String(p._id))).toEqual([String(newJoiner.id)]);
  expect(list.offices.map((o: any) => o.name)).toEqual(['Delhi', 'Pune']);
  await as(stranger.token).put(`/api/attendance/geofence/assignments/${newJoiner.id}`).send({ locationId: delhi }).expect(403);
  await as(manager.token).put(`/api/attendance/geofence/assignments/${newJoiner.id}`).send({ locationId: pune }).expect(200);

  expect((await checkIn(newJoiner.token, fix(28.6))).status).toBe(403); // Delhi is not their office
  expect((await checkIn(newJoiner.token, fix(18.5))).status).toBe(201);
  expect((await checkIn(stranger.token, fix(28.6))).status).toBe(201); // not assigned yet: any office
});
