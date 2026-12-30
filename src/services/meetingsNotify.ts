import mongoose from "mongoose";
import { formatInTimeZone } from "date-fns-tz";
import EmailOutbox from "../models/EmailOutbox";
import User from "../models/User";
import TeamMember from "../models/TeamMember";
import {
  CalendarConnection,
  Meeting,
  MeetingSettings,
} from "../models/Meetings";
import { createActivityNotification } from "./notificationService";
import { getSettings, orgInfo, publicBase } from "./meetingsAccess";
import { bookingTokenFor, inviteTokenFor } from "../utils/meetingsHttp";
import { renderEmailLayout, paragraphHtml, linkHtml, isHttpUrl } from "./emailLayout";

// Meeting notifications reuse the existing in-app notification service and the EmailOutbox
// queue (worker, retries, log). Meeting emails are free platform-style rows (no credit charge).
export type MeetingEvent =
  | "meeting_updated"
  | "meeting_invitation"
  | "meeting_confirmation"
  | "meeting_rescheduled"
  | "meeting_cancelled"
  | "meeting_reminder";
export const EVENTS: MeetingEvent[] = [
  "meeting_updated",
  "meeting_invitation",
  "meeting_confirmation",
  "meeting_rescheduled",
  "meeting_cancelled",
  "meeting_reminder",
];
export const defaultPrefs = () => ({
  events: Object.fromEntries(
    EVENTS.map((e) => [e, { inApp: true, email: true }]),
  ),
});

const esc = (s: any) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

export async function prefsOf(wid: mongoose.Types.ObjectId) {
  const s: any = await getSettings(wid);
  const d = defaultPrefs();
  for (const e of EVENTS)
    d.events[e] = { ...d.events[e], ...(s.notificationEvents?.[e] || {}) };
  return d;
}

function whenText(m: any, tz?: string) {
  const z = tz || m.inviteeTimezone || m.timezone;
  return `${formatInTimeZone(m.startAt, z, "EEE d MMM yyyy, h:mm a")} – ${formatInTimeZone(m.endAt, z, "h:mm a")} (${z})`;
}
function whereText(m: any) {
  const l = m.location || {};
  if (l.type === "google_meet")
    return l.joinUrl
      ? `Google Meet: ${l.joinUrl}`
      : "Google Meet (link to follow)";
  if (l.type === "phone") return `Phone: ${l.phoneNumber || ""}`;
  if (l.type === "in_person") return `In person: ${l.physicalAddress || ""}`;
  return l.customUrl ? `Link: ${l.customUrl}` : "";
}
/** Same as whereText() but the join link is a real link in the HTML email. */
function whereHtml(m: any) {
  const l = m.location || {};
  if (l.type === "google_meet" && isHttpUrl(l.joinUrl))
    return `Google Meet: ${linkHtml(l.joinUrl)}`;
  if (l.type !== "google_meet" && l.type !== "phone" && l.type !== "in_person" && isHttpUrl(l.customUrl))
    return `Link: ${linkHtml(l.customUrl)}`;
  return esc(whereText(m));
}
const INTRO: Record<string, string> = {
  meeting_updated: "The details of this meeting have been updated.",
  meeting_invitation: "You have been invited to a meeting.",
  meeting_confirmation: "Your meeting is scheduled.",
  meeting_rescheduled: "This meeting has been rescheduled.",
  meeting_cancelled: "This meeting has been cancelled.",
  meeting_reminder: "This is a reminder about your upcoming meeting.",
};
const VERB: Record<string, string> = {
  meeting_updated: "Meeting details updated",
  meeting_invitation: "You are invited",
  meeting_confirmation: "Meeting scheduled",
  meeting_rescheduled: "Meeting rescheduled",
  meeting_cancelled: "Meeting cancelled",
  meeting_reminder: "Reminder",
};

async function queueEmail(o: {
  wid: mongoose.Types.ObjectId;
  event: MeetingEvent;
  to: string;
  recipientId?: mongoose.Types.ObjectId;
  recipientModel?: 'User' | 'TeamMember';
  toName?: string;
  hostName?: string;
  m: any;
  org: string;
  replyTo?: string;
  link?: string;
  linkText?: string;
  dedupe: string;
  extra?: string;
}) {
  const address = String(o.to || "")
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return;
  const title = `${VERB[o.event]}: ${o.m.title}`;
  const greetingName = String(o.toName || "").trim();
  const where = whereHtml(o.m);
  const html = renderEmailLayout({
    brandName: o.org,
    external: true, // sent on behalf of the workspace, so the footer says "Powered by Cubigent"
    title,
    preheader: `${INTRO[o.event]} ${whenText(o.m)}`,
    bodyHtml: [
      paragraphHtml(`Hello ${esc(greetingName || "there")},`),
      paragraphHtml(esc(INTRO[o.event])),
      paragraphHtml(`<strong>Meeting:</strong> ${esc(o.m.title)}<br><strong>When:</strong> ${esc(whenText(o.m))}${o.hostName ? `<br><strong>Host:</strong> ${esc(o.hostName)}` : ""}${where ? `<br><strong>Where:</strong> ${where}` : ""}`),
      o.extra ? paragraphHtml(esc(o.extra)) : "",
    ].join(""),
    cta: o.link ? { text: o.linkText || "View details", url: o.link } : null,
    signOff: o.org,
    reason: `You received this email because you are a host, participant or invitee of a meeting with ${o.org}.`,
  });
  const text = `Hello ${greetingName || "there"},\n\n${INTRO[o.event]}\n\nMeeting: ${o.m.title}\nWhen: ${whenText(o.m)}\n${o.hostName ? `Host: ${o.hostName}\n` : ""}${whereText(o.m) ? `Where: ${whereText(o.m)}\n` : ""}${o.extra ? `\n${o.extra}\n` : ""}${o.link ? `\n${o.linkText || "View details"}: ${o.link}\n` : ""}\n${o.org}`;
  try {
    await EmailOutbox.create({
      workspaceId: o.wid,
      category: "meetings",
      emailType: `meetings.${o.event}`,
      dedupeKey: o.dedupe,
      module: "meetings",
      entityId: String(o.m._id),
      event: o.event,
      recipientId: o.recipientId || null,
      recipientModel: o.recipientModel || "External",
      toEmail: address,
      toName: o.toName || null,
      fromName: o.org,
      replyTo: o.replyTo || null,
      subject: title,
      html,
      text,
      creditStatus: "free",
    });
  } catch (e: any) {
    if (e?.code !== 11000) throw e;
  }
}

const link = (id: any) => `/dashboard/meetings/${id}`;
const stamp = (m: any) => `${+new Date(m.startAt)}:${m.version || 0}`;

/** Lifecycle notifications are best-effort; reminder queue failures propagate for retry. */
export async function notifyMeeting(
  event: MeetingEvent,
  meetingId: any,
  actorId?: any,
  extra?: {
    reason?: string;
    byInvitee?: boolean;
    reminderMinutes?: number;
    reminderChannel?: string;
  },
) {
  try {
    const m: any = await Meeting.findById(meetingId).lean();
    if (!m || m.origin === "google") return; // Google manages invitations for imported personal events.
    const wid = m.workspaceId as mongoose.Types.ObjectId;
    const [prefs, settings] = await Promise.all([
      prefsOf(wid),
      getSettings(wid),
    ]);
    const org = (await orgInfo(wid, settings)).name;
    const p = prefs.events[event];
    const [hostU, hostT, hostCalendar]: any[] = await Promise.all([
      User.findById(m.hostUserId).select("name email").lean(),
      TeamMember.findById(m.hostUserId).select("name email").lean(),
      CalendarConnection.findOne({
        workspaceId: wid,
        userId: m.hostUserId,
        provider: "google",
        status: { $in: ['connected', 'error'] },
      })
        .select("providerAccountEmail")
        .lean(),
    ]);
    const host = hostU || hostT;
    const hostName = String(host?.name || "");
    const hostEmails = new Set([hostCalendar?.providerAccountEmail, hostU?.email, hostT?.email]
      .map(email => String(email || "").trim().toLowerCase()));
    const dk = `mtg:${m._id}:${event}:${stamp(m)}${event === "meeting_reminder" ? `:${extra?.reminderChannel}:${extra?.reminderMinutes}` : ""}`;
    const reason = extra?.reason ? `Reason: ${extra.reason}` : undefined;

    if (
      p.inApp &&
      (!extra?.reminderChannel || extra.reminderChannel === "in_app")
    ) {
      const recipients = [
        m.hostUserId,
        ...(m.internalParticipantUserIds || []),
      ].map(String);
      const title = `${VERB[event]}: ${m.title}`;
      try { await createActivityNotification({
        emailCopy: false,
        workspaceId: String(wid),
        actorId: actorId ? String(actorId) : null,
        baseRecipientIds: recipients,
        event: `meetings.${event}`,
        title,
        message: whenText(m, m.timezone),
        link: link(m._id),
      }); } catch (e: any) {
        // Email delivery is independent of the in-app notification channel.
        console.error('[meetings/notify] in-app:', e?.message);
        if (event === 'meeting_reminder' && extra?.reminderChannel === 'in_app') throw e;
      }
    }
    if (extra?.reminderChannel && extra.reminderChannel !== "email") return;
    const emailErrors: any[] = [];
    const enqueue = async (options: Parameters<typeof queueEmail>[0]) => {
      try { await queueEmail(options); }
      catch (e: any) {
        emailErrors.push(e);
        console.error('[meetings/notify] queue:', e?.message);
      }
    };
    // Hosts and internal participants get CRM email. Use their connected address
    // when available, with the CRM profile address as a fallback.
    const ids: string[] = [
      ...new Set<string>(
        [m.hostUserId, ...(m.internalParticipantUserIds || [])].map((id: any) =>
          String(id),
        ),
      ),
    ];
    const internalEmails = new Set<string>(hostEmails);
    const shouldEmailInternal = event !== "meeting_reminder" || p.email;
    if (shouldEmailInternal && ids.length) {
      const [us, ts, connections]: any[] = await Promise.all([
        User.find({ _id: { $in: ids } })
          .select("_id name email")
          .lean(),
        TeamMember.find({
          _id: { $in: ids },
          isDeleted: { $ne: true },
          status: { $nin: ["suspended", "archived"] },
        })
          .select("_id name email")
          .lean(),
        CalendarConnection.find({
          workspaceId: wid,
          userId: { $in: ids },
          provider: "google",
          status: { $in: ['connected', 'error'] },
        })
          .select("userId providerAccountEmail")
          .lean(),
      ]);
      const peopleById = new Map<string, any>(
        [...us, ...ts].map((person: any): [string, any] => [
          String(person._id),
          person,
        ]),
      );
      const googleEmailById = new Map<string, string>(
        connections.map((connection: any): [string, string] => [
          String(connection.userId),
          String(connection.providerAccountEmail || "")
            .trim()
            .toLowerCase(),
        ]),
      );
      for (const person of [...us, ...ts]) {
        const email = String(person.email || "").trim().toLowerCase();
        if (email) internalEmails.add(email);
      }
      for (const email of googleEmailById.values()) if (email) internalEmails.add(email);
      const sentTo = new Set<string>();
      for (const id of ids) {
        const person = peopleById.get(id);
        // Connected Google account first; people who have not connected get the email at their CRM address.
        const email = googleEmailById.get(id) || String(person?.email || "").trim().toLowerCase();
        const isHost = id === String(m.hostUserId);
        if (!email || sentTo.has(email)) continue;
        sentTo.add(email);
        await enqueue({
          wid,
          event: isHost && event === 'meeting_invitation' ? 'meeting_confirmation' : event,
          to: email,
          recipientId: new mongoose.Types.ObjectId(id),
          recipientModel: ts.some((p: any) => String(p._id) === id) ? 'TeamMember' : 'User',
          toName: person?.name || "",
          hostName,
          m,
          org,
          replyTo: hostCalendar?.providerAccountEmail || undefined,
          link:
            event === "meeting_cancelled"
              ? undefined
              : `${publicBase()}${link(m._id)}`,
          dedupe: `${dk}:internal:${email}`,
          extra: reason,
        });
      }
    }

    // External invitees. Normalize and deduplicate addresses so duplicate rows do
    // not produce duplicate messages for one address.
    const externalSent = new Set<string>(internalEmails);
    for (const inv of m.externalInvitees || []) {
      const email = String(inv.email || "")
        .trim()
        .toLowerCase();
      if (!email || hostEmails.has(email) || externalSent.has(email)) continue;
      externalSent.add(email);
      const isBookingGuest =
        !!m.bookingToken &&
        m.origin === "booking_page" &&
        m.externalInvitees[0]?.email === inv.email;
      const url = isBookingGuest
        ? `${publicBase()}/meeting/booking/${bookingTokenFor(m._id)}`
        : `${publicBase()}/meeting/invite/${inviteTokenFor(m._id, email)}`;
      if (!p.email) continue;
      await enqueue({
        wid,
        event,
        to: email,
        toName: inv.name,
        hostName,
        m,
        org,
        replyTo: hostCalendar?.providerAccountEmail || undefined,
        link: event === "meeting_cancelled" ? undefined : url,
        linkText: isBookingGuest ? "Manage booking" : "Respond to invitation",
        dedupe: `${dk}:external:${email}`,
        extra: reason,
      });
    }
    if (event === 'meeting_reminder' && emailErrors.length) throw emailErrors[0];
  } catch (e: any) {
    console.error("[meetings/notify]", e?.message);
    if (event === "meeting_reminder") throw e;
  }
}
export { MeetingSettings };

/** A team member (or the host) connected Google after the meeting was made: send the CRM meeting email
 *  (Brevo, via EmailOutbox) to their Google address. One email per meeting version, so repeats never resend. */
export async function notifyMemberConnected(meetingId: any, userId: any) {
  try {
    const m: any = await Meeting.findById(meetingId).lean();
    if (!m || m.origin === "google" || !["scheduled", "confirmed"].includes(m.status)) return;
    const uid = String(userId);
    const isHost = String(m.hostUserId) === uid;
    if (!isHost && !(m.internalParticipantUserIds || []).map(String).includes(uid)) return;
    const wid = m.workspaceId as mongoose.Types.ObjectId;
    const event: MeetingEvent = isHost ? "meeting_confirmation" : "meeting_invitation";
    const [prefs, settings] = await Promise.all([prefsOf(wid), getSettings(wid)]);
    if (!prefs.events[event].email) return;
    const [conn, userU, userT, hostU, hostT, hostConn]: any[] = await Promise.all([
      CalendarConnection.findOne({ workspaceId: wid, userId: uid, provider: "google", status: "connected" }).select("providerAccountEmail").lean(),
      User.findById(uid).select("name email").lean(),
      TeamMember.findById(uid).select("name email").lean(),
      User.findById(m.hostUserId).select("name").lean(),
      TeamMember.findById(m.hostUserId).select("name").lean(),
      CalendarConnection.findOne({ workspaceId: wid, userId: m.hostUserId, provider: "google", status: { $in: ["connected", "error"] } }).select("providerAccountEmail").lean(),
    ]);
    const to = String(conn?.providerAccountEmail || "").trim().toLowerCase();
    if (!to) return;
    const person = userU || userT;
    const org = (await orgInfo(wid, settings)).name;
    await queueEmail({
      wid, event, to,
      recipientId: new mongoose.Types.ObjectId(uid),
      recipientModel: userT ? "TeamMember" : "User",
      toName: String(person?.name || ""),
      hostName: String((hostU || hostT)?.name || ""),
      m, org,
      replyTo: hostConn?.providerAccountEmail || undefined,
      link: `${publicBase()}${link(m._id)}`,
      dedupe: `mtg:${m._id}:connected:${uid}:${stamp(m)}`,
    });
  } catch (e: any) {
    console.error("[meetings/notify] connected:", e?.message);
  }
}
