import mongoose, { Document, Schema } from 'mongoose';

export const ONBOARDING_STATUSES = [
  'ONBOARDING_IN_PROGRESS',
  'SUBMITTED_FOR_VERIFICATION',
  'UNDER_REVIEW',
  'CORRECTION_REQUIRED',
  'RESUBMITTED',
  'APPROVED',
  'REJECTED',
] as const;
export type OnboardingStatus = typeof ONBOARDING_STATUSES[number];

// Verified at section granularity (not literal per-field) — a pragmatic
// middle ground between "just one employee-level flag" (spec explicitly
// says not to do this) and per-literal-field state for every input, which
// would multiply the review UI without much real signal. Identity documents
// are verified separately, per document, on IdentityDocument.status.
export const VERIFIABLE_SECTIONS = ['personalDetails', 'contactDetails', 'address', 'emergencyContact'] as const;
export type VerifiableSection = typeof VERIFIABLE_SECTIONS[number];

export const VERIFICATION_STATUSES = ['PENDING', 'VERIFIED', 'REJECTED', 'CORRECTION_REQUIRED', 'NOT_APPLICABLE'] as const;
export type VerificationStatus = typeof VERIFICATION_STATUSES[number];

export interface IFieldVerification {
  field:  VerifiableSection;
  status: VerificationStatus;
  note?:  string;
  verifiedBy?:      mongoose.Types.ObjectId;
  verifiedByModel?: 'User' | 'TeamMember';
  verifiedAt?:      Date | null;
}

export interface IOnboardingHistoryEntry {
  at:         Date;
  actorId:    mongoose.Types.ObjectId;
  actorModel: 'User' | 'TeamMember';
  actorName:  string;
  action:     string; // free-form label, e.g. "submitted", "correction_requested", "approved" — mirrors Client.activity[].type
  detail?:    string;
}

export interface IOnboarding extends Document {
  workspaceId: mongoose.Types.ObjectId;
  employeeId:  mongoose.Types.ObjectId; // ref TeamMember — unique, one onboarding record per employee

  personalDetails: {
    dateOfBirth?:   Date | null;
    gender?:        string;
    maritalStatus?: string;
    nationality?:   string;
  };
  contactDetails: {
    personalEmail?:   string;
    alternatePhone?:  string;
  };
  address: {
    line1?:      string;
    line2?:      string;
    city?:       string;
    state?:      string;
    postalCode?: string;
    country?:    string;
  };
  emergencyContact: {
    name?:         string;
    relationship?: string;
    phone?:        string;
  };

  declarationAccepted:   boolean;
  declarationAcceptedAt?: Date | null;

  status: OnboardingStatus;
  fieldVerifications: IFieldVerification[];

  submittedAt?:      Date | null;
  reviewedBy?:       mongoose.Types.ObjectId;
  reviewedByModel?:  'User' | 'TeamMember';
  reviewedAt?:       Date | null;
  rejectionReason?:  string;

  history: IOnboardingHistoryEntry[];

  createdAt: Date;
  updatedAt: Date;
}

const FieldVerificationSchema = new Schema<IFieldVerification>(
  {
    field:  { type: String, enum: VERIFIABLE_SECTIONS, required: true },
    status: { type: String, enum: VERIFICATION_STATUSES, default: 'PENDING' },
    note:   { type: String, default: '' },
    verifiedBy:      { type: Schema.Types.ObjectId, default: null },
    verifiedByModel: { type: String, enum: ['User', 'TeamMember'], default: null },
    verifiedAt:      { type: Date, default: null },
  },
  { _id: false }
);

const HistorySchema = new Schema<IOnboardingHistoryEntry>(
  {
    at:         { type: Date, default: Date.now },
    actorId:    { type: Schema.Types.ObjectId, required: true },
    actorModel: { type: String, enum: ['User', 'TeamMember'], required: true },
    actorName:  { type: String, required: true },
    action:     { type: String, required: true },
    detail:     { type: String, default: '' },
  },
  { _id: false }
);

const OnboardingSchema = new Schema<IOnboarding>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId:  { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },

    personalDetails: {
      dateOfBirth:   { type: Date, default: null },
      gender:        { type: String, default: '' },
      maritalStatus: { type: String, default: '' },
      nationality:   { type: String, default: '' },
    },
    contactDetails: {
      personalEmail:  { type: String, default: '' },
      alternatePhone: { type: String, default: '' },
    },
    address: {
      line1:      { type: String, default: '' },
      line2:      { type: String, default: '' },
      city:       { type: String, default: '' },
      state:      { type: String, default: '' },
      postalCode: { type: String, default: '' },
      country:    { type: String, default: '' },
    },
    emergencyContact: {
      name:         { type: String, default: '' },
      relationship: { type: String, default: '' },
      phone:        { type: String, default: '' },
    },

    declarationAccepted:   { type: Boolean, default: false },
    declarationAcceptedAt: { type: Date, default: null },

    status: { type: String, enum: ONBOARDING_STATUSES, default: 'ONBOARDING_IN_PROGRESS' },
    fieldVerifications: {
      type: [FieldVerificationSchema],
      default: VERIFIABLE_SECTIONS.map((field) => ({ field, status: 'PENDING' })),
    },

    submittedAt:     { type: Date, default: null },
    reviewedBy:      { type: Schema.Types.ObjectId, default: null },
    reviewedByModel: { type: String, enum: ['User', 'TeamMember'], default: null },
    reviewedAt:      { type: Date, default: null },
    rejectionReason: { type: String, default: '' },

    history: { type: [HistorySchema], default: [] },
  },
  { timestamps: true }
);

OnboardingSchema.index({ employeeId: 1 }, { unique: true });
OnboardingSchema.index({ workspaceId: 1, status: 1 });

export default mongoose.model<IOnboarding>('Onboarding', OnboardingSchema);
