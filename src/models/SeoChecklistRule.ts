import mongoose, { Document, Schema } from 'mongoose';
import { CATEGORIES, CHECK_METHODS, SEVERITIES, PAGE_TYPES, Category, CheckMethod, Severity } from '../services/seo/constants';

export interface ISeoChecklistRule extends Document {
  templateId: mongoose.Types.ObjectId;
  ruleKey: string;
  name: string;
  category: Category;
  description: string;
  checkMethod: CheckMethod;
  severity: Severity;
  weight: number;
  /** Page types the rule applies to; empty = all. Anything else is recorded as Not Applicable, with a reason. */
  applicabilityConditions: string[];
  /** Thresholds the built-in evaluator reads (e.g. { min: 30, max: 60 }), or the selector for a custom check. */
  evaluationConfiguration: Record<string, any>;
  expectedValue: string;
  recommendedFixTemplate: string;
  /** Set when another rule already covers the same fact (the issue is raised once, on the primary rule; the score counts it once). */
  aliasOf?: string | null;
  isEnabled: boolean;
  isCustom: boolean;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const SeoChecklistRuleSchema = new Schema<ISeoChecklistRule>(
  {
    templateId: { type: Schema.Types.ObjectId, ref: 'SeoChecklistTemplate', required: true, index: true },
    ruleKey: { type: String, required: true, trim: true, maxlength: 80 },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    category: { type: String, enum: CATEGORIES, required: true },
    description: { type: String, default: '', maxlength: 2000 },
    checkMethod: { type: String, enum: CHECK_METHODS, default: 'automated' },
    severity: { type: String, enum: SEVERITIES, default: 'medium' },
    weight: { type: Number, default: 2, min: 0, max: 20 },
    applicabilityConditions: { type: [{ type: String, enum: PAGE_TYPES }], default: [] },
    evaluationConfiguration: { type: Schema.Types.Mixed, default: {} },
    expectedValue: { type: String, default: '', maxlength: 500 },
    recommendedFixTemplate: { type: String, default: '', maxlength: 2000 },
    aliasOf: { type: String, default: null },
    isEnabled: { type: Boolean, default: true },
    isCustom: { type: Boolean, default: false },
    version: { type: Number, default: 1 },
  },
  { timestamps: true, minimize: false }
);
SeoChecklistRuleSchema.index({ templateId: 1, ruleKey: 1 }, { unique: true });

export default mongoose.model<ISeoChecklistRule>('SeoChecklistRule', SeoChecklistRuleSchema);
