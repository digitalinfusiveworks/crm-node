import mongoose, { Document, Schema } from 'mongoose';

/**
 * A named group of employees inside a workspace (e.g. "Sales North", "Payroll
 * squad"). Separate from Department: an employee has ONE department but can
 * belong to MANY teams, and a team can cut across departments.
 *
 * NOTE: unrelated to the `Team`/`TeamMember` module — that one is the list of
 * invited workspace users. Members here are TeamMember ids (i.e. employees).
 */
export interface IEmployeeTeam extends Document {
  workspaceId: mongoose.Types.ObjectId; // the workspace owner (User) this belongs to
  name:        string;
  description: string;
  members:     mongoose.Types.ObjectId[]; // ref TeamMember

  createdBy?:      mongoose.Types.ObjectId;
  createdByModel?: 'User' | 'TeamMember';

  isDeleted:  boolean;
  deletedAt?: Date | null;
}

const EmployeeTeamSchema = new Schema<IEmployeeTeam>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, default: '', trim: true, maxlength: 500 },
    members:     [{ type: Schema.Types.ObjectId, ref: 'TeamMember' }],

    createdBy:      { type: Schema.Types.ObjectId },
    createdByModel: { type: String, enum: ['User', 'TeamMember'] },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// One team name per workspace (case-insensitive); partial so a deleted team's
// name frees up for reuse. Mirrors Department's index.
EmployeeTeamSchema.index(
  { workspaceId: 1, name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 }, partialFilterExpression: { isDeleted: false } }
);
// "which teams is this employee in?" (directory column + team filter)
EmployeeTeamSchema.index({ workspaceId: 1, members: 1 });

export default mongoose.model<IEmployeeTeam>('EmployeeTeam', EmployeeTeamSchema);
