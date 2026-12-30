import mongoose, { Document, Schema } from 'mongoose';

// models/AppointmentForm.ts
//
// Standalone module — deliberately NOT sharing a collection with your existing
// Form model. "Website Forms" stays exactly as it was; this is a new,
// independent "Appointment Forms" module with its own dashboard, builder,
// public page, and submissions.

export type FieldType =
  | 'text' | 'email' | 'phone' | 'textarea' | 'dropdown'
  | 'checkbox' | 'radio' | 'date' | 'file' | 'number';

export interface IAppointmentFormField {
  id:           string;   // client-generated, e.g. "f_1a2b3c" — stable across edits
  type:         FieldType;
  label:        string;
  placeholder?: string;
  required:     boolean;
  options?:     string[]; // dropdown / radio / checkbox
  allowedCountries?: string[]; // "phone" fields only — ISO codes visitors may pick; empty/undefined = all
  order:        number;
}

export interface IAppointmentFormDesign {
  primaryColor:     string;
  submitButtonText: string;
  successMessage:   string;
  onSubmitAction:   'message' | 'redirect';
  redirectUrl:      string;
  meetingLabel?:    string; // shown under the title, e.g. "Online meeting"; empty hides it
}

export interface IAppointmentFormStats {
  views:       number;
  submissions: number; // = bookings
}

export interface IWeeklyScheduleDay {
  dayOfWeek: number;   // 0 = Sunday ... 6 = Saturday
  startTime: string;   // "HH:MM" 24h
  endTime:   string;   // "HH:MM" 24h
  enabled:   boolean;
}

export interface IAppointmentAvailability {
  timezone:            string; // IANA tz string, informational — see generateCandidateSlots caveat in the controller
  slotDurationMinutes: number;
  bufferMinutes:       number;
  bookingWindowDays:   number; // how many days ahead visitors can book
  weeklySchedule:      IWeeklyScheduleDay[];
}

export interface IAppointmentForm extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name:        string;  // internal label — shown on your dashboard & submissions list, never to visitors
  title?:      string;  // public-facing heading — shown on the booking page
  description?: string; // public-facing subtitle
  status:      'draft' | 'published';

  availability: IAppointmentAvailability;

  fields:      IAppointmentFormField[];
  design:      IAppointmentFormDesign;
  stats:       IAppointmentFormStats;

  creatorId:    mongoose.Types.ObjectId;
  creatorModel: 'User' | 'TeamMember';

  isDeleted: boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const AppointmentFormFieldSchema = new Schema<IAppointmentFormField>(
  {
    id:          { type: String, required: true },
    type: {
      type: String,
      required: true,
      enum: ['text', 'email', 'phone', 'textarea', 'dropdown', 'checkbox', 'radio', 'date', 'file', 'number'],
    },
    label:       { type: String, required: true, trim: true },
    placeholder: { type: String, default: '' },
    required:    { type: Boolean, default: false },
    options:     { type: [String], default: undefined },
    allowedCountries: { type: [String], default: undefined },
    order:       { type: Number, default: 0 },
  },
  { _id: false }
);

const WeeklyScheduleDaySchema = new Schema<IWeeklyScheduleDay>(
  {
    dayOfWeek: { type: Number, required: true, min: 0, max: 6 },
    startTime: { type: String, default: '09:00' },
    endTime:   { type: String, default: '17:00' },
    enabled:   { type: Boolean, default: true },
  },
  { _id: false }
);

const AppointmentFormSchema = new Schema<IAppointmentForm>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true, index: true },

    name:        { type: String, required: true, trim: true, default: 'Untitled appointment form' },
    title:       { type: String, default: '', trim: true },
    description: { type: String, default: '' },
    status:      { type: String, enum: ['draft', 'published'], default: 'draft' },

    availability: {
      type: {
        timezone:            { type: String, default: 'Asia/Kolkata' },
        slotDurationMinutes: { type: Number, default: 30 },
        bufferMinutes:       { type: Number, default: 0 },
        bookingWindowDays:   { type: Number, default: 30 },
        weeklySchedule: {
          type: [WeeklyScheduleDaySchema],
          default: () => ([
            { dayOfWeek: 1, startTime: '09:00', endTime: '17:00', enabled: true },
            { dayOfWeek: 2, startTime: '09:00', endTime: '17:00', enabled: true },
            { dayOfWeek: 3, startTime: '09:00', endTime: '17:00', enabled: true },
            { dayOfWeek: 4, startTime: '09:00', endTime: '17:00', enabled: true },
            { dayOfWeek: 5, startTime: '09:00', endTime: '17:00', enabled: true },
            { dayOfWeek: 0, startTime: '09:00', endTime: '17:00', enabled: false },
            { dayOfWeek: 6, startTime: '09:00', endTime: '17:00', enabled: false },
          ]),
        },
      },
      default: () => ({}),
    },

    fields:      { type: [AppointmentFormFieldSchema], default: [] },
    design: {
      type: {
        primaryColor:     { type: String, default: '#6d54f4' },
        submitButtonText: { type: String, default: 'Book Now' },
        meetingLabel:     { type: String, default: 'Online meeting', trim: true, maxlength: 60 },
        successMessage:   { type: String, default: 'Thanks! Your appointment is booked — check your email for confirmation.' },
        onSubmitAction:   { type: String, enum: ['message', 'redirect'], default: 'message' },
        redirectUrl:      { type: String, default: '' },
      },
      default: () => ({}),
    },
    stats: {
      type: {
        views:       { type: Number, default: 0 },
        submissions: { type: Number, default: 0 },
      },
      default: () => ({}),
    },

    creatorId:    { type: Schema.Types.ObjectId, required: true },
    creatorModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

AppointmentFormSchema.index({ workspaceId: 1, status: 1 });
AppointmentFormSchema.index({ workspaceId: 1, isDeleted: 1 });

export default mongoose.model<IAppointmentForm>('AppointmentForm', AppointmentFormSchema);