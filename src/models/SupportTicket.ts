import mongoose, { Document, Schema } from 'mongoose';

// A support ticket is raised by a workspace owner and worked by the platform
// super admin. workspaceId identifies which customer workspace it belongs to;
// createdBy is always the owner (User) who filed it.
export interface ISupportTicket extends Document {
  workspaceId:    mongoose.Types.ObjectId;
  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
  subject:     string;
  description: string;
  category:    string;
  priority:    'low' | 'medium' | 'high' | 'urgent';
  status:      'open' | 'in_progress' | 'resolved' | 'closed';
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
const SupportTicketSchema = new Schema<ISupportTicket>(
  {
    workspaceId:    { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdBy:      { type: Schema.Types.ObjectId, required: true, refPath: 'createdByModel' },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], default: 'User' },
    subject:     { type: String, required: true, trim: true },
    description: { type: String, required: true },
    category:    { type: String, required: true, trim: true },
    priority:    { type: String, enum: ['low', 'medium', 'high', 'urgent'], default: 'medium' },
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

SupportTicketSchema.index({ workspaceId: 1, status: 1 });
SupportTicketSchema.index({ status: 1, priority: 1 });
SupportTicketSchema.index({ workspaceId: 1, isDeleted: 1 });

export default mongoose.model<ISupportTicket>('SupportTicket', SupportTicketSchema);
