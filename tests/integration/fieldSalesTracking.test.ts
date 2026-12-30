/**
 * Field sales: Google Maps live tracking (GPS pings), customer coordinates and the check-in geofence.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember, FULL } from '../helpers/factories';
import { distanceMeters, geofenceCheck, addressGeo, pingPoint } from '../../src/utils/fieldSalesRules';

const MIN = 60000;
const at = (m: number) => new Date(Math.ceil(Date.now() / MIN) * MIN + m * MIN).toISOString();
const CUSTOMER = { latitude: 28.6315, longitude: 77.2167, placeId: 'ChIJtest' }; // Connaught Place
const NEAR = { state: 'captured', latitude: 28.6316, longitude: 77.2168, accuracy: 20 };
const FAR = { state: 'captured', latitude: 28.7041, longitude: 77.1025, accuracy: 20 }; // ~15 km away
const ping = (lat: number, lng: number, secondsAgo = 0) => ({ latitude: lat, longitude: lng, accuracy: 15, at: new Date(Date.now() - secondsAgo * 1000).toISOString() });

async function setup(settings: Record<string, unknown> = {}) {
  const owner = await createOwner();
  const t = as(owner.token);
  const current = await t.get('/api/field-sales/settings');
  expectStatus(await t.put('/api/field-sales/settings').send({
    locationMode: 'optional', timezone: 'Asia/Kolkata', travelBufferMinutes: 0, liveTracking: true, trackingIntervalSeconds: 10,
    geofenceMode: 'off', geofenceRadiusMeters: 200, version: current.body.version, ...settings,
  }), 200);
  const lead = await t.post('/api/leads').send({ name: 'Rohit Retail', phone: '9876543210', countryIso: 'IN' });
  const created = await t.post('/api/field-sales/visits').send({
    recordModel: 'Lead', recordId: lead.body.lead?._id ?? lead.body._id, ownerId: owner.id, ownerModel: 'User',
    scheduledStart: at(5), scheduledEnd: at(65), purpose: 'Demo', address: 'Connaught Place, New Delhi', addressGeo: CUSTOMER,
  });
  expectStatus(created, 201);
  return { t, id: created.body._id as string, owner };
}
const act = async (t: any, id: string, action: string, body: any = {}) => {
  const v = (await t.get(`/api/field-sales/visits/${id}`)).body;
  return t.post(`/api/field-sales/visits/${id}/${action}`).send({ ...body, version: v.version });
};

describe('Field sales geo helpers', () => {
  it('TC-FSGEO-001 @smoke haversine distance is close to the real-world value', () => {
    const d = distanceMeters({ latitude: 28.6139, longitude: 77.209 }, { latitude: 19.076, longitude: 72.8777 });
    expect(d).toBeGreaterThan(1_130_000);
    expect(d).toBeLessThan(1_160_000);
    expect(distanceMeters(CUSTOMER, CUSTOMER)).toBe(0);
  });
  it('TC-FSGEO-002 geofence gives GPS accuracy the benefit of the doubt', () => {
    const loc = { state: 'captured', latitude: CUSTOMER.latitude + 0.0027, longitude: CUSTOMER.longitude, accuracy: 0 }; // ~300 m
    expect(geofenceCheck(loc, CUSTOMER, 'block', 200).state).toBe('outside');
    expect(geofenceCheck({ ...loc, accuracy: 150 }, CUSTOMER, 'block', 200).state).toBe('inside'); // 300-150 <= 200
    expect(geofenceCheck({ state: 'denied' }, CUSTOMER, 'warn', 200).state).toBe('unverified');
    expect(geofenceCheck(loc, null, 'block', 200).state).toBe('unchecked');
    expect(geofenceCheck(loc, CUSTOMER, 'off', 200).state).toBe('unchecked');
  });
  it('TC-FSGEO-003 validates customer coordinates and ping points', () => {
    expect(addressGeo(undefined)).toBeNull();
    expect(() => addressGeo({ latitude: 120, longitude: 0 })).toThrow();
    expect(() => addressGeo({ latitude: 'x', longitude: 0 })).toThrow();
    expect(pingPoint({ latitude: 1, longitude: 2, accuracy: 5 }, new Date())).toMatchObject({ latitude: 1, longitude: 2 });
    expect(() => pingPoint({ latitude: 91, longitude: 2, accuracy: 5 }, new Date())).toThrow();
    expect(pingPoint({ latitude: 1, longitude: 2, accuracy: 5, at: new Date(Date.now() - 3 * 86400000).toISOString() }, new Date())).toBeNull();
  });
});

describe('Field sales live tracking', () => {
  it('TC-FSTRK-001 @smoke pings are stored while On Route and stop after check-out', async () => {
    const { t, id } = await setup();
    const url = `/api/field-sales/visits/${id}/track`;
    expectStatus(await t.post(url).send({ points: [ping(28.6, 77.2)] }), 409); // Planned: not yet travelling
    expectStatus(await act(t, id, 'confirm'), 200);
    expectStatus(await act(t, id, 'start', { location: NEAR }), 200); // live tracking needs the starting position
    const first = await t.post(url).send({ points: [ping(28.62, 77.21, 40), ping(28.625, 77.212, 20)] });
    expectStatus(first, 200);
    expect(first.body.accepted).toBe(2);
    const dup = await t.post(url).send({ points: [ping(28.625, 77.212, 19)] });
    expect(dup.body).toMatchObject({ accepted: 0, dropped: 1 }); // closer than half an interval to the last stored point
    const trail = await t.get(url);
    expectStatus(trail, 200);
    expect(trail.body).toMatchObject({ enabled: true, live: true, intervalSeconds: 10 });
    expect(trail.body.points).toHaveLength(2);
    expect(trail.body.points[0].at < trail.body.points[1].at).toBe(true);
    const since = await t.get(`${url}?since=${encodeURIComponent(trail.body.points[0].at)}`);
    expect(since.body.points).toHaveLength(1);
    expectStatus(await act(t, id, 'check-in', { location: NEAR }), 200);
    expectStatus(await t.post(url).send({ points: [ping(28.6316, 77.2168)] }), 200); // still tracked while checked in
    expectStatus(await act(t, id, 'check-out', { outcome: 'Interested' }), 200);
    expectStatus(await t.post(url).send({ points: [ping(28.6316, 77.2168)] }), 409); // tracking ended at check-out
    expect((await t.get(url)).body.live).toBe(false);
  });

  it('TC-FSTRK-002 rejects pings when tracking is off, malformed or too large', async () => {
    const off = await setup({ liveTracking: false });
    await act(off.t, off.id, 'confirm'); await act(off.t, off.id, 'start');
    expectStatus(await off.t.post(`/api/field-sales/visits/${off.id}/track`).send({ points: [ping(28.6, 77.2)] }), 409);
    const on = await setup();
    await act(on.t, on.id, 'confirm'); await act(on.t, on.id, 'start', { location: NEAR });
    const url = `/api/field-sales/visits/${on.id}/track`;
    expectStatus(await on.t.post(url).send({ points: [] }), 400);
    expectStatus(await on.t.post(url).send({ points: Array.from({ length: 21 }, () => ping(28.6, 77.2)) }), 400);
    expectStatus(await on.t.post(url).send({ points: [{ latitude: 'a', longitude: 1, accuracy: 3 }] }), 400);
    const coarse = await on.t.post(url).send({ points: [{ ...ping(28.6, 77.2), accuracy: 900 }] });
    expect(coarse.body.accepted).toBe(0); // too inaccurate to be useful
  });

  it('TC-FSTRK-003 only the assigned salesperson can share a position', async () => {
    const { t, id } = await setup();
    await act(t, id, 'confirm'); await act(t, id, 'start', { location: NEAR });
    const stranger = await createOwner();
    const res = await as(stranger.token).post(`/api/field-sales/visits/${id}/track`).send({ points: [ping(28.6, 77.2)] });
    expect([403, 404]).toContain(res.status); // other workspace: cannot even see the visit
    expect([403, 404]).toContain((await as(stranger.token).get(`/api/field-sales/visits/${id}/track`)).status);
  });

  it('TC-FSTRK-004 requires authentication', async () => {
    const { id } = await setup();
    expectStatus(await as('').get(`/api/field-sales/visits/${id}/track`), 401);
  });
});

describe('Field sales geofence', () => {
  it('TC-FSGEO-004 @smoke block mode rejects a far check-in and accepts a near one', async () => {
    const { t, id } = await setup({ geofenceMode: 'block', geofenceRadiusMeters: 200 });
    await act(t, id, 'confirm'); await act(t, id, 'start', { location: NEAR });
    const far = await act(t, id, 'check-in', { location: FAR });
    expectStatus(far, 409);
    expect(far.body.message).toMatch(/from the customer address/);
    expectStatus(await act(t, id, 'check-in', { location: { state: 'denied' } }), 400); // cannot be verified
    const ok = await act(t, id, 'check-in', { location: NEAR });
    expectStatus(ok, 200);
    expect(ok.body.checkinLocation).toMatchObject({ state: 'captured', geofence: 'inside', radiusMeters: 200 });
    expect(ok.body.checkinLocation.distanceMeters).toBeLessThan(50);
  });

  it('TC-FSGEO-005 warn mode records the distance but allows the check-in', async () => {
    const { t, id } = await setup({ geofenceMode: 'warn' });
    await act(t, id, 'confirm');
    const res = await act(t, id, 'check-in', { location: FAR });
    expectStatus(res, 200);
    expect(res.body.checkinLocation.geofence).toBe('outside');
  });

  it('TC-FSGEO-006 settings validation', async () => {
    const owner = await createOwner(); const t = as(owner.token);
    const base = { locationMode: 'optional', timezone: 'Asia/Kolkata', travelBufferMinutes: 0, version: 0 };
    expectStatus(await t.put('/api/field-sales/settings').send({ ...base, geofenceMode: 'maybe' }), 400);
    expectStatus(await t.put('/api/field-sales/settings').send({ ...base, geofenceMode: 'warn', geofenceRadiusMeters: 5 }), 400);
    expectStatus(await t.put('/api/field-sales/settings').send({ ...base, locationMode: 'off', geofenceMode: 'block' }), 400);
    expectStatus(await t.put('/api/field-sales/settings').send({ ...base, trackingIntervalSeconds: 2 }), 400);
    expectStatus(await t.put('/api/field-sales/settings').send({ ...base, liveTracking: 'yes' }), 400);
  });

  it('TC-FSGEO-007 customer pin is kept on reschedule unless the address changes', async () => {
    const { t, id } = await setup();
    const v = (await t.get(`/api/field-sales/visits/${id}`)).body;
    expect(v.addressGeo).toMatchObject({ latitude: CUSTOMER.latitude, placeId: 'ChIJtest' });
    const same = await t.put(`/api/field-sales/visits/${id}`).send({ reason: 'move', scheduledStart: at(10), scheduledEnd: at(70), version: v.version });
    expectStatus(same, 200);
    expect(same.body.addressGeo).toMatchObject({ latitude: CUSTOMER.latitude });
    const moved = await t.put(`/api/field-sales/visits/${id}`).send({ reason: 'new place', address: 'Nehru Place, New Delhi', version: same.body.version });
    expectStatus(moved, 200);
    expect(moved.body.addressGeo ?? null).toBeNull(); // stale coordinates are dropped
  });
});

describe('Field sales: assigned person acts, managers only watch', () => {
  async function teamVisit(settings: Record<string, unknown> = {}) {
    const owner = await createOwner();
    const manager = as(owner.token);
    const rep = await createMember(owner, { permissions: { fieldSales: FULL, leads: FULL }, name: 'Riya Rep' });
    const repApi = as(rep.token);
    const current = await manager.get('/api/field-sales/settings');
    expectStatus(await manager.put('/api/field-sales/settings').send({
      locationMode: 'optional', timezone: 'Asia/Kolkata', travelBufferMinutes: 0, liveTracking: true, trackingIntervalSeconds: 10,
      geofenceMode: 'off', geofenceRadiusMeters: 200, version: current.body.version, ...settings,
    }), 200);
    const lead = await manager.post('/api/leads').send({ name: 'Rohit Retail', phone: '9876543210', countryIso: 'IN' });
    const created = await manager.post('/api/field-sales/visits').send({
      recordModel: 'Lead', recordId: lead.body.lead?._id ?? lead.body._id, ownerId: rep.id, ownerModel: 'TeamMember',
      scheduledStart: at(5), scheduledEnd: at(65), purpose: 'Demo', address: 'Connaught Place, New Delhi', addressGeo: CUSTOMER,
    });
    expectStatus(created, 201);
    return { manager, repApi, id: created.body._id as string };
  }

  it('TC-FSTRK-005 @smoke start travel needs location when tracking is on, and only the salesperson can do it', async () => {
    const { manager, repApi, id } = await teamVisit();
    expectStatus(await act(manager, id, 'confirm'), 200); // managers can still confirm / cancel
    const byManager = await act(manager, id, 'start', { location: NEAR });
    expectStatus(byManager, 403);
    expect(byManager.body.message).toMatch(/Riya Rep/);
    const noLocation = await act(repApi, id, 'start');
    expectStatus(noLocation, 400);
    expect(noLocation.body.errors.location).toMatch(/required/i);
    expectStatus(await act(repApi, id, 'start', { location: { state: 'denied' } }), 400);
    const ok = await act(repApi, id, 'start', { location: NEAR });
    expectStatus(ok, 200);
    expect(ok.body.status).toBe('On Route');
    expect(ok.body.startLocation).toMatchObject({ state: 'captured', latitude: NEAR.latitude });
    // after travel starts, the manager still cannot check in / out / complete on the person's behalf
    expectStatus(await act(manager, id, 'check-in', { location: NEAR }), 403);
  });

  it('TC-FSTRK-006 start travel does not need location when tracking and location capture are off', async () => {
    const { manager, repApi, id } = await teamVisit({ liveTracking: false, locationMode: 'off' });
    await act(manager, id, 'confirm');
    expectStatus(await act(repApi, id, 'start'), 200);
  });

  it('TC-FSTRK-007 manager sees the person on the live map and can read the trail but cannot send pings', async () => {
    const { manager, repApi, id } = await teamVisit();
    await act(manager, id, 'confirm');
    expectStatus(await act(repApi, id, 'start', { location: NEAR }), 200);
    expectStatus(await manager.post(`/api/field-sales/visits/${id}/track`).send({ points: [ping(28.62, 77.21)] }), 403);
    expectStatus(await repApi.post(`/api/field-sales/visits/${id}/track`).send({ points: [ping(28.62, 77.21)] }), 200);
    const live = await manager.get('/api/field-sales/live');
    expectStatus(live, 200);
    expect(live.body.enabled).toBe(true);
    const row = live.body.visits.find((v: any) => v._id === id);
    expect(row).toMatchObject({ ownerName: 'Riya Rep', status: 'On Route' });
    expect(row.position).toMatchObject({ latitude: 28.62, longitude: 77.21 });
    expect((await manager.get(`/api/field-sales/visits/${id}/track`)).body.points).toHaveLength(1);
    // a salesperson only ever sees their own visits there
    expect((await repApi.get('/api/field-sales/live')).body.visits.map((v: any) => v._id)).toEqual([id]);
    // finished visits leave the live map
    await act(repApi, id, 'check-in', { location: NEAR });
    await act(repApi, id, 'check-out', { outcome: 'Interested' });
    expect((await manager.get('/api/field-sales/live')).body.visits).toEqual([]);
  });

  it('TC-FSTRK-008 the salesperson can start travel straight from Planned; the manager cannot', async () => {
    const { manager, repApi, id } = await teamVisit();
    expectStatus(await act(manager, id, 'start', { location: NEAR }), 403);
    const started = await act(repApi, id, 'start', { location: NEAR });
    expectStatus(started, 200);
    expect(started.body.status).toBe('On Route');
  });
});
