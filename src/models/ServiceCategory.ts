import mongoose, { Document, Schema } from 'mongoose';

/**
 * A category grouping CatalogService entries (Service Catalog module).
 *
 * Distinct from the existing lightweight `Service` model (models/Service.ts,
 * the Client-Directory "Service" picklist) — this is the richer catalog used
 * by the Quote-to-Cash workflow: Client Directory → Service Catalog →
 * Quotation → E-Signature → Invoice → Payment. See CatalogService.ts.
 */
export const SERVICE_CATEGORY_STATUSES = ['Active', 'Inactive'] as const;
export type ServiceCategoryStatus = typeof SERVICE_CATEGORY_STATUSES[number];

export interface IServiceCategory extends Document {
  workspaceId:  mongoose.Types.ObjectId;
  name:         string;
  description?: string;
  status:       ServiceCategoryStatus;
  displayOrder: number;
  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const ServiceCategorySchema = new Schema<IServiceCategory>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name:        { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    status:      { type: String, enum: SERVICE_CATEGORY_STATUSES, default: 'Active' },
    displayOrder: { type: Number, default: 0 },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

// One category name per workspace (case-sensitive on the raw field is fine —
// controller normalizes for the duplicate check, mirroring Client's pattern).
ServiceCategorySchema.index({ workspaceId: 1, name: 1 }, { unique: true });
ServiceCategorySchema.index({ workspaceId: 1, status: 1 });
ServiceCategorySchema.index({ workspaceId: 1, displayOrder: 1 });

export default mongoose.model<IServiceCategory>('ServiceCategory', ServiceCategorySchema);