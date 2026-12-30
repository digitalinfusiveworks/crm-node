/**
 * Pure attendance geo-fencing rules. No database access, so every rule here is unit tested directly.
 * The controllers gather the facts (policy, office, WFH request, device fix) and ask `evaluateAttendance`.
 */
import crypto from 'crypto';

export interface GeoPoint { latitude: number; longitude: number }

export interface GeoPolicy {
  officeEnabled: boolean;
  wfhEnabled: boolean;
  officeRadiusMeters: number;
  wfhRadiusMeters: number;
  maxAccuracyMeters: number;
  maxLocationAgeSeconds: number;
  version: number;
}

export const DEFAULT_GEO_POLICY: GeoPolicy = {
  officeEnabled: false,
  wfhEnabled: false,
  officeRadiusMeters: 100,
  wfhRadiusMeters: 100,
  maxAccuracyMeters: 150,
  maxLocationAgeSeconds: 30,
  version: 0,
};

export const POLICY_LIMITS = {
  officeRadiusMeters: [10, 5000],
  wfhRadiusMeters: [10, 5000],
  maxAccuracyMeters: [5, 500],
  maxLocationAgeSeconds: [5, 600],
} as const;

export function readPolicy(raw: any): GeoPolicy {
  const out: any = { ...DEFAULT_GEO_POLICY };
  if (raw) for (const key of Object.keys(out)) if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
  return out;
}

export type GeoCode =
  | 'OUTSIDE_OFFICE_GEOFENCE' | 'OUTSIDE_WFH_GEOFENCE' | 'LOCATION_PERMISSION_REQUIRED' | 'LOCATION_UNAVAILABLE'
  | 'LOCATION_ACCURACY_LOW' | 'LOCATION_EXPIRED' | 'INVALID_LOCATION_COORDINATES' | 'OFFICE_NOT_CONFIGURED'
  | 'WFH_APPROVAL_EXPIRED' | 'WFH_REQUEST_PENDING' | 'WFH_APPROVAL_REVOKED' | 'WFH_LOCATION_NOT_APPROVED';

export const GEO_MESSAGES: Record<GeoCode, string> = {
  OUTSIDE_OFFICE_GEOFENCE: 'You are outside the authorized office attendance radius. Please move within the permitted area or obtain Work From Home approval.',
  OUTSIDE_WFH_GEOFENCE: 'You are outside your approved Work From Home location. Please move within the authorized area or request a location change.',
  LOCATION_PERMISSION_REQUIRED: 'Location access is required to verify your attendance. Please enable location permissions and try again.',
  LOCATION_UNAVAILABLE: 'Your location is not available right now. Please check that GPS or location services are on and try again.',
  LOCATION_ACCURACY_LOW: 'Your current location could not be verified accurately. Please refresh your location and try again.',
  LOCATION_EXPIRED: 'Your location reading is out of date. Please refresh your location and try again.',
  INVALID_LOCATION_COORDINATES: 'The location sent by your device is not valid.',
  OFFICE_NOT_CONFIGURED: 'The office location has not been set up yet. Please contact your administrator.',
  WFH_APPROVAL_EXPIRED: 'Your Work From Home approval has expired. Office attendance rules apply.',
  WFH_REQUEST_PENDING: 'Your Work From Home request is pending approval. Remote attendance is not yet authorized.',
  WFH_APPROVAL_REVOKED: 'Your Work From Home approval was revoked. Office attendance rules apply.',
  WFH_LOCATION_NOT_APPROVED: 'No approved WFH location for today. Check your locations on the Work From Home page.',
};

/** Adds the measured figures to a "not accurate enough" refusal, so people and admins can see which limit was hit. */
export function accuracyMessage(accuracy: number, maxAccuracy: number, distance?: number, radius?: number): string {
  const reading = `\u00b1${Math.round(accuracy)} m`;
  return accuracy > maxAccuracy
    ? `Your location is only accurate to ${reading}, and the limit is ${maxAccuracy} m. Turn on Wi-Fi and location services, or try from your phone.`
    : `You appear to be ${distance} m away, outside the ${radius} m radius, but your reading is only accurate to ${reading}. Please refresh your location and try again.`;
}

/** Great-circle distance in metres (haversine), not rounded, so a boundary is compared exactly. */
export function metersBetween(a: GeoPoint, b: GeoPoint): number {
  const R = 6371008.8;
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2
    + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function isValidPoint(p: any): p is GeoPoint {
  return !!p && typeof p.latitude === 'number' && typeof p.longitude === 'number'
    && Number.isFinite(p.latitude) && Number.isFinite(p.longitude)
    && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180
    && !(p.latitude === 0 && p.longitude === 0);
}

export interface LocationFix extends GeoPoint { accuracy: number; capturedAt: Date; mocked: boolean }

/**
 * Validate what a device sent. Freshness is `sentAt - capturedAt`, both from the device's own clock, so a phone whose
 * clock is wrong is not rejected. Replay is handled separately by the short-lived server challenge.
 */
export function readFix(raw: any, policy: GeoPolicy): { fix?: LocationFix; code?: GeoCode } {
  if (!raw || typeof raw !== 'object') return { code: 'LOCATION_PERMISSION_REQUIRED' };
  if (!isValidPoint(raw) || typeof (raw as any).accuracy !== 'number' || !Number.isFinite((raw as any).accuracy) || (raw as any).accuracy < 0) {
    return { code: 'INVALID_LOCATION_COORDINATES' };
  }
  const r = raw as any;
  const captured = Date.parse(r.capturedAt);
  const sent = Date.parse(r.sentAt);
  if (!Number.isFinite(captured) || !Number.isFinite(sent)) return { code: 'INVALID_LOCATION_COORDINATES' };
  const ageSeconds = (sent - captured) / 1000;
  if (ageSeconds > policy.maxLocationAgeSeconds || ageSeconds < -5) return { code: 'LOCATION_EXPIRED' };
  if (r.accuracy > policy.maxAccuracyMeters) return { code: 'LOCATION_ACCURACY_LOW' };
  return { fix: { latitude: r.latitude, longitude: r.longitude, accuracy: r.accuracy, capturedAt: new Date(captured), mocked: r.mocked === true } };
}

export interface WfhFacts {
  /** An approved request that applies right now (date and, for half days, time). */
  approved: { id: string; homes: GeoPoint[] } | null;
  pending: boolean;
  revoked: boolean;
  expired: boolean;
}

export const NO_WFH: WfhFacts = { approved: null, pending: false, revoked: false, expired: false };

export interface Decision {
  allowed: boolean;
  mode: 'office' | 'wfh';
  code?: GeoCode;
  message?: string;
  /** False when no geographical rule applied, so nothing about the location is stored. */
  verified: boolean;
  distanceMeters?: number;
  radiusMeters?: number;
  /** The office an office punch was measured against. */
  officeLocationId?: string | null;
}

export type OfficeArea = GeoPoint & { radiusMeters: number; locationId?: string | null };

export interface EvaluationInput {
  policy: GeoPolicy;
  wfh: WfhFacts;
  /** The assigned office, or every office the person may use when nobody has assigned one. */
  office: OfficeArea | OfficeArea[] | null;
  fix: LocationFix | null;
  /** Why there is no usable fix, when there is none. */
  fixError?: GeoCode;
}

/** Does deciding this need the person's location at all? */
export function needsLocation(policy: GeoPolicy, wfh: WfhFacts): boolean {
  return wfh.approved ? policy.wfhEnabled : policy.officeEnabled;
}

export function evaluateAttendance({ policy, wfh, office, fix, fixError }: EvaluationInput): Decision {
  const approved = wfh.approved;
  const reject = (code: GeoCode, mode: 'office' | 'wfh', extra: Partial<Decision> = {}): Decision =>
    ({ allowed: false, mode, code, message: GEO_MESSAGES[code], verified: false, ...extra });

  if (!needsLocation(policy, wfh)) return { allowed: true, mode: approved ? 'wfh' : 'office', verified: false };
  if (!fix) return reject(fixError ?? 'LOCATION_PERMISSION_REQUIRED', approved ? 'wfh' : 'office');

  const measure = (target: GeoPoint, radius: number) => {
    const exact = metersBetween(fix, target);
    return { inside: exact <= radius, distanceMeters: Math.round(exact), radiusMeters: radius, unsure: exact > radius && exact - fix.accuracy <= radius };
  };
  const offices = !office ? [] : Array.isArray(office) ? office : [office];
  // Inside any one is enough; otherwise report the closest.
  const atOffice = !policy.officeEnabled ? null : offices
    .map((o) => ({ ...measure(o, o.radiusMeters), locationId: o.locationId ?? null }))
    .sort((a, b) => Number(b.inside) - Number(a.inside) || Number(b.unsure) - Number(a.unsure) || a.distanceMeters - b.distanceMeters)[0] ?? null;
  const allow = (mode: 'office' | 'wfh', m: { distanceMeters: number; radiusMeters: number; locationId?: string | null }): Decision =>
    ({ allowed: true, mode, verified: true, distanceMeters: m.distanceMeters, radiusMeters: m.radiusMeters,
      ...(m.locationId ? { officeLocationId: m.locationId } : {}) });

  if (approved) {
    // The closest of the person's approved locations; being inside any one of them is enough.
    const home = approved.homes.filter(isValidPoint).map((p) => measure(p, policy.wfhRadiusMeters))
      .sort((a, b) => a.distanceMeters - b.distanceMeters)[0] ?? null;
    if (home?.inside) return allow('wfh', home);
    // Someone with WFH approval who came in after all is still allowed, as office attendance.
    if (atOffice?.inside) return allow('office', atOffice);
    if (!home) return reject('WFH_LOCATION_NOT_APPROVED', 'wfh');
    return reject(home.unsure ? 'LOCATION_ACCURACY_LOW' : 'OUTSIDE_WFH_GEOFENCE', 'wfh',
      { distanceMeters: home.distanceMeters, radiusMeters: home.radiusMeters });
  }

  if (!offices.length) return reject('OFFICE_NOT_CONFIGURED', 'office');
  if (atOffice!.inside) return allow('office', atOffice!);
  const code: GeoCode = atOffice!.unsure ? 'LOCATION_ACCURACY_LOW'
    : wfh.pending ? 'WFH_REQUEST_PENDING'
    : wfh.revoked ? 'WFH_APPROVAL_REVOKED'
    : wfh.expired ? 'WFH_APPROVAL_EXPIRED'
    : 'OUTSIDE_OFFICE_GEOFENCE';
  return reject(code, 'office', { distanceMeters: atOffice!.distanceMeters, radiusMeters: atOffice!.radiusMeters });
}

const minutes = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/**
 * Is a half-day approval for `period` usable at `nowMinutes` (IST minutes since midnight)? The shift is split at its
 * midpoint, with an hour of grace either side. Works for shifts that cross midnight.
 */
export function halfDayApplies(period: 'morning' | 'afternoon', nowMinutes: number, shiftStart: string, shiftEnd: string): boolean {
  const start = minutes(shiftStart);
  const length = (minutes(shiftEnd) - start + 1440) % 1440 || 1440;
  let since = (nowMinutes - start + 1440) % 1440;
  // Times shortly before the shift starts belong to the start of it, not the end of the previous day.
  if (since > length + (1440 - length) / 2) since -= 1440;
  return period === 'morning' ? since <= length / 2 + 60 : since >= length / 2 - 60;
}

const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const sign = (payload: string, secret: string) => crypto.createHmac('sha256', secret).update(`attendance:${payload}`).digest('base64url');

/** A short-lived token tied to one person; a captured location request can't be replayed after it expires. */
export function issueChallenge(userId: string, secret: string, now = Date.now()): string {
  return `${now}.${sign(`${userId}.${now}`, secret)}`;
}

export function checkChallenge(token: unknown, userId: string, secret: string, now = Date.now()): boolean {
  if (typeof token !== 'string') return false;
  const [at, mac] = token.split('.');
  const issued = Number(at);
  if (!mac || !Number.isFinite(issued) || now - issued > CHALLENGE_TTL_MS || issued - now > 5000) return false;
  const expected = sign(`${userId}.${issued}`, secret);
  return mac.length === expected.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
}

/** Signs that a reading may be faked. These flag a record for review; they do not block it. */
export function suspicionFlags(fix: LocationFix, previous?: { latitude: number; longitude: number; capturedAt: Date } | null): string[] {
  const flags: string[] = [];
  if (fix.mocked) flags.push('mock_location');
  if (fix.accuracy === 0) flags.push('zero_accuracy');
  if (previous && isValidPoint(previous)) {
    const meters = metersBetween(previous, fix);
    const seconds = Math.max(1, (fix.capturedAt.getTime() - new Date(previous.capturedAt).getTime()) / 1000);
    if (meters > 2000 && meters / seconds > 83) flags.push('impossible_travel'); // faster than 300 km/h
  }
  return flags;
}
