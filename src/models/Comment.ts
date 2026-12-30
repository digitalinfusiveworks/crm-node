import mongoose, { Document, Schema } from 'mongoose';

/**
 * ONE polymorphic comment model, keyed by (module, entityId).
 *
 * The codebase already had three separate comment implementations
 * (SupportTicketComment, Client.comments[], HireServiceComment). This is
 * deliberately NOT a fourth one-off: Tasks and Projects use it now, and the
 * older three get retro-fitted later as separate, low-risk work.
 */
export const COMMENT_MODULES = ['task', 'project', 'lead', 'deal', 'client', 'supportTicket'] as const;
export type CommentModule = typeof COMMENT_MODULES[number];

export interface IMention {
  userId:    mongoose.Types.ObjectId;
  userModel: 'User' | 'TeamMember';
}

const MentionSchema = new Schema<IMention>(
  {
    userId:    { type: Schema.Types.ObjectId, refPath: 'mentions.userModel', required: true },
    userModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { _id: false }
);

export interface IReaction {
  emoji:      string;
  userId:     mongoose.Types.ObjectId;
  userModel:  'User' | 'TeamMember';
}

const ReactionSchema = new Schema<IReaction>(
  {
    emoji:     { type: String, required: true },
    userId:    { type: Schema.Types.ObjectId, required: true },
    userModel: { type: String, enum: ['User', 'TeamMember'], required: true },
  },
  { _id: false }
);

export interface IComment extends Document {
  workspaceId: mongoose.Types.ObjectId;
  module:      CommentModule;
  entityId:    mongoose.Types.ObjectId;
  /** Denormalised so a project's whole comment stream is one indexed query. */
  projectId?:  mongoose.Types.ObjectId | null;

  authorId:    mongoose.Types.ObjectId;
  authorModel: 'User' | 'TeamMember';

  /** Markdown, with mention markup @[Name](TeamMember:66f…). */
  body: string;
  /**
   * Re-parsed and re-validated SERVER-SIDE from `body` on every write. The
   * client's array is never trusted — otherwise a crafted request notifies
   * anyone in any workspace.
   */
  mentions: IMention[];

  /** One level of threading, not infinite. */
  parentCommentId?: mongoose.Types.ObjectId | null;

  attachments: mongoose.Types.ObjectId[];
  reactions:   IReaction[];

  editedAt?:  Date | null;
  isDeleted:  boolean;
  deletedAt?: Date | null;

  createdAt: Date;
  updatedAt: Date;
}

const CommentSchema = new Schema<IComment>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    module:      { type: String, enum: COMMENT_MODULES, required: true },
    entityId:    { type: Schema.Types.ObjectId, required: true },
    projectId:   { type: Schema.Types.ObjectId, ref: 'Project', default: null },

    authorId:    { type: Schema.Types.ObjectId, refPath: 'authorModel', required: true },
    authorModel: { type: String, enum: ['User', 'TeamMember'], required: true },

    // A comment may be media only (a screenshot or video with no words), so the text is
    // required only when nothing is attached.
    body:     { type: String, trim: true, default: '', required: function (this: any) { return !(this.attachments && this.attachments.length); } },
    mentions: { type: [MentionSchema], default: [] },

    parentCommentId: { type: Schema.Types.ObjectId, ref: 'Comment', default: null },

    attachments: { type: [Schema.Types.ObjectId], ref: 'FileAsset', default: [] },
    reactions:   { type: [ReactionSchema], default: [] },

    editedAt:  { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date,    default: null  },
  },
  { timestamps: true }
);

CommentSchema.index({ module: 1, entityId: 1, createdAt: 1 });
CommentSchema.index({ workspaceId: 1, projectId: 1, createdAt: -1 });
CommentSchema.index({ workspaceId: 1, 'mentions.userId': 1, createdAt: -1 });
CommentSchema.index({ parentCommentId: 1 });

export default mongoose.model<IComment>('Comment', CommentSchema);
