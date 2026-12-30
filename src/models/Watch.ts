import mongoose, { Document, Schema } from "mongoose";

// Lets any workspace user opt into activity notifications on a specific record —
// e.g. an owner "follows" one deal they care about without receiving every
// notification workspace-wide by default. See notificationService.resolveRecipients,
// which unions the rule-based recipient(s) for an event with this record's watchers.
export type WatchModule =
  | "lead"
  | "deal"
  | "supportTicket"
  | "hireService"
  | "leaveRequest"
  | "attendanceCorrection"
  | "form"
  | "appointmentForm"
  | "wfhRequest"
  | "project"
  | "task"
  | "popupForm"
  | "todo";

export interface IWatch extends Document {
  workspaceId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId; // User or TeamMember id
  module: WatchModule;
  entityId: mongoose.Types.ObjectId;
  createdAt: Date;
}

const WatchSchema = new Schema<IWatch>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    module: {
      type: String,
      enum: [
        "lead",
        "deal",
        "supportTicket",
        "hireService",
        "leaveRequest",
        "attendanceCorrection",
        "form",
        "appointmentForm",
        "wfhRequest",
        "project",
        "task",
        "popupForm",
        "todo",
      ],
      required: true,
    },
    entityId: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// One watch row per user per record; also the primary lookup used to resolve watchers for an event.
WatchSchema.index({ module: 1, entityId: 1, userId: 1 }, { unique: true });
WatchSchema.index({ userId: 1, module: 1 });

export default mongoose.model<IWatch>("Watch", WatchSchema);
