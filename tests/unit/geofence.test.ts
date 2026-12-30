import {
  DEFAULT_GEO_POLICY, GEO_MESSAGES, NO_WFH, accuracyMessage, checkChallenge, evaluateAttendance, halfDayApplies, issueChallenge,
  metersBetween, readFix, suspicionFlags, type LocationFix, type WfhFacts,
} from '../../src/utils/geofence';

const OFFICE = { latitude: 28.6, longitude: 77.2, radiusMeters: 100 };
const HOME = { latitude: 28.7, longitude: 77.3 };
/** A point `meters` due north of `from`. */
const north = (from: { latitude: number; longitude: number }, meters: number) =>
  ({ latitude: from.latitude + (meters / 6371008.8) * (180 / Math.PI), longitude: from.longitude });
const fixAt = (p: { latitude: number; longitude: number }, accuracy = 10): LocationFix => ({ ...p, accuracy, capturedAt: new Date(), mocked: false });
const policy = (officeEnabled: boolean, wfhEnabled: boolean) => ({ ...DEFAULT_GEO_POLICY, officeEnabled, wfhEnabled });
const approved: WfhFacts = { ...NO_WFH, approved: { id: 'w', homes: [HOME] } };
const run = (o: boolean, w: boolean, wfh: WfhFacts, fix: LocationFix | null, office: typeof OFFICE | null = OFFICE) =>
  evaluateAttendance({ policy: policy(o, w), wfh, office, fix });

describe('office geo-fence', () => {
  it.each([[50, true], [99.9, true], [101, false], [500, false]])('%s m from the office: allowed = %s', (meters, allowed) => {
    expect(run(true, false, NO_WFH, fixAt(north(OFFICE, meters as number))).allowed).toBe(allowed);
  });
  it('allows the exact boundary (the radius itself)', () => {
    const at = north(OFFICE, 100);
    const exact = metersBetween(at, OFFICE);
    expect(run(true, false, NO_WFH, fixAt(at), { ...OFFICE, radiusMeters: exact }).allowed).toBe(true);
  });
  it('asks for a better reading, not a wider radius, when the error could explain the miss', () => {
    const d = run(true, false, NO_WFH, fixAt(north(OFFICE, 110), 25));
    expect(d).toMatchObject({ allowed: false, code: 'LOCATION_ACCURACY_LOW' });
  });
  it('says so when the office is not configured', () => {
    expect(run(true, false, NO_WFH, fixAt(OFFICE), null).code).toBe('OFFICE_NOT_CONFIGURED');
  });
  it('blocks without a location', () => {
    expect(run(true, false, NO_WFH, null).code).toBe('LOCATION_PERMISSION_REQUIRED');
  });
  it('does nothing when off', () => {
    expect(run(false, false, NO_WFH, null)).toMatchObject({ allowed: true, mode: 'office', verified: false });
  });
  it.each([
    [{ ...NO_WFH, pending: true }, 'WFH_REQUEST_PENDING'],
    [{ ...NO_WFH, revoked: true }, 'WFH_APPROVAL_REVOKED'],
    [{ ...NO_WFH, expired: true }, 'WFH_APPROVAL_EXPIRED'],
    [NO_WFH, 'OUTSIDE_OFFICE_GEOFENCE'],
  ])('outside the office without a usable approval: %o', (wfh, code) => {
    expect(run(true, false, wfh as WfhFacts, fixAt(north(OFFICE, 800))).code).toBe(code);
  });
});

describe('WFH and the four toggle combinations', () => {
  const away = fixAt({ latitude: 19.07, longitude: 72.87 });
  it('A: both on — inside the approved home is allowed, elsewhere is not', () => {
    expect(run(true, true, approved, fixAt(north(HOME, 40)))).toMatchObject({ allowed: true, mode: 'wfh' });
    expect(run(true, true, approved, away)).toMatchObject({ allowed: false, code: 'OUTSIDE_WFH_GEOFENCE', message: GEO_MESSAGES.OUTSIDE_WFH_GEOFENCE });
  });
  it('A: someone with approval who came to the office is office attendance', () => {
    expect(run(true, true, approved, fixAt(OFFICE))).toMatchObject({ allowed: true, mode: 'office' });
  });
  it('B: office on, WFH off — approved WFH from anywhere, no location needed', () => {
    expect(run(true, false, approved, null)).toMatchObject({ allowed: true, mode: 'wfh', verified: false });
  });
  it('C: office off, WFH on — office staff unrestricted, approved WFH restricted', () => {
    expect(run(false, true, NO_WFH, null).allowed).toBe(true);
    expect(run(false, true, approved, away).allowed).toBe(false);
    expect(run(false, true, approved, null).code).toBe('LOCATION_PERMISSION_REQUIRED');
  });
  it('D: both off', () => {
    expect(run(false, false, approved, null)).toMatchObject({ allowed: true, mode: 'wfh' });
  });
  it('accepts any one of several approved locations, measured from the nearest', () => {
    const second = { latitude: 19.07, longitude: 72.87 };
    const two: WfhFacts = { ...NO_WFH, approved: { id: 'w', homes: [HOME, second] } };
    expect(run(true, true, two, fixAt(north(second, 30)))).toMatchObject({ allowed: true, mode: 'wfh', distanceMeters: 30 });
    expect(run(true, true, two, fixAt(north(second, 900)))).toMatchObject({ allowed: false, distanceMeters: 900 });
  });
  it('needs an approved location once WFH fencing is on', () => {
    const noPlace: WfhFacts = { ...NO_WFH, approved: { id: 'w', homes: [] } };
    expect(run(false, true, noPlace, away).code).toBe('WFH_LOCATION_NOT_APPROVED');
  });
});

describe('device reading', () => {
  const now = new Date().toISOString();
  const good = { latitude: 28.6, longitude: 77.2, accuracy: 12, capturedAt: now, sentAt: now };
  it('accepts a fresh, accurate reading', () => expect(readFix(good, DEFAULT_GEO_POLICY).fix).toBeDefined());
  it.each([
    [{ ...good, latitude: 91 }, 'INVALID_LOCATION_COORDINATES'],
    [{ ...good, longitude: '77' }, 'INVALID_LOCATION_COORDINATES'],
    [{ ...good, latitude: 0, longitude: 0 }, 'INVALID_LOCATION_COORDINATES'],
    [{ ...good, accuracy: 151 }, 'LOCATION_ACCURACY_LOW'],
    [{ ...good, capturedAt: new Date(Date.now() - 60000).toISOString() }, 'LOCATION_EXPIRED'],
    [undefined, 'LOCATION_PERMISSION_REQUIRED'],
  ])('rejects %o', (raw, code) => expect(readFix(raw, DEFAULT_GEO_POLICY).code).toBe(code));
  it('flags mocked and impossible readings', () => {
    const previous = { ...OFFICE, capturedAt: new Date(Date.now() - 60000) };
    expect(suspicionFlags({ ...fixAt({ latitude: 19, longitude: 72 }), mocked: true }, previous)).toEqual(['mock_location', 'impossible_travel']);
  });
});

describe('half day and challenge', () => {
  it('splits the shift for half-day approvals', () => {
    expect(halfDayApplies('morning', 9 * 60, '09:00', '18:00')).toBe(true);
    expect(halfDayApplies('morning', 18 * 60, '09:00', '18:00')).toBe(false);
    expect(halfDayApplies('afternoon', 9 * 60, '09:00', '18:00')).toBe(false);
    expect(halfDayApplies('afternoon', 18 * 60, '09:00', '18:00')).toBe(true);
  });
  it('handles a shift that crosses midnight', () => {
    expect(halfDayApplies('morning', 22 * 60, '22:00', '06:00')).toBe(true);
    expect(halfDayApplies('afternoon', 5 * 60, '22:00', '06:00')).toBe(true);
  });
  it('accepts only a fresh challenge issued to that person', () => {
    const token = issueChallenge('u1', 's', 1000);
    expect(checkChallenge(token, 'u1', 's', 2000)).toBe(true);
    expect(checkChallenge(token, 'u2', 's', 2000)).toBe(false);
    expect(checkChallenge(token, 'u1', 's', 1000 + 3 * 60000)).toBe(false);
  });
});

describe('accuracy refusal message', () => {
  it('names the reading and the limit when the reading is too blurry', () => {
    expect(accuracyMessage(212.4, 150)).toContain('\u00b1212 m, and the limit is 150 m');
  });
  it('names the distance and radius when the reading is within the limit', () => {
    expect(accuracyMessage(40, 150, 180, 150)).toContain('180 m away, outside the 150 m radius');
  });
});
