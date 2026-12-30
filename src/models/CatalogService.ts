import mongoose, { Document, Schema } from 'mongoose';

/**
 * Service Catalog item — a sellable service/product that can be added to
 * Quotations and Invoices (Cubigent Quote-to-Cash: Client Directory →
 * Service Catalog → Quotation → E-Signature → Invoice → Payment).
 *
 * Not the same model as the existing `Service` picklist (models/Service.ts)
 * used by Client.serviceIds — that one stays as-is. This is the richer
 * catalog entity from the Quotation/Invoicing spec (SKU, cost/base price,
 * tax, discount, duration, pricing history).
 *
 * IMPORTANT — never hard-delete a service that's referenced by a quotation
 * or invoice (see spec §18 Data Integrity Rules). Deactivating sets status
 * to 'Inactive'; 'Archived' is for services no longer selectable anywhere
 * but still resolvable by historical documents. Quotation/Invoice line
 * items must always snapshot name/price/tax/description at creation time
 * rather than re-reading this document later.
 */
export const CATALOG_SERVICE_STATUSES = ['Active', 'Inactive', 'Archived'] as const;
export type CatalogServiceStatus = typeof CATALOG_SERVICE_STATUSES[number];

export const DISCOUNT_TYPES = ['percentage', 'amount'] as const;
export type DiscountType = typeof DISCOUNT_TYPES[number];

export interface IPriceHistoryEntry {
  basePrice:      number;
  costPrice?:     number;
  changedAt:      Date;
  changedBy:      mongoose.Types.ObjectId;
  changedByModel: 'User' | 'TeamMember';
}

const PriceHistorySchema = new Schema<IPriceHistoryEntry>(
  {
    basePrice:      { type: Number, required: true, min: 0 },
    costPrice:      { type: Number, min: 0 },
    changedAt:      { type: Date, default: () => new Date() },
    changedBy:      { type: Schema.Types.ObjectId, refPath: 'changedByModel', required: true },
    changedByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { _id: false }
);

export interface ICatalogService extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name:        string;
  sku?:        string;
  categoryId:  mongoose.Types.ObjectId;
  description?: string;

  unit:        string; // e.g. "Hour", "Month", "Project", "Item"

  costPrice?:  number;
  basePrice:   number;

  taxRatePercent: number;   // 0 = no tax
  taxCategoryId?: mongoose.Types.ObjectId; // optional TaxCategory for the tax engine
  discountType:   DiscountType;
  discountValue:  number;   // interpreted per discountType

  duration?:   string;

  status:      CatalogServiceStatus;
  internalNotes?: string;

  priceHistory: IPriceHistoryEntry[];

  createdBy:      mongoose.Types.ObjectId;
  createdByModel: 'User' | 'TeamMember';
}

const CatalogServiceSchema = new Schema<ICatalogService>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name:        { type: String, required: true, trim: true },
    sku:         { type: String, trim: true, uppercase: true },
    categoryId:  { type: Schema.Types.ObjectId, ref: 'ServiceCategory', required: true },
    description: { type: String, trim: true },

    unit:        { type: String, required: true, trim: true },

    costPrice:   { type: Number, min: 0 },
    basePrice:   { type: Number, required: true, min: 0 },

    taxRatePercent: { type: Number, default: 0, min: 0, max: 100 },
    taxCategoryId:  { type: Schema.Types.ObjectId, ref: 'TaxCategory' },
    discountType:   { type: String, enum: DISCOUNT_TYPES, default: 'percentage' },
    discountValue:  { type: Number, default: 0, min: 0 },

    duration:    { type: String, trim: true },

    status:        { type: String, enum: CATALOG_SERVICE_STATUSES, default: 'Active' },
    internalNotes: { type: String, trim: true },

    priceHistory: { type: [PriceHistorySchema], default: [] },

    createdBy:      { type: Schema.Types.ObjectId, refPath: 'createdByModel', required: true },
    createdByModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { timestamps: true }
);

// SKU unique per workspace, but only when set (many services may have no SKU).
CatalogServiceSchema.index(
  { workspaceId: 1, sku: 1 },
  { unique: true, partialFilterExpression: { sku: { $type: 'string' } } }
);

CatalogServiceSchema.index({ workspaceId: 1, categoryId: 1 });
CatalogServiceSchema.index({ workspaceId: 1, status: 1 });
CatalogServiceSchema.index({ workspaceId: 1, basePrice: 1 });
CatalogServiceSchema.index({ workspaceId: 1, createdAt: -1 });
CatalogServiceSchema.index({ name: 'text', sku: 'text', description: 'text' });

export default mongoose.model<ICatalogService>('CatalogService', CatalogServiceSchema);