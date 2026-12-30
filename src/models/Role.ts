import mongoose, { Document, Schema } from 'mongoose';
import { IPermission, PermissionSchema } from './Permission';

export const ACCESS_LEVELS = ['Admin', 'Manager', 'Executive'] as const;
export type AccessLevel = typeof ACCESS_LEVELS[number];

export interface IRole extends Document {
  workspaceId: mongoose.Types.ObjectId; // the workspace owner (User) this role belongs to
  name:        string;
  description: string;
  permissions: IPermission[];
  isDefault:   boolean; // true for the auto-seeded starter roles (still fully editable/deletable)
  accessLevel: AccessLevel; // authority tier: Admin | Manager | Executive

  isDeleted:  boolean;
  deletedAt?: Date | null;
}

const RoleSchema = new Schema<IRole>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name:        { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    permissions: { type: [PermissionSchema], default: [] },
    isDefault:   { type: Boolean, default: false },
    accessLevel: { type: String, enum: ACCESS_LEVELS, required: true, default: 'Executive' },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

// One role name per workspace (case-insensitive) — partial so a deleted
// role's name frees up for reuse.
RoleSchema.index(
  { workspaceId: 1, name: 1 },
  { unique: true, collation: { locale: 'en', strength: 2 }, partialFilterExpression: { isDeleted: false } }
);

export default mongoose.model<IRole>('Role', RoleSchema);
