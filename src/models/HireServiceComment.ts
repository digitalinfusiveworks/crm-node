import mongoose, { Document, Schema } from 'mongoose';

// A comment on a Hire Services request. authorType/authorModel distinguish
// whether it was posted by the workspace owner (User)/member (TeamMember) or
// the platform super admin (SuperAdmin) — both sides of the conversation can
// comment. Mirrors SupportTicketComment.
export interface IHireServiceComment extends Document {
  requestId:   mongoose.Types.ObjectId;
  authorType:  'owner' | 'member' | 'superadmin';
  authorModel: 'User' | 'TeamMember' | 'SuperAdmin' | 'AdminStaff';
  authorId:    mongoose.Types.ObjectId;
  message:     string;
  editedAt?:   Date;
  isDeleted:   boolean;
  deletedAt?:  Date | null;
  createdAt:   Date;
  updatedAt:   Date;
}

const HireServiceCommentSchema = new Schema<IHireServiceComment>(
  {
    requestId:   { type: Schema.Types.ObjectId, ref: 'HireService', required: true },
    authorType:  { type: String, enum: ['owner', 'member', 'superadmin'], required: true },
    authorModel: { type: String, enum: ['User', 'TeamMember', 'SuperAdmin', 'AdminStaff'], required: true },
    authorId:    { type: Schema.Types.ObjectId, required: true, refPath: 'authorModel' },
    message:     { type: String, required: true, trim: true },
    editedAt:    { type: Date, default: null },
    isDeleted:   { type: Boolean, default: false },
    deletedAt:   { type: Date,    default: null  },
  },
  { timestamps: true }
);

HireServiceCommentSchema.index({ requestId: 1, createdAt: 1 });

export default mongoose.model<IHireServiceComment>('HireServiceComment', HireServiceCommentSchema);
