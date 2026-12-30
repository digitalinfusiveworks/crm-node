import mongoose, { Document, Schema } from 'mongoose';

// A "Hire Services" request — same shape/workflow as SupportTicket (raised by a
// workspace owner/team member, worked by the platform super admin), but with
// its own richer field set for gathering service requirements instead of a
// support issue. workspaceId identifies which customer workspace it belongs
// to; createdBy is the owner/member who filed it.
export interface IHireService extends Document {
  workspaceId:    mongoose.Types.ObjectId;
  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';

  // ── Section 1: Request information ──────────────────────────────────────
  category:    string;
  title:       string;
  description: string;
  requestType: 'New Service' | 'Additional Service' | 'Consultation' | 'Custom';
  priority:    'low' | 'normal' | 'high' | 'urgent';
  preferredStartDate?: Date | null;
  expectedCompletionDate?: Date | null;

  // ── Section 2: Contact details ───────────────────────────────────────────
  contactName:    string;
  companyName?:   string;
  contactEmail:   string;
  contactPhone:   string;
  country?:       string;
  state?:         string;
  city?:          string;

  // ── Section 3: Budget & timeline ─────────────────────────────────────────
  estimatedBudget?: string;
  purchaseTimeline?: string;

  // ── Section 4: Final details ─────────────────────────────────────────────
  preferredContactMethod: 'Email' | 'Phone' | 'WhatsApp' | 'Video Call';
  preferredContactTime?: string;
  additionalNotes?:      string;

  // ── Workflow (mirrors SupportTicket) ─────────────────────────────────────
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  assignedTo?: mongoose.Types.ObjectId;
  resolvedAt?: Date;
  closedAt?:   Date;
  lastActivityBy?: 'workspace' | 'support';
  workspaceLastSeenAt?: Date;
  supportLastSeenAt?: Date;
  isDeleted:   boolean;
  deletedAt?:  Date | null;
  createdAt:   Date;
  updatedAt:   Date;
}

const HireServiceSchema = new Schema<IHireService>(
  {
    workspaceId:    { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdBy:      { type: Schema.Types.ObjectId, required: true, refPath: 'createdByModel' },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], default: 'User' },

    category:    { type: String, required: true, trim: true },
    title:       { type: String, required: true, trim: true },
    description: { type: String, required: true },
    requestType: { type: String, enum: ['New Service', 'Additional Service', 'Consultation', 'Custom'], required: true },
    priority:    { type: String, enum: ['low', 'normal', 'high', 'urgent'], default: 'normal' },
    preferredStartDate:     { type: Date, default: null },
    expectedCompletionDate: { type: Date, default: null },

    contactName:  { type: String, required: true, trim: true },
    companyName:  { type: String, trim: true },
    contactEmail: { type: String, required: true, trim: true },
    contactPhone: { type: String, required: true, trim: true },
    country:      { type: String, trim: true },
    state:        { type: String, trim: true },
    city:         { type: String, trim: true },

    estimatedBudget:  { type: String, trim: true },
    purchaseTimeline: { type: String, trim: true },

    preferredContactMethod: { type: String, enum: ['Email', 'Phone', 'WhatsApp', 'Video Call'], default: 'Email' },
    preferredContactTime:   { type: String, trim: true },
    additionalNotes:        { type: String },

    status:      { type: String, enum: ['open', 'in_progress', 'resolved', 'closed'], default: 'open' },
    assignedTo:  { type: Schema.Types.ObjectId, ref: 'SuperAdmin', default: null },
    lastActivityBy:      { type: String, enum: ['workspace', 'support'], default: 'workspace' },
    workspaceLastSeenAt: { type: Date, default: null },
    supportLastSeenAt:   { type: Date, default: null },
    resolvedAt:  { type: Date, default: null },
    closedAt:    { type: Date, default: null },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

HireServiceSchema.index({ workspaceId: 1, status: 1 });
HireServiceSchema.index({ status: 1, priority: 1 });
HireServiceSchema.index({ workspaceId: 1, isDeleted: 1 });

export default mongoose.model<IHireService>('HireService', HireServiceSchema);