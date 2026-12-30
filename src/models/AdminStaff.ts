import mongoose, { Document, Schema } from 'mongoose';
import bcrypt from 'bcryptjs';
import { PermissionMap } from '../config/adminPermissions';

/**
 * A person the super admin has given a login to the platform admin panel (CRM-Admin),
 * with a limited set of permissions. Separate from SuperAdmin (full access) and from
 * workspace Users/TeamMembers (customers).
 *
 *  type 'staff'  – general team member; sees only the modules they were granted.
 *  type 'author' – content writer; same permission model, but by default can only
 *                  see/edit the blog posts they created (ownPostsOnly) and, when
 *                  blogAuthor is linked, every post they write is bylined to it.
 *
 *  Blog visibility (either type): ownPostsOnly=false → every post; ownPostsOnly=true → their own
 *  posts plus posts bylined to any of visibleAuthors (default: none).
 */
export type AdminStaffType = 'staff' | 'author';

export interface IAdminStaff extends Document {
  name: string;
  email: string;
  password: string;
  type: AdminStaffType;
  permissions: PermissionMap;
  isActive: boolean;
  ownPostsOnly: boolean;
  blogAuthor?: mongoose.Types.ObjectId;
  /** With ownPostsOnly: blog authors whose posts this person may ALSO see/edit (default none). */
  visibleAuthors: mongoose.Types.ObjectId[];
  /** Bumped on password reset/change — invalidates tokens issued before it. */
  tokenVersion: number;
  lastLoginAt?: Date;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;

  comparePassword(candidate: string): Promise<boolean>;
}

const AdminStaffSchema = new Schema<IAdminStaff>(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true, select: false },
    type: { type: String, enum: ['staff', 'author'], default: 'staff', index: true },
    permissions: { type: Schema.Types.Mixed, default: {} },
    isActive: { type: Boolean, default: true, index: true },
    ownPostsOnly: { type: Boolean, default: false },
    blogAuthor: { type: Schema.Types.ObjectId, ref: 'BlogAuthor' },
    visibleAuthors: { type: [{ type: Schema.Types.ObjectId, ref: 'BlogAuthor' }], default: [] },
    tokenVersion: { type: Number, default: 0 },
    lastLoginAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin', required: true },
  },
  { timestamps: true, minimize: false }
);

AdminStaffSchema.pre('save', async function () {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 12);
});

AdminStaffSchema.methods.comparePassword = function (candidate: string): Promise<boolean> {
  return bcrypt.compare(candidate, this.password);
};

export default mongoose.model<IAdminStaff>('AdminStaff', AdminStaffSchema);
