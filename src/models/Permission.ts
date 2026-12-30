import { Schema } from 'mongoose';

// Shared permission shape — used by both Role (fixed template) and
// TeamMember (resolved/effective permissions for that member).

export interface IPermissionActions {
  read:   boolean;
  write:  boolean;
  update: boolean;
  delete: boolean;
}

export interface IPermission {
  module:     string;
  permission: IPermissionActions;
}

export const PermissionActionsSchema = new Schema<IPermissionActions>(
  {
    read:   { type: Boolean, default: false },
    write:  { type: Boolean, default: false },
    update: { type: Boolean, default: false },
    delete: { type: Boolean, default: false },
  },
  { _id: false }
);

export const PermissionSchema = new Schema<IPermission>(
  {
    module:     { type: String, required: true },
    permission: { type: PermissionActionsSchema, required: true },
  },
  { _id: false }
);
