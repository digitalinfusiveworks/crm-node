import mongoose, { Document, Schema } from 'mongoose';

/**
 * Append-only audit trail (handover §9, Jira "append-only policy").
 * No update or delete route exists for it, and there is deliberately NO TTL
 * index: the handover forbids expiring audit data without an agreed retention
 * policy. Metadata is redacted before it gets here (services/marketing/auditService.ts).
 */
export interface IMarketingAuditEvent extends Document {
  workspaceId: mongoose.Types.ObjectId;
  actorId?: mongoose.Types.ObjectId | null;
  actorModel?: 'User' | 'TeamMember' | 'System' | null;
  actorName: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  requestId?: string | null;
  metadata: Record<string, any>;
  createdAt: Date;
}
const MarketingAuditEventSchema = new Schema<IMarketingAuditEvent>(
  {
    workspaceId: { type: Schema.Types.ObjectId, required: true },
    actorId: { type: Schema.Types.ObjectId, default: null },
    actorModel: { type: String, enum: ['User', 'TeamMember', 'System', null], default: null },
    actorName: { type: String, default: '' },
    action: { type: String, required: true },
    resourceType: { type: String, required: true },
    resourceId: { type: String, default: null },
    requestId: { type: String, default: null },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
MarketingAuditEventSchema.index({ workspaceId: 1, createdAt: -1 });
MarketingAuditEventSchema.index({ workspaceId: 1, resourceType: 1, resourceId: 1, createdAt: -1 });
MarketingAuditEventSchema.index({ workspaceId: 1, action: 1, createdAt: -1 });

export default mongoose.model<IMarketingAuditEvent>('MarketingAuditEvent', MarketingAuditEventSchema);
