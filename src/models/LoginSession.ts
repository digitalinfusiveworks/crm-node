// D-29: IP Address Tracking - LoginSession Model
import mongoose from 'mongoose';

const LoginSessionSchema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeamMember', required: true },

  // D-29: Session tracking
  ipAddress: { type: String, required: true }, // IP address of login
  userAgent: { type: String }, // Browser/device info
  deviceName: { type: String }, // User-friendly device name
  deviceFingerprint: { type: String }, // Unique device hash

  // Session lifecycle
  loginAt: { type: Date, default: Date.now },
  lastActivityAt: { type: Date, default: Date.now },
  expiresAt: { type: Date }, // Session expiry (D-28)

  // Session status
  isActive: { type: Boolean, default: true },
  revokedAt: { type: Date }, // When user revoked this session

  // D-32: Encryption flag
  encrypted: { type: Boolean, default: false },
}, { timestamps: true });

// TTL index for automatic cleanup
LoginSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// Index for fast lookups
LoginSessionSchema.index({ workspaceId: 1, userId: 1, isActive: 1 });
LoginSessionSchema.index({ deviceFingerprint: 1 });

export const LoginSession = mongoose.model('LoginSession', LoginSessionSchema);
