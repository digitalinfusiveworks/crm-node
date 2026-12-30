import mongoose, { Document, Schema } from 'mongoose';

// Written lazily — only when a user actually opens/marks a notification. This is what
// keeps a broadcast-all send to one Notification document instead of a fan-out write
// per recipient: read state lives here, separately, per (notification, user) pair.
export interface INotificationRead extends Document {
  notificationId: mongoose.Types.ObjectId;
  userId:         mongoose.Types.ObjectId; // works for both User and TeamMember ids
  readAt:         Date;
}

const NotificationReadSchema = new Schema<INotificationRead>(
  {
    notificationId: { type: Schema.Types.ObjectId, ref: 'Notification', required: true },
    userId:         { type: Schema.Types.ObjectId, required: true },
    readAt:         { type: Date, default: () => new Date() },
  },
  { timestamps: false }
);

NotificationReadSchema.index({ notificationId: 1, userId: 1 }, { unique: true });
NotificationReadSchema.index({ userId: 1 });

export default mongoose.model<INotificationRead>('NotificationRead', NotificationReadSchema);
