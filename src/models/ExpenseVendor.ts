import mongoose, { Document, Schema } from 'mongoose';

export const EXPENSE_VENDOR_STATUSES = ['Active', 'Inactive'] as const;
export type ExpenseVendorStatus = typeof EXPENSE_VENDOR_STATUSES[number];

export interface IExpenseVendorBankDetails {
  accountName?:   string;
  accountNumber?: string;
  ifsc?:          string;
  bankName?:      string;
  upiId?:         string;
}

const BankDetailsSchema = new Schema<IExpenseVendorBankDetails>(
  {
    accountName:   { type: String, trim: true },
    accountNumber: { type: String, trim: true },
    ifsc:          { type: String, trim: true, uppercase: true },
    bankName:      { type: String, trim: true },
    upiId:         { type: String, trim: true },
  },
  { _id: false }
);

export interface IExpenseVendor extends Document {
  workspaceId: mongoose.Types.ObjectId;

  name:          string;
  vendorCode:    string; // e.g. VEN-000123, auto-assigned, unique per workspace

  contactName?:  string;
  email?:        string;
  phone?:        string;
  address?:      string;

  gstin?:        string;
  taxId?:        string;

  bankDetails:   IExpenseVendorBankDetails;

  category?:     string; // free-text grouping (e.g. "SaaS", "Travel", "Professional Services")
  status:        ExpenseVendorStatus;
  notes?:        string;

  isDeleted:     boolean;
  deletedAt?:    Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const ExpenseVendorSchema = new Schema<IExpenseVendor>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    name:       { type: String, required: true, trim: true },
    vendorCode: { type: String, required: true, trim: true, uppercase: true },

    contactName: { type: String, trim: true },
    email:       { type: String, trim: true, lowercase: true },
    phone:       { type: String, trim: true },
    address:     { type: String, trim: true },

    gstin: { type: String, trim: true, uppercase: true },
    taxId: { type: String, trim: true },

    bankDetails: { type: BankDetailsSchema, default: () => ({}) },

    category: { type: String, trim: true },
    status:   { type: String, enum: EXPENSE_VENDOR_STATUSES, default: 'Active' },
    notes:    { type: String, trim: true },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ExpenseVendorSchema.index(
  { workspaceId: 1, vendorCode: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
ExpenseVendorSchema.index(
  { workspaceId: 1, name: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
ExpenseVendorSchema.index({ workspaceId: 1, status: 1 });
ExpenseVendorSchema.index({ name: 'text', contactName: 'text', email: 'text' });

export default mongoose.model<IExpenseVendor>('ExpenseVendor', ExpenseVendorSchema);
