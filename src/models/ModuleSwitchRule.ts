import { Schema, model, Document } from 'mongoose';

/** What is switched off for one plan or one workspace, on top of the platform-wide list (Admin → Global modules). */
export interface IModuleSwitchRule extends Document {
  scope: 'plan' | 'workspace';
  /** Plan code, or the workspace (owner) id. */
  target: string;
  off: string[];
}

const ModuleSwitchRuleSchema = new Schema<IModuleSwitchRule>(
  {
    scope: { type: String, enum: ['plan', 'workspace'], required: true },
    target: { type: String, required: true },
    off: { type: [String], default: [] },
  },
  { timestamps: true },
);
ModuleSwitchRuleSchema.index({ scope: 1, target: 1 }, { unique: true });

export default model<IModuleSwitchRule>('ModuleSwitchRule', ModuleSwitchRuleSchema);
