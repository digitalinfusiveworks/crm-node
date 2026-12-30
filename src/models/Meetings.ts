import { Schema, model, Types } from 'mongoose';

// Meetings module (standalone — not built on the Appointments collections).
// Tenancy is `workspaceId` (owner User id), like every other module.
// All instants are stored in UTC; `timezone` is an IANA zone used only for display/recurrence rules.
const oid = Schema.Types.ObjectId;

export const MEETING_STATUSES = ['scheduled', 'confirmed', 'completed', 'cancelled', 'no_show'] as const;
export const OPEN_STATUSES: any[] = ['scheduled', 'confirmed'];
export const LOCATION_TYPES = ['google_meet', 'phone', 'in_person', 'custom_link'] as const;

const location = new Schema({
  type: { type: String, enum: LOCATION_TYPES, default: 'google_meet' },
  provider: { type: String, default: null },
  joinUrl: { type: String, default: null },
  phoneNumber: { type: String, default: null },
  physicalAddress: { type: String, default: null },
  customUrl: { type: String, default: null },
}, { _id: false });

const invitee = new Schema({
  name: { type: String, default: '' },
  email: { type: String, required: true, lowercase: true, trim: true },
  responseStatus: { type: String, enum: ['needs_action', 'accepted', 'declined', 'tentative'], default: 'needs_action' },
  // The link token is HMAC(meetingId,email) so it can be re-derived for emails; only its sha256 is stored.
  inviteTokenHash: { type: String, required: true },
}, { _id: false });

const calendar = new Schema({
  busy:Boolean,googleHash:String, googleWriteHash:String, conflict:Boolean, etag:String, iCalUID:String, accountEmail:String, allDay:Boolean,startDate:String,endDate:String, readOnly:Boolean,
  recurringEventId:String, originalStart:Schema.Types.Mixed, googleUpdatedAt:Date,
  previousEventId:String, previousCalendarId:String, googleCancelled:Boolean, googlePreviousStatus:{type:String,enum:['scheduled','confirmed']}, remoteDeleted:Boolean,

  provider: { type: String, default: 'google' },
  connectionId: { type: oid, default: null },
  invitedEmails: { type: [String], default: undefined },
  calendarId: { type: String, default: null },
  eventId: { type: String, default: null },
  syncStatus: { type: String, enum: ['not_applicable', 'pending', 'synced', 'failed', 'disconnected'], default: 'not_applicable' },
  lastSyncedAt: { type: Date, default: null },
  lastError: { type: String, default: null },
}, { _id: false });

const memberCalendarSync = new Schema({
  ownerUserId: { type: oid, required: true }, ownerName: { type: String, default: '' },
  connectionId: { type: oid, default: null }, accountEmail: { type: String, default: null },
  syncMode: { type: String, enum: ['copy', 'invitation'], default: 'copy' },
  iCalUID: { type: String, default: null },
  writeHash: String,
  calendarId: { type: String, default: null }, eventId: { type: String, default: null }, etag: { type: String, default: null },
  syncStatus: { type: String, enum: ['pending', 'synced', 'failed', 'unavailable', 'removed'], default: 'pending' },
  lastSyncedAt: { type: Date, default: null }, lastError: { type: String, default: null },
}, { _id: false });

const meeting = new Schema({
  workspaceId: { type: oid, required: true },
  title: { type: String, required: true, trim: true, maxlength: 160 },
  description: { type: String, default: '' },
  meetingTypeId: { type: oid, default: null },
  hostUserId: { type: oid, required: true },
  internalParticipantUserIds: { type: [oid], default: [] },
  externalInvitees: { type: [invitee], default: [] },
  startAt: { type: Date, required: true },
  endAt: { type: Date, required: true },
  timezone: { type: String, required: true },
  inviteeTimezone: { type: String, default: null },
  status: { type: String, enum: MEETING_STATUSES, default: 'scheduled' },
  location: { type: location, default: () => ({}) },
  source: { type: new Schema({ module: String, recordType: String, recordId: String, label: String }, { _id: false }), default: null },
  calendar: { type: calendar, default: () => ({}) },
  memberCalendarSyncs: { type: [memberCalendarSync], default: [] },
  reminders: { type: [new Schema({ channel: { type: String, default: 'email' }, minutesBefore: Number, sentAt: Date, claimedAt: Date }, { _id: false })], default: [] },
  googleEventKey:{type:String,default:undefined},
  origin: { type: String, enum: ['internal', 'booking_page','google'], default: 'internal' },
  bookingHoldHash: { type: String, default: undefined },
  bookingPageId: { type: oid, default: null },
  bookingToken: { type: String, default: null },       // sha256 of the public token
  bookingAnswers: { type: Schema.Types.Mixed, default: undefined },
  // Index key for conflict prevention (UTC 5-minute slots, per person). See services/meetingsEngine.
  cancelledAt: Date, cancelReason: String, completedAt: Date,
  outcomeNote: { type: String, default: '' }, outcomeAt: Date, outcomeBy: { type: oid, default: null },
  createdBy: { type: oid, required: true }, updatedBy: { type: oid },
  version: { type: Number, default: 0 },
}, { timestamps: true });
meeting.index({ workspaceId: 1, startAt: 1 });
meeting.index({ workspaceId: 1, hostUserId: 1, startAt: 1 });
meeting.index({ workspaceId: 1, internalParticipantUserIds: 1, startAt: 1 });
meeting.index({ workspaceId: 1, status: 1, startAt: 1 });
meeting.index({ workspaceId: 1, meetingTypeId: 1 });
meeting.index({ workspaceId: 1, 'source.module': 1, 'source.recordId': 1 });
meeting.index({ bookingToken: 1 }, { sparse: true });
meeting.index({ bookingHoldHash: 1 }, { unique: true, partialFilterExpression: { bookingHoldHash: { $type: 'string' } } });
meeting.index({ 'externalInvitees.inviteTokenHash': 1 }, { sparse: true });
meeting.index({ status: 1, startAt: 1 });
meeting.index({googleEventKey:1},{unique:true,partialFilterExpression:{googleEventKey:{$type:'string'}}});
export const Meeting = model('Meeting', meeting);

// Personal preferences are scoped to one person and workspace, independently of
// availability profiles and shared meeting templates. Zero explicitly disables a gap.
const userSettings = new Schema({
  workspaceId: { type: oid, required: true },
  userId: { type: oid, required: true },
  bufferMinutes: { type: Number, required: true, min: 0, max: 1440, validate: Number.isInteger },
}, { timestamps: true });
userSettings.index({ workspaceId: 1, userId: 1 }, { unique: true });
export const MeetingUserSettings = model('MeetingUserSettings', userSettings);

const meetingType = new Schema({
  workspaceId: { type: oid, required: true },
  name: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
  durationMinutes: { type: Number, required: true, min: 5, max: 480 },
  bufferBeforeMinutes: { type: Number, default: 0, min: 0 },
  bufferAfterMinutes: { type: Number, default: 0, min: 0 },
  defaultLocationType: { type: String, enum: LOCATION_TYPES, default: 'google_meet' },
  defaultAgenda: { type: String, default: '' },
  defaultReminderMinutes: { type: [Number], default: [] },
  isActive: { type: Boolean, default: true },
  color: { type: String, default: '#6d54f4' },
}, { timestamps: true });
meetingType.index({ workspaceId: 1, isActive: 1, name: 1 });
export const MeetingType = model('MeetingType', meetingType);

const window_ = new Schema({ start: String, end: String }, { _id: false });
const availability = new Schema({
  workspaceId: { type: oid, required: true },
  userId: { type: oid, required: true },
  name: { type: String, default: 'Default availability' },
  timezone: { type: String, default: 'Asia/Kolkata' },
  weeklyRules: { type: [new Schema({ dayOfWeek: { type: Number, min: 1, max: 7 }, windows: [window_] }, { _id: false })], default: [] },
  dateOverrides: { type: [new Schema({ date: String, isUnavailable: Boolean, windows: [window_], reason: String })], default: [] },
  minimumNoticeMinutes: { type: Number, default: 120 },
  bookingWindowDays: { type: Number, default: 60 },
  bufferBeforeMinutes: { type: Number, default: 0 },
  bufferAfterMinutes: { type: Number, default: 0 },
  maxMeetingsPerDay: { type: Number, default: null },
  isDefault: { type: Boolean, default: true },
}, { timestamps: true });
availability.index({ workspaceId: 1, userId: 1, isDefault: -1 });
export const AvailabilityProfile = model('AvailabilityProfile', availability);

// Tokens are AES-256-GCM encrypted (utils/encryption) and are NEVER returned by any API.
const connection = new Schema({
  workspaceId: { type: oid, required: true },
  userId: { type: oid, required: true },
  provider: { type: String, default: 'google' },
  status: { type: String, enum: ['not_connected', 'connected', 'error'], default: 'not_connected' },
  providerAccountEmail: String,
  accessTokenEnc: String, refreshTokenEnc: String, tokenExpiresAt: Date,
  selectedCalendarId: { type: String, default: 'primary' },
  useFreeBusy: { type: Boolean, default: true },
  lastSyncAt: Date, lastError: String, lastPulledAt:Date, lastPullError:String,
}, { timestamps: true });
connection.index({ workspaceId: 1, userId: 1, provider: 1 }, { unique: true });
export const CalendarConnection = model('CalendarConnection', connection);

const activity = new Schema({
  workspaceId: { type: oid, required: true },
  meetingId: { type: oid, required: true },
  actorUserId: { type: oid, default: null },
  actorName: String,
  action: { type: String, required: true },
  description: String,
  metadata: Schema.Types.Mixed,
}, { timestamps: { createdAt: true, updatedAt: false } });
activity.index({ meetingId: 1, createdAt: -1 });
export const MeetingActivity = model('MeetingActivity', activity);

const note = new Schema({
  workspaceId: { type: oid, required: true },
  meetingId: { type: oid, required: true },
  content: { type: String, required: true, maxlength: 10000 },
  visibility: { type: String, default: 'internal' },
  createdBy: { type: oid, required: true },
}, { timestamps: true });
note.index({ meetingId: 1, createdAt: -1 });
export const MeetingNote = model('MeetingNote', note);

const settings = new Schema({
  workspaceId: { type: oid, required: true, unique: true },
  orgSlug: { type: String, default: undefined }, // retained organization identifier
  defaultTimezone: { type: String, default: null },
  weekStart: { type: Number, default: 1 },
  defaultReminderMinutes: { type: [Number], default: [1440, 60] },
  notificationEvents: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: true });
settings.index({ orgSlug: 1 }, { unique: true, partialFilterExpression: { orgSlug: { $type: 'string' } } });
export const MeetingSettings = model('MeetingSettings', settings);

const idem = new Schema({
  key: { type: String, required: true, unique: true }, // workspace|user|route|clientKey
  hash: String, status: Number, body: Schema.Types.Mixed,
  createdAt: { type: Date, default: Date.now, expires: 86400 },
});
export const MeetingIdempotency = model('MeetingIdempotency', idem);

// Retry queue for Google Calendar writes that failed (handover: partial success + visible retry).
const syncJob = new Schema({
  workspaceId: { type: oid, required: true }, meetingId: { type: oid, required: true },
  op: { type: String, enum: ['upsert', 'delete'], default: 'upsert' },
  attempts: { type: Number, default: 0 }, nextAttemptAt: { type: Date, default: Date.now },
  lastError: String, done: { type: Boolean, default: false },
}, { timestamps: true });
syncJob.index({ done: 1, nextAttemptAt: 1 });
export const CalendarSyncJob = model('CalendarSyncJob', syncJob);

export type Id = string | Types.ObjectId;

// Shared scheduling mutex, indexed by workspace; never rely on an in-process mutex.
export const MeetingWriteLock = model('MeetingWriteLock', new Schema({
  _id: String, owner: String, expiresAt: Date,
}, { versionKey: false }));