import { BookingHold, BookingPage, bookingPagesEnabled } from '../models/MeetingBooking';
import { Meeting, MeetingActivity, MeetingSettings, MeetingType, OPEN_STATUSES } from '../models/Meetings';
import { actorOf, directory, getSettings, need, orgInfo, publicBase, workspaceTz } from '../services/meetingsAccess';
import { computeSlots, profileFor, personalBufferFor, meetingBuffers, slotIsFree } from '../services/meetingsEngine';
import { syncMeeting } from '../services/meetingsGoogle';
import { notifyMeeting } from '../services/meetingsNotify';
import { normalizeLocation, validateLocation } from '../services/meetingsPresent';
import { bookingTokenFor, Ctx, E, EMAIL, handle, inviteTokenFor, MeetingsError, oid, sha, token } from '../utils/meetingsHttp';
import { DAY, isValidTimeZone, MIN } from '../utils/meetingsTime';

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const missing = () => E.notFound('This booking page or link is unavailable.');
const unavailable = () => new MeetingsError(409, 'SLOT_UNAVAILABLE', 'This time is no longer available. Choose another slot.');
const eligible = async (c: Ctx) => {
  if (!bookingPagesEnabled()) throw missing();
  const actor = await actorOf(c.req);
  need(actor, 'manage_booking_pages');
  return actor;
};

function adminPage(page: any, orgSlug: string) {
  const { _id, name, slug, description, confirmationMessage, hostUserId, meetingTypeId, status, minimumNoticeMinutes, bookingWindowDays, changeCutoffMinutes, location, questions } = page;
  return { id: String(_id), name, slug, description, confirmationMessage, hostUserId: String(hostUserId), meetingTypeId: String(meetingTypeId), status, minimumNoticeMinutes, bookingWindowDays, changeCutoffMinutes, location, questions, publicUrl: `${publicBase()}/book/${orgSlug}/${slug}` };
}

async function storedPage(workspaceId: any, pageId: string) {
  const page = oid(pageId) && await BookingPage.findOne({ _id: pageId, workspaceId });
  if (!page) throw missing();
  return page;
}

async function pageConfig(workspaceId: any, body: Record<string, any>) {
  const name = text(body.name);
  const slug = text(body.slug).toLowerCase();
  const hostUserId = oid(body.hostUserId);
  const meetingTypeId = oid(body.meetingTypeId);
  const fields: Record<string, string> = {};
  if (!name || name.length > 160) fields.name = 'Enter a name of up to 160 characters.';
  if (slug.length > 64 || !slugPattern.test(slug)) fields.slug = 'Use up to 64 lowercase letters, numbers and single hyphens.';
  if (!hostUserId || !(await directory(workspaceId)).some(p => p.id === String(hostUserId))) fields.hostUserId = 'Choose a host in this workspace.';
  const type = meetingTypeId && await MeetingType.findOne({ _id: meetingTypeId, workspaceId, isActive: true }).lean();
  if (!type) fields.meetingTypeId = 'Choose an active meeting type.';
  const location = normalizeLocation(body.location ?? undefined, type);
  validateLocation(location, fields);
  const rules = {
    minimumNoticeMinutes: Number(body.minimumNoticeMinutes ?? 120),
    bookingWindowDays: Number(body.bookingWindowDays ?? 60),
    changeCutoffMinutes: Number(body.changeCutoffMinutes ?? 120),
  };
  for (const [key, value] of Object.entries(rules)) {
    const [min, max] = key === 'bookingWindowDays' ? [1, 365] : [0, 43200];
    if (!Number.isInteger(value) || value < min || value > max) fields[key] = `Enter a whole number between ${min} and ${max}.`;
  }
  const rawQuestions = body.questions ?? [];
  const questions: { label: string; required: boolean }[] = [];
  if (!Array.isArray(rawQuestions) || rawQuestions.length > 5) fields.questions = 'Add up to five custom questions.';
  else for (const item of rawQuestions) {
    const label = text(item?.label);
    if (!label || label.length > 100 || questions.some(q => q.label.toLowerCase() === label.toLowerCase())) fields.questions = 'Use distinct question labels of up to 100 characters.';
    else questions.push({ label, required: item.required === true });
  }
  if (Object.keys(fields).length || !hostUserId || !meetingTypeId) throw E.invalid(fields);
  return { name, slug, hostUserId, meetingTypeId, location, questions, ...rules, description: text(body.description).slice(0, 3000), confirmationMessage: text(body.confirmationMessage).slice(0, 500) };
}

export const listPages = handle(async c => {
  const { workspaceId } = await eligible(c);
  const [pages, settings] = await Promise.all([BookingPage.find({ workspaceId }).sort({ createdAt: -1 }).limit(200).lean(), getSettings(workspaceId)]);
  return { data: pages.map(p => adminPage(p, settings.orgSlug)) };
});
export const getPage = handle(async c => {
  const { workspaceId } = await eligible(c);
  return { data: adminPage(await storedPage(workspaceId, c.params.pageId), (await getSettings(workspaceId)).orgSlug) };
});
export const createPage = handle(async c => {
  const { workspaceId } = await eligible(c);
  const page = await BookingPage.create({ workspaceId, ...await pageConfig(workspaceId, c.body) });
  return { status: 201, data: adminPage(page, (await getSettings(workspaceId)).orgSlug) };
}, { idempotent: true });
export const updatePage = handle(async c => {
  const { workspaceId } = await eligible(c);
  const page = await storedPage(workspaceId, c.params.pageId);
  if (page.status === 'archived') throw missing();
  if (page.status === 'published') throw E.conflict('Unpublish this page before editing its scheduling rules.');
  const changesIdentity = ['slug', 'hostUserId', 'meetingTypeId'].some(key => c.body[key] !== undefined && String(c.body[key]) !== String(page.get(key)));
  if (changesIdentity && await Meeting.exists({ workspaceId, bookingPageId: page._id, status: { $in: OPEN_STATUSES } })) {
    throw E.conflict('Create a new page to change the link, host or type while this page has open bookings.');
  }
  const old = page.toObject();
  page.set(await pageConfig(workspaceId, { ...old, ...c.body, location: { ...old.location, ...c.body.location } }));
  await page.save();
  return { data: adminPage(page, (await getSettings(workspaceId)).orgSlug) };
});
export const pageStatus = (status: 'draft' | 'published' | 'archived') => handle(async c => {
  const { workspaceId } = await eligible(c);
  const page = await storedPage(workspaceId, c.params.pageId);
  if (page.status === 'archived') throw missing();
  if (status === 'published' && !(await profileFor(workspaceId, page.hostUserId))) {
    throw E.invalid({ hostUserId: 'Set host availability before publishing.' });
  }
  page.status = status;
  await page.save();
  if (status !== 'published') await BookingHold.deleteMany({ pageId: page._id });
  return { data: adminPage(page, (await getSettings(workspaceId)).orgSlug) };
});

async function published(c: Ctx) {
  if (!bookingPagesEnabled() || !slugPattern.test(c.params.organizationSlug) || !slugPattern.test(c.params.bookingSlug)) throw missing();
  const settings = await MeetingSettings.findOne({ orgSlug: c.params.organizationSlug }).lean();
  const page = settings && await BookingPage.findOne({ workspaceId: settings.workspaceId, slug: c.params.bookingSlug, status: 'published' }).lean();
  if (!page) throw missing();
  const type = await MeetingType.findOne({ workspaceId: page.workspaceId, _id: page.meetingTypeId, isActive: true }).lean();
  if (!type || !(await directory(page.workspaceId)).some(p => p.id === String(page.hostUserId))) throw missing();
  return { page, type, settings };
}
function schedule({ page, type }: Awaited<ReturnType<typeof published>>) {
  return {
    wid: page.workspaceId, hostIds: [page.hostUserId], durationMinutes: type.durationMinutes,
    bufferBefore: type.bufferBeforeMinutes, bufferAfter: type.bufferAfterMinutes,
    minNoticeMinutes: page.minimumNoticeMinutes, windowDays: page.bookingWindowDays,
  };
}
function validStart(input: unknown) {
  const value = Date.parse(text(input));
  if (!Number.isFinite(value) || value <= Date.now()) throw E.invalid({ startAt: 'Choose a future time.' });
  return value;
}
export const publicPage = handle(async c => {
  const { page, type, settings } = await published(c);
  const organization = await orgInfo(page.workspaceId, settings);
  return { data: { name: page.name, description: page.description, organization, durationMinutes: type.durationMinutes, locationType: page.location?.type, questions: page.questions, timezone: await workspaceTz(page.workspaceId, settings) } };
});
export const publicSlots = handle(async c => {
  const config = await published(c);
  const fromMs = Date.parse(text(c.q.from));
  const toMs = Date.parse(text(c.q.to));
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs || toMs - fromMs > 15 * DAY) throw E.invalid({ from: 'Choose a valid range of up to 15 days.' });
  const slots = await computeSlots({ ...schedule(config), fromMs, toMs });
  return { data: slots.map(({ startAt, endAt }) => ({ startAt, endAt })) };
});
export const holdSlot = handle(async c => {
  const config = await published(c);
  const { page, type } = config;
  const startAt = validStart(c.body.startAt);
  const slot = await slotIsFree(schedule(config), startAt);
  if (!slot) throw unavailable();
  const profile = await profileFor(page.workspaceId, page.hostUserId);
  const personal = await personalBufferFor(page.workspaceId, page.hostUserId);
  const buffers = meetingBuffers(profile, type.bufferBeforeMinutes || 0, type.bufferAfterMinutes || 0, personal);
  const endAt = Date.parse(slot.endAt);
  const holdToken = token();
  const expiresAt = new Date(Date.now() + 5 * MIN);
  await BookingHold.create({
    workspaceId: page.workspaceId, pageId: page._id, hostUserId: page.hostUserId, startAt, endAt, expiresAt,
    busyFrom: startAt - buffers.before * MIN,
    busyTo: endAt + buffers.after * MIN,
    tokenHash: sha(holdToken),
  });
  return { status: 201, data: { holdToken, expiresAt } };
});

async function verifyHold(config: Awaited<ReturnType<typeof published>>, hash: string, excludeMeetingId?: any) {
  const hold = await BookingHold.findOne({ pageId: config.page._id, hostUserId: config.page.hostUserId, tokenHash: hash, expiresAt: { $gt: new Date() } }).lean();
  if (!hold) throw unavailable();
  const slot = await slotIsFree({ ...schedule(config), excludeHoldId: hold._id, excludeMeetingId }, +hold.startAt);
  if (!slot || Date.parse(slot.endAt) !== +hold.endAt || +hold.expiresAt <= Date.now()) throw unavailable();
  return hold;
}
async function confirmation(meeting: any) {
  const page = await BookingPage.findById(meeting.bookingPageId).lean();
  const settings = await MeetingSettings.findOne({ workspaceId: meeting.workspaceId }).lean();
  const canChange = !!page && OPEN_STATUSES.includes(meeting.status) && +meeting.startAt - Date.now() > page.changeCutoffMinutes * MIN;
  const location = meeting.status === 'cancelled' ? null : meeting.location;
  return {
    title: meeting.title, startAt: meeting.startAt, endAt: meeting.endAt, timezone: meeting.timezone, status: meeting.status,
    location: location && { type: location.type, joinUrl: location.joinUrl || location.customUrl, physicalAddress: location.physicalAddress, phoneNumber: location.phoneNumber },
    confirmationMessage: page?.confirmationMessage || 'Your meeting is booked.',
    canCancel: canChange, canReschedule: canChange && page?.status === 'published',
    bookingPath: page && settings ? `/book/${settings.orgSlug}/${page.slug}` : null,
    token: bookingTokenFor(meeting._id),
  };
}
async function afterChange(meeting: any, action: 'confirmed' | 'rescheduled' | 'cancelled') {
  const event = action === 'confirmed' ? 'meeting_confirmation' : action === 'rescheduled' ? 'meeting_rescheduled' : 'meeting_cancelled';
  const audit = action === 'confirmed' ? 'meeting.booking_confirmed' : `meeting.${action}`;
  await MeetingActivity.create({ workspaceId: meeting.workspaceId, meetingId: meeting._id, action: audit, description: `Public booking ${action}` }).catch(() => console.error('[meetings] Booking activity could not be saved'));
  await syncMeeting(meeting._id, action === 'cancelled' ? 'delete' : 'upsert');
  await notifyMeeting(event, meeting._id);
}
export const book = handle(async c => {
  const config = await published(c);
  const { page, type, settings } = config;
  const name = text(c.body.name), email = text(c.body.email).toLowerCase();
  const holdToken = text(c.body.holdToken);
  if (text(c.body.website)) throw E.invalid({}, 'The booking could not be submitted.');
  if (!name || name.length > 160 || email.length > 254 || !EMAIL.test(email) || !holdToken || holdToken.length > 100) throw E.invalid({ name: 'A valid name, email and selected time are required.' });
  const bookingHoldHash = sha(holdToken);
  const previous = await Meeting.findOne({ workspaceId: page.workspaceId, bookingPageId: page._id, bookingHoldHash }).lean();
  if (previous) {
    if (previous.externalInvitees[0]?.email !== email) throw unavailable();
    return { status: 201, data: await confirmation(previous) };
  }
  const answers = Array.isArray(c.body.answers) ? c.body.answers : [];
  const bookingQuestions = page.questions.map((q, i) => ({ label: q.label, answer: text(answers[i]), required: q.required }));
  if (bookingQuestions.some(q => (q.required && !q.answer) || q.answer.length > 500)) throw E.invalid({ answers: 'Answer all required questions and keep each answer under 500 characters.' });
  const hold = await verifyHold(config, bookingHoldHash);
  const location = normalizeLocation(page.location, type);
  const timezone = await workspaceTz(page.workspaceId, settings);
  const meeting = new Meeting({
    workspaceId: page.workspaceId, title: page.name, description: page.description, meetingTypeId: type._id, hostUserId: page.hostUserId,
    createdBy: page.hostUserId, startAt: hold.startAt, endAt: hold.endAt, timezone, location, status: 'confirmed', origin: 'booking_page',
    inviteeTimezone: isValidTimeZone(c.body.timezone) ? c.body.timezone : timezone,
    bookingPageId: page._id, bookingHoldHash, bookingAnswers: { company: text(c.body.company).slice(0, 160), questions: bookingQuestions.map(({ label, answer }) => ({ label, answer })) },
    reminders: (type.defaultReminderMinutes || []).map(minutesBefore => ({ channel: 'email', minutesBefore })),
  });
  meeting.bookingToken = sha(bookingTokenFor(meeting._id));
  meeting.externalInvitees.push({ name, email, responseStatus: 'accepted', inviteTokenHash: sha(inviteTokenFor(meeting._id, email)) });
  await meeting.save();
  await BookingHold.deleteOne({ _id: hold._id });
  await afterChange(meeting, 'confirmed');
  return { status: 201, data: await confirmation(await Meeting.findById(meeting._id) || meeting) };
});
async function byToken(c: Ctx) {
  if (!bookingPagesEnabled() || !/^bk_[a-zA-Z0-9_-]{32}$/.test(c.params.token)) throw missing();
  const meeting = await Meeting.findOne({ origin: 'booking_page', bookingToken: sha(c.params.token) });
  if (!meeting) throw missing();
  return meeting;
}
async function canChange(meeting: any) {
  const page = await BookingPage.findById(meeting.bookingPageId).lean();
  if (!page || !OPEN_STATUSES.includes(meeting.status) || +meeting.startAt - Date.now() <= page.changeCutoffMinutes * MIN) throw E.conflict('This booking can no longer be changed online.');
  return page;
}
export const booking = handle(async c => ({ data: await confirmation(await byToken(c)) }));
export const cancelBooking = handle(async c => {
  const meeting = await byToken(c);
  if (meeting.status === 'cancelled') return { data: await confirmation(meeting) };
  await canChange(meeting);
  meeting.status = 'cancelled';
  meeting.cancelledAt = new Date();
  meeting.cancelReason = text(c.body.reason).slice(0, 500);
  meeting.version++;
  await meeting.save();
  await afterChange(meeting, 'cancelled');
  return { data: await confirmation(meeting) };
});
export const rescheduleBooking = handle(async c => {
  const meeting = await byToken(c);
  const hash = sha(text(c.body.holdToken));
  if (meeting.bookingHoldHash === hash) return { data: await confirmation(meeting) };
  const page = await canChange(meeting);
  const settings = await getSettings(meeting.workspaceId);
  const config = await published({ ...c, params: { organizationSlug: settings.orgSlug, bookingSlug: page.slug } });
  if (String(config.page.hostUserId) !== String(meeting.hostUserId)) throw unavailable();
  const hold = await verifyHold(config, hash, meeting._id);
  meeting.startAt = hold.startAt;
  meeting.endAt = hold.endAt;
  meeting.reminders.forEach(r => { r.sentAt = undefined; r.claimedAt = undefined; });
  meeting.version++;
  meeting.bookingHoldHash = hash;
  await meeting.save();
  await BookingHold.deleteOne({ _id: hold._id });
  await afterChange(meeting, 'rescheduled');
  return { data: await confirmation(await Meeting.findById(meeting._id) || meeting) };
});
