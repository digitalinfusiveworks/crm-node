import { model, Schema } from 'mongoose';

const oid = Schema.Types.ObjectId;
const bookingPage = new Schema({
  workspaceId: { type: oid, required: true },
  hostUserId: { type: oid, required: true },
  meetingTypeId: { type: oid, required: true },
  name: { type: String, required: true },
  slug: { type: String, required: true },
  description: { type: String, default: '' },
  confirmationMessage: { type: String, default: '' },
  questions: { type: [new Schema({ label: String, required: Boolean }, { _id: false })], default: [] },
  status: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
  minimumNoticeMinutes: { type: Number, default: 120 },
  bookingWindowDays: { type: Number, default: 60 },
  changeCutoffMinutes: { type: Number, default: 120 },
  location: { type: new Schema({ type: String, phoneNumber: String, physicalAddress: String, customUrl: String }, { _id: false }), required: true },
}, { timestamps: true });
bookingPage.index({ workspaceId: 1, slug: 1 }, { unique: true });
export const BookingPage = model('MeetingBookingPage', bookingPage);

const hold = new Schema({
  workspaceId: { type: oid, required: true },
  pageId: { type: oid, required: true },
  hostUserId: { type: oid, required: true },
  startAt: { type: Date, required: true },
  endAt: { type: Date, required: true },
  busyFrom: { type: Date, required: true },
  busyTo: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  tokenHash: { type: String, required: true },
});
hold.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
hold.index({ tokenHash: 1 }, { unique: true });
hold.index({ workspaceId: 1, hostUserId: 1, busyFrom: 1 });
export const BookingHold = model('MeetingBookingHold', hold);
export const bookingPagesEnabled = () => process.env.MEETINGS_BOOKING_PAGES_ENABLED === 'true';
