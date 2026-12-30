/**
 * The module switch for public (no login) links: a form, popup or booking page whose owner has it switched off answers
 * with a friendly "not available" message instead of loading or accepting anything.
 */
import { Request, Response, NextFunction, RequestHandler } from 'express';
import mongoose from 'mongoose';
import { anythingOff, isSwitchedOff, NOT_AVAILABLE } from '../services/workspaceSwitch';
import Form from '../models/Form';
import AppointmentForm from '../models/AppointmentForm';
import PopupForm from '../models/PopupForm';
import PopupSettings from '../models/PopupSettings';
import { MeetingSettings, Meeting } from '../models/Meetings';

type OwnerLookup = (req: Request) => Promise<unknown>;

function gate(key: string, ownerOf: OwnerLookup, body: unknown = { code: 'MODULE_DISABLED', message: NOT_AVAILABLE }): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (await anythingOff()) {
        const owner = await ownerOf(req);
        if (owner && (await isSwitchedOff(owner, key))) { res.status(403).json(body); return; }
      }
    } catch (err) {
      console.error('[publicSwitch]', err); // the handler still runs its own checks
    }
    next();
  };
}

const byId = (model: mongoose.Model<any>, param = 'id'): OwnerLookup => async (req) => {
  const id = String(req.params[param]);
  if (!mongoose.isValidObjectId(id)) return null;
  return ((await model.findById(id).select('workspaceId').lean()) as any)?.workspaceId;
};

export const websiteFormGate = gate('crm.forms.website-forms', byId(Form));
export const appointmentFormGate = gate('crm.forms.appointments', byId(AppointmentForm));

const POPUPS = 'crm.forms.popup-forms';
export const popupByIdGate = gate(POPUPS, byId(PopupForm, 'popupId'));
export const popupBySlugGate = gate(POPUPS, async (req) =>
  ((await PopupForm.findOne({ slug: String(req.params.slug).slice(0, 80) }).select('workspaceId').lean()) as any)?.workspaceId);
export const popupByKeyGate = gate(POPUPS, async (req) =>
  typeof req.query.key === 'string' ? ((await PopupSettings.findOne({ publicKey: req.query.key }).select('workspaceId').lean()) as any)?.workspaceId : null);

// The booking API has its own error shape.
const bookingClosed = { success: false, error: { code: 'MODULE_DISABLED', message: NOT_AVAILABLE, details: {} }, meta: {} };
export const bookingPageGate = gate('meetings.scheduling.booking-pages', async (req) =>
  ((await MeetingSettings.findOne({ orgSlug: String(req.params.organizationSlug) }).select('workspaceId').lean()) as any)?.workspaceId, bookingClosed);
/** Rescheduling picks a new slot, so it follows the booking page. Viewing and cancelling a booking stay open. */
export const rescheduleGate = gate('meetings.scheduling.booking-pages', async (req) => {
  const { createHash } = await import('crypto');
  const hash = createHash('sha256').update(String(req.params.token)).digest('hex');
  return ((await Meeting.findOne({ origin: 'booking_page', bookingToken: hash }).select('workspaceId').lean()) as any)?.workspaceId;
}, bookingClosed);
