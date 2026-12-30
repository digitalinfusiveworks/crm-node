import mongoose, { Document, Schema } from 'mongoose';

/**
 * Expense Category — configurable, hierarchical (self-referencing via
 * parentId) rather than two separate Category/SubCategory collections.
 * A top-level category has parentId: null; a subcategory sets parentId to
 * its parent's _id. Two levels are enforced at the app layer (see
 * controllers/expenseCategories.ts) even though the schema itself would
 * allow deeper nesting — matches the handover doc's two-level examples
 * (Travel → Flight/Hotel/Taxi/...).
 */

export interface IExpenseCategory extends Document {
  workspaceId: mongoose.Types.ObjectId;
  name:        string;
  parentId?:   mongoose.Types.ObjectId | null;
  description?: string;
  isActive:    boolean;
  isDeleted:   boolean;
  deletedAt?:  Date | null;
  createdAt:   Date;
  updatedAt:   Date;
}

const ExpenseCategorySchema = new Schema<IExpenseCategory>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true },
    parentId:    { type: Schema.Types.ObjectId, ref: 'ExpenseCategory', default: null },
    description: { type: String, trim: true },
    isActive:    { type: Boolean, default: true },
    isDeleted:   { type: Boolean, default: false },
    deletedAt:   { type: Date, default: null },
  },
  { timestamps: true }
);

// One active category/subcategory of a given name under the same parent, per workspace.
ExpenseCategorySchema.index(
  { workspaceId: 1, parentId: 1, name: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
ExpenseCategorySchema.index({ workspaceId: 1, isDeleted: 1, isActive: 1 });

export default mongoose.model<IExpenseCategory>('ExpenseCategory', ExpenseCategorySchema);
