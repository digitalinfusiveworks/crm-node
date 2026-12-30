import mongoose, { Document, Schema } from 'mongoose';

// models/AppointmentSlot.ts
//
// Represents one bookable time slot on an AppointmentForm.
//
//  - source: 'manual'    — explicitly added by the owner in the builder's
//                           Availability tab. Exists as a document from creation,
//                           regardless of booked state, until deleted.
//  - source: 'recurring'  — NOT pre-generated. Candidate recurring slot times are
//                           computed on the fly from AppointmentForm.availability.weeklySchedule
//                           (see generateCandidateSlots in controllers/appointmentForms.ts).
//                           A document is only created here the moment someone
//                           books that occurrence — this is also what "uses up" it.
//
// The unique index on {appointmentFormId, startAt} is what prevents double-booking,
// including race conditions where two people try to book the same time at once.

export interface IAppointmentSlot extends Document {
  appointmentFormId: mongoose.Types.ObjectId;
  workspaceId:       mongoose.Types.ObjectId;
  startAt:           Date;
  endAt:             Date;
  source:            'manual' | 'recurring';
  isBooked:          boolean;
  submissionId?:     mongoose.Types.ObjectId | null;
  createdAt:         Date;
  updatedAt:         Date;
}

const AppointmentSlotSchema = new Schema<IAppointmentSlot>(
  {
    appointmentFormId: { type: Schema.Types.ObjectId, ref: 'AppointmentForm', required: true, index: true },
    workspaceId:        { type: Schema.Types.ObjectId, required: true, index: true },
    startAt:             { type: Date, required: true },
    endAt:               { type: Date, required: true },
    source:              { type: String, enum: ['manual', 'recurring'], required: true },
    isBooked:            { type: Boolean, default: false },
    submissionId:        { type: Schema.Types.ObjectId, ref: 'AppointmentSubmission', default: null },
  },
  { timestamps: true }
);

// One document per exact start time per form — this is the anti-double-booking guarantee.
AppointmentSlotSchema.index({ appointmentFormId: 1, startAt: 1 }, { unique: true });
AppointmentSlotSchema.index({ appointmentFormId: 1, source: 1, isBooked: 1 });

export default mongoose.model<IAppointmentSlot>('AppointmentSlot', AppointmentSlotSchema);