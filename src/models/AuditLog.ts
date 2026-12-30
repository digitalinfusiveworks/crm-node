// D-31: Audit Log Model
import mongoose from 'mongoose';

const AuditLogSchema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Workspace', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeamMember' }, // null for system actions

  // Action details
  action: {
    type: String,
    enum: [
      'LOGIN',
      'LOGOUT',
      'PASSWORD_CHANGED',
      'PASSWORD_RESET',
      'EMAIL_CHANGED',
      'PHONE_CHANGED',
      'PERMISSION_CHANGED',
      'ROLE_CHANGED',
      'USER_CREATED',
      'USER_DELETED',
      'USER_ACTIVATED',
      'USER_DEACTIVATED',
      'SESSION_REVOKED',
      '2FA_ENABLED',
      '2FA_DISABLED',
      'SETTINGS_CHANGED',
      'DATA_EXPORTED',
      'DATA_IMPORTED',
      'WORKSPACE_CREATED',
      'WORKSPACE_DELETED',
    ],
    required: true,
  },

  // Target resource
  resourceType: { type: String }, // e.g., 'User', 'Team', 'Lead', 'Deal'
  resourceId: { type: mongoose.Schema.Types.ObjectId },

  // Changes made
  changes: {
    before: mongoose.Schema.Types.Mixed, // Previous values
    after: mongoose.Schema.Types.Mixed, // New values
  },

  // Request context
  ipAddress: { type: String },
  userAgent: { type: String },

  // Status
  status: { type: String, enum: ['SUCCESS', 'FAILED'], default: 'SUCCESS' },
  errorMessage: { type: String },

  // Timestamp
  timestamp: { type: Date, default: Date.now },

  // D-32: Encryption flag
  encrypted: { type: Boolean, default: false },
}, { timestamps: false });

// TTL index - keep audit logs for 90 days
AuditLogSchema.index({ timestamp: 1 }, { expireAfterSeconds: 7776000 });

// Quick lookups
AuditLogSchema.index({ workspaceId: 1, userId: 1, timestamp: -1 });
AuditLogSchema.index({ workspaceId: 1, action: 1, timestamp: -1 });
AuditLogSchema.index({ resourceType: 1, resourceId: 1 });

export const AuditLog = mongoose.model('AuditLog', AuditLogSchema);
