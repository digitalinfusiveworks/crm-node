// D-30: Two-Factor Authentication Model
import mongoose from 'mongoose';

const TwoFactorSchema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeamMember', required: true },

  // TOTP Secret (encrypted)
  secret: { type: String, required: true, select: false }, // Base32-encoded TOTP secret

  // Status
  isEnabled: { type: Boolean, default: false }, // Is 2FA enabled for this user
  enabledAt: { type: Date }, // When 2FA was enabled

  // Backup codes (for recovery)
  backupCodes: { type: [String], select: false }, // Hashed backup codes
  usedBackupCodes: { type: [String], default: [] }, // Codes already used

  // Recovery info
  lastVerifiedAt: { type: Date }, // Last time TOTP was verified
  failedAttempts: { type: Number, default: 0 }, // Failed 2FA attempts

  // D-27: Linked to password policy
  requiresSetup: { type: Boolean, default: true }, // User must setup 2FA
}, { timestamps: true });

// Index for fast lookups
TwoFactorSchema.index({ workspaceId: 1, userId: 1 });
TwoFactorSchema.index({ isEnabled: 1 });

export const TwoFactor = mongoose.model('TwoFactor', TwoFactorSchema);
