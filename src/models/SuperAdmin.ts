import mongoose, { Document, Schema } from 'mongoose';
import bcrypt from 'bcryptjs';

// Platform-level admin (the SaaS owner / support staff), distinct from a
// workspace User (a customer account). Super admins are the "other side"
// of the support ticket conversation and can see tickets across every
// workspace. There is no public signup for this — accounts are seeded
// from env vars (see seedSuperAdmin) or created manually.
export interface ISuperAdmin extends Document {
  name: string;
  email: string;
  password: string;
  isActive: boolean;

  comparePassword(candidate: string): Promise<boolean>;
}

const SuperAdminSchema = new Schema<ISuperAdmin>(
  {
    name:     { type: String, required: true, trim: true },
    email:    { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true, minlength: 8 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

SuperAdminSchema.pre('save', async function () {
  if (!this.isModified('password')) return;
  this.password = await bcrypt.hash(this.password, 12);
});

SuperAdminSchema.methods.comparePassword = function (candidate: string): Promise<boolean> {
  return bcrypt.compare(candidate, this.password);
};

export default mongoose.model<ISuperAdmin>('SuperAdmin', SuperAdminSchema);
