/** The geo-fencing step of check-in and check-out. */
import { Request, Response } from 'express';
import Attendance from '../models/Attendance';
import { loadPolicy, loadWfh, resolveOffices, recordAttempt } from './geofenceService';
import {
  accuracyMessage, checkChallenge, evaluateAttendance, issueChallenge, needsLocation, readFix, suspicionFlags, GEO_MESSAGES,
  type GeoCode, type LocationFix,
} from '../utils/geofence';

export interface PunchResult {
  /** null = no geo-fencing rule applies, so the caller keeps its original behaviour. */
  mode: 'office' | 'wfh' | null;
  fields: Record<string, unknown>;
  /** Call after the record is saved. */
  done: () => Promise<void>;
}

const nothing: PunchResult = { mode: null, fields: {}, done: async () => {} };

/** Returns null when it has already answered the request with a refusal. */
export async function checkPunch(
  req: Request, res: Response, { action, now, record }: { action: 'checkin' | 'checkout'; now: Date; record?: any },
): Promise<PunchResult | null> {
  const memberId = String((req as any).userId);
  const workspaceId = String((req as any).workspaceId);
  const { policy, office: mainOffice } = await loadPolicy(workspaceId);
  if (!policy.officeEnabled && !policy.wfhEnabled) return nothing;

  const secret = process.env.JWT_SECRET ?? '';
  const { facts, request } = await loadWfh(memberId, workspaceId, now);
  const office = policy.officeEnabled ? await resolveOffices(memberId, workspaceId, policy, mainOffice) : null;
  const required = needsLocation(policy, facts);

  let fix: LocationFix | null = null;
  let fixError: GeoCode | undefined;
  if (required) {
    const body = req.body ?? {};
    const answered = body.location !== undefined || body.locationError !== undefined;
    // The first request carries no location: ask for it, with a challenge that the reply must include.
    if (!answered || !checkChallenge(body.challenge, memberId, secret, now.getTime())) {
      res.status(400).json({
        code: 'LOCATION_PERMISSION_REQUIRED', message: GEO_MESSAGES.LOCATION_PERMISSION_REQUIRED,
        locationRequired: true, challenge: issueChallenge(memberId, secret, now.getTime()),
      });
      return null;
    }
    if (body.location !== undefined) {
      const read = readFix(body.location, policy);
      fix = read.fix ?? null;
      fixError = read.code;
    } else {
      fixError = body.locationError === 'unavailable' ? 'LOCATION_UNAVAILABLE' : 'LOCATION_PERMISSION_REQUIRED';
    }
  }

  const decision = evaluateAttendance({ policy, wfh: facts, office, fix, fixError });
  const attempt = {
    workspaceId, teamMemberId: memberId, action, mode: decision.mode, code: decision.code ?? null,
    distanceMeters: decision.distanceMeters, radiusMeters: decision.radiusMeters,
    accuracy: fix?.accuracy, latitude: fix?.latitude, longitude: fix?.longitude,
  };

  // If an admin changed the rules while this person was checked in, let them finish the day and flag it for review.
  const rulesChanged = action === 'checkout' && (record?.policyVersion ?? 0) !== policy.version;
  if (!decision.allowed && !rulesChanged) {
    await recordAttempt({ ...attempt, outcome: 'rejected', flags: fix?.mocked ? ['mock_location'] : [] });
    res.status(403).json({
      code: decision.code,
      message: decision.code === 'LOCATION_ACCURACY_LOW'
        ? accuracyMessage(req.body.location.accuracy, policy.maxAccuracyMeters, decision.distanceMeters, decision.radiusMeters)
        : decision.message,
      distanceMeters: decision.distanceMeters, radiusMeters: decision.radiusMeters, accuracy: req.body?.location?.accuracy,
    });
    return null;
  }

  let previous = null;
  if (fix && action === 'checkout') {
    const stored: any = await Attendance.findById(record._id).select('+checkInLocation');
    previous = stored?.checkInLocation ?? null;
  }
  const flags = fix ? suspicionFlags(fix, previous) : [];
  const outcome = !decision.allowed ? 'exception' : flags.length ? 'flagged' : null;

  const location = fix && decision.verified
    ? { latitude: fix.latitude, longitude: fix.longitude, accuracy: fix.accuracy, capturedAt: fix.capturedAt,
        distanceMeters: decision.distanceMeters, radiusMeters: decision.radiusMeters, mode: decision.mode }
    : undefined;

  const earlier = record?.verificationStatus;
  const status = outcome === 'exception' ? 'exception'
    : outcome === 'flagged' || earlier === 'flagged' ? 'flagged'
    : decision.verified || earlier === 'verified' ? 'verified' : 'not_required';

  const fields: Record<string, unknown> = { verificationStatus: status };
  if (location) fields[action === 'checkin' ? 'checkInLocation' : 'checkOutLocation'] = location;
  if (action === 'checkin') {
    fields.policyVersion = policy.version;
    fields.appliedPolicy = { officeEnabled: policy.officeEnabled, wfhEnabled: policy.wfhEnabled };
    if (decision.mode === 'wfh' && request) fields.wfhRequestId = request._id;
    if (decision.mode === 'office' && decision.officeLocationId) fields.officeLocationId = decision.officeLocationId;
  }

  return {
    mode: decision.allowed ? decision.mode : null,
    fields,
    done: async () => { if (outcome) await recordAttempt({ ...attempt, outcome, flags }); },
  };
}
