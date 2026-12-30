import mongoose, { Schema } from 'mongoose';

/**
 * Who is using a workspace right now, for workspaces whose trial or plan has ended: only ONE person may be signed in at a time until a
 * plan is bought. One row per workspace; holderId is "o:<ownerId>" or "m:<memberId>"; seenAt is refreshed on every request.
 */
const WorkspaceSessionSchema = new Schema({
  workspaceId: { type: String, required: true, unique: true, index: true },
  holderId: { type: String, required: true },
  seenAt: { type: Date, required: true },
}, { timestamps: false });

export default mongoose.models.WorkspaceSession || mongoose.model('WorkspaceSession', WorkspaceSessionSchema);
