import mongoose, { Document, Schema } from 'mongoose';

// models/AppointmentSubmission.ts
//
// A single booking made through an AppointmentForm. Kept as its own collection
// (not mixed with your existing FormSubmission) since this module is fully
// standalone.

export interface IAppointmentSubmission extends Document {
  appointmentFormId: mongoose.Types.ObjectId;
  workspaceId:       mongoose.Types.ObjectId;

  data: Record<string, string>;

  source?:     string;
  utmSource?:  string;
  utmMedium?:  string;
  utmCampaign?: string;

  // ── lead-conversion tracking ──
  convertedToLead: boolean;
  leadId?: mongoose.Types.ObjectId | null;
  convertedAt?: Date | null;

  // ── booking ──
  bookedSlot: { startAt: Date; endAt: Date };
  cancelled: boolean;
  /** When the CURRENT slot was booked (set on create, bumped on reschedule). Reminders whose send time
   *  falls before this are skipped — e.g. booked at 10:00 for 17:00 → no "8 AM" reminder. */
  bookedAt?: Date;
  /** Team (staff) reminders already sent, as "<kind>:<slotStartMs>" — makes the job idempotent and re-arms on reschedule. */
  teamRemindersSent?: string[];

  submittedAt: Date;
  isDeleted: boolean;
  deletedAt?: Date | null;
}

const AppointmentSubmissionSchema = new Schema<IAppointmentSubmission>(
  {
    appointmentFormId: { type: Schema.Types.ObjectId, ref: 'AppointmentForm', required: true, index: true },
    workspaceId:        { type: Schema.Types.ObjectId, required: true, index: true },

    data: { type: Schema.Types.Mixed, default: {} },

    source:      { type: String, default: '' },
    utmSource:   { type: String, default: '' },
    utmMedium:   { type: String, default: '' },
    utmCampaign: { type: String, default: '' },

    convertedToLead: { type: Boolean, default: false },
    leadId:           { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    convertedAt:       { type: Date, default: null },

    bookedSlot: {
      type: { startAt: Date, endAt: Date },
      required: true,
    },
    cancelled: { type: Boolean, default: false },
    bookedAt:  { type: Date, default: Date.now },
    teamRemindersSent: { type: [String], default: [] },

    submittedAt: { type: Date, default: Date.now },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

AppointmentSubmissionSchema.index({ workspaceId: 1, submittedAt: -1 });
AppointmentSubmissionSchema.index({ workspaceId: 1, isDeleted: 1 });
AppointmentSubmissionSchema.index({ workspaceId: 1, convertedToLead: 1 });
// Reminder job: upcoming, not-cancelled bookings
AppointmentSubmissionSchema.index({ 'bookedSlot.startAt': 1, cancelled: 1 });

export default mongoose.model<IAppointmentSubmission>('AppointmentSubmission', AppointmentSubmissionSchema);