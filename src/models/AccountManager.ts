import mongoose, { Document, Schema } from 'mongoose';

// A platform-side staff member (not a User/TeamMember — this is KeywordsFly's
// own staff, created by a SuperAdmin) who can be assigned as the dedicated
// point of contact for one or more workspaces. `description` is deliberately
// required — it's the copy shown verbatim in the "meet your account manager"
// introduction popup on the workspace owner/team's first login after
// assignment (see User.accountManagerId + notificationService usage in
// controllers/accountManager.ts).
export interface IAccountManager extends Document {
  name: string;
  designation: string;      // e.g. "Senior Account Manager"
  email?: string;
  phone?: string;
  description: string;      // shown to the assigned workspace's users
  avatarKey?: string | null; 
  status: 'active' | 'inactive';
  createdBy: mongoose.Types.ObjectId; // SuperAdmin
  createdAt: Date;
  updatedAt: Date;
}

const AccountManagerSchema = new Schema<IAccountManager>(
  {
    name:        { type: String, required: true, trim: true },
    designation: { type: String, required: true, trim: true, default: 'Account Manager' },
    email:       { type: String, trim: true, lowercase: true },
    phone:       { type: String, trim: true },
    avatarKey:   { type: String, default: null },
    description: { type: String, required: true, trim: true },
    status:      { type: String, enum: ['active', 'inactive'], default: 'active' },
    createdBy:   { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
  },
  { timestamps: true }
);

export default mongoose.model<IAccountManager>('AccountManager', AccountManagerSchema);