import mongoose, { Document, Schema } from 'mongoose';

export type OpportunityStatus = 'pending' | 'added' | 'rejected' | 'skipped';
export type OpportunityContentType = 'blog' | 'glossary';

export interface IInternalLinkOpportunity extends Document {
  postId: mongoose.Types.ObjectId; // ref BlogPost, or GlossaryTerm when contentType is 'glossary'
  contentType: OpportunityContentType; // which collection `postId` belongs to — defaults to 'blog' so existing rows keep working unchanged
  ruleId: mongoose.Types.ObjectId; // ref InternalLinkRule
  anchorText: string; // exact matched text, original capitalization preserved
  targetUrl: string;
  contextSnippet: string; // short surrounding text for the review panel, anchor wrapped in <mark>
  status: OpportunityStatus;
  // The exact verbatim slice of post.content this match was found in at scan
  // time (anchor + a little surrounding text). Re-locating this slice in the
  // CURRENT content at Add/Undo time — rather than trusting stored numeric
  // offsets — is what lets us detect "the writer edited this part of the
  // post since the recommendation was generated" (guide § Test 7 / Test 10)
  // without a full document-diffing engine.
  matchSlice: string;
  // Populated only after status becomes "added": matchSlice with the anchor
  // wrapped in an <a>. Undo searches for this exact string.
  linkedSlice?: string;
  resolvedBy?: mongoose.Types.ObjectId; // ref SuperAdmin
  resolvedAt?: Date;
  history: Array<{ action: string; by?: mongoose.Types.ObjectId; at: Date }>;
  createdAt: Date;
  updatedAt: Date;
}

const InternalLinkOpportunitySchema = new Schema<IInternalLinkOpportunity>(
  {
    postId: { type: Schema.Types.ObjectId, required: true, index: true },
    contentType: { type: String, enum: ['blog', 'glossary'], default: 'blog', index: true },
    ruleId: { type: Schema.Types.ObjectId, ref: 'InternalLinkRule', required: true, index: true },
    anchorText: { type: String, required: true },
    targetUrl: { type: String, required: true },
    contextSnippet: { type: String, required: true },
    status: { type: String, enum: ['pending', 'added', 'rejected', 'skipped'], default: 'pending', index: true },
    matchSlice: { type: String, required: true },
    linkedSlice: { type: String },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'SuperAdmin' },
    resolvedAt: { type: Date },
    history: [
      {
        action: { type: String, required: true },
        by: { type: Schema.Types.ObjectId, ref: 'SuperAdmin' },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

InternalLinkOpportunitySchema.index({ postId: 1, ruleId: 1, matchSlice: 1 });

export default mongoose.model<IInternalLinkOpportunity>('InternalLinkOpportunity', InternalLinkOpportunitySchema);

