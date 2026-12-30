import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from "node-cron";
import crypto from "crypto";
import { fromZonedTime } from "date-fns-tz";
import mongoose from "mongoose";
import {
  Application,
  Candidate,
  Job,
  Settings,
  Reminder,
  RecruitmentFile,
} from "../models/Recruitment";
import Notification from "../models/Notification";
import TeamMember from "../models/TeamMember";
import { getEmailProvider } from "../services/emailProvider";
import { simpleEmailHtml } from "../services/emailLayout";
import { workspaceBrandName } from "../services/emailTemplateRenderer";
import { hasModulePermission } from "../middleware/auth";
import {
  planLimitsEnforced,
  getEntitlements,
} from "../services/entitlementService";
import { gateDecision } from "../middleware/planGate";
import * as s3 from "../services/s3Service";
import { escapeHtml } from "../utils/recruitmentRules";
let running = false;
const digest = (s: string) =>
  crypto.createHash("sha256").update(s).digest("hex");
export function reminderDue(kind: string, eventAt: Date, config: any) {
  if (kind === "INTERVIEW")
    return new Date(
      +eventAt - Number(config.interviewLeadMinutes ?? 60) * 60000,
    );
  const day = new Date(
    +Date.parse(eventAt.toISOString().slice(0, 10)) -
      Number(config.joiningLeadDays ?? 1) * 86400000,
  )
    .toISOString()
    .slice(0, 10);
  return fromZonedTime(
    day + "T09:00:00",
    config.reminderTimezone || "Asia/Kolkata",
  );
}
export async function runRecruitmentReminders(now = new Date()) {
  if (running) return;
  running = true;
  try {
    // Never repeat an email after a crashed worker; staff can review this history.
    await Reminder.updateMany(
      { status: "PROCESSING", leaseUntil: { $lt: now } },
      {
        $set: {
          status: "UNCERTAIN",
          lastError:
            "Worker stopped during processing. Review delivery before sending manually.",
        },
      },
    );
    const configs: any[] = await Settings.find({
      remindersEnabled: true,
      archived: false,
    })
      .limit(1000)
      .lean();
    for (const config of configs) {
      if (await isSwitchedOff(config.workspaceId, "hrms.recruitment")) continue;
      if (planLimitsEnforced()) {
        const ent = await getEntitlements(String(config.workspaceId));
        if (
          !gateDecision({ path: "/api/recruitment", method: "GET" } as any, ent)
            .allow
        )
          continue;
      }
      const apps: any[] = await Application.find({
        workspaceId: config.workspaceId,
        status: "ACTIVE",
        archived: false,
        $or: [
          {
            "interviews.start": {
              $gte: now,
              $lte: new Date(+now + 31 * 86400000),
            },
          },
          { stage: "OFFER_ACCEPTED" },
        ],
      })
        .limit(1000)
        .lean();
      for (const a of apps) {
        const events: any[] = [];
        for (const i of a.interviews || [])
          if (
            ["SCHEDULED", "CONFIRMED", "RESCHEDULED"].includes(i.status) &&
            i.start > now
          )
            events.push({
              kind: "INTERVIEW",
              id: i._id,
              at: new Date(i.start),
            });
        if (a.stage === "OFFER_ACCEPTED")
          for (const o of a.offers || [])
            if (o.status === "ACCEPTED" && o.joiningDate > now)
              events.push({
                kind: "JOINING",
                id: o._id,
                at: new Date(o.joiningDate),
              });
        for (const event of events) {
          const dueAt = reminderDue(event.kind, event.at, config);
          if (dueAt < new Date(+now - 5 * 60000)) continue;
          const key = digest(
            [
              a.workspaceId,
              a._id,
              event.id,
              event.kind,
              +event.at,
              +dueAt,
            ].join(":"),
          );
          await Reminder.updateOne(
            { key },
            {
              $setOnInsert: {
                workspaceId: a.workspaceId,
                applicationId: a._id,
                itemId: event.id,
                kind: event.kind,
                eventAt: event.at,
                dueAt,
                status: "PENDING",
              },
            },
            { upsert: true },
          );
        }
      }
    }
    for (let n = 0; n < 200; n++) {
      const task: any = await Reminder.findOneAndUpdate(
        { status: "PENDING", dueAt: { $lte: now } },
        { $set: { status: "PROCESSING", leaseUntil: new Date(+now + 120000) } },
        { returnDocument: "after", sort: { dueAt: 1 } },
      );
      if (!task) break;
      try {
        if (await isSwitchedOff(task.workspaceId, "hrms.recruitment")) {
          task.status = "SKIPPED";
          task.completedAt = now;
          await task.save();
          continue;
        }
        const config: any = await Settings.findOne({
          workspaceId: task.workspaceId,
          remindersEnabled: true,
          archived: false,
        }).lean();
        const a: any = await Application.findOne({
          _id: task.applicationId,
          workspaceId: task.workspaceId,
          status: "ACTIVE",
          archived: false,
        }).lean();
        const item =
          a &&
          (task.kind === "INTERVIEW"
            ? a.interviews.find(
                (i: any) =>
                  String(i._id) === String(task.itemId) &&
                  ["SCHEDULED", "CONFIRMED", "RESCHEDULED"].includes(i.status),
              )
            : a.stage === "OFFER_ACCEPTED" &&
              a.offers.find(
                (o: any) =>
                  String(o._id) === String(task.itemId) &&
                  o.status === "ACCEPTED",
              ));
        const eventAt =
          item &&
          new Date(task.kind === "INTERVIEW" ? item.start : item.joiningDate);
        if (
          !config ||
          !a ||
          !item ||
          +eventAt !== +new Date(task.eventAt) ||
          eventAt <= now ||
          +now - +new Date(task.dueAt) > 300000 ||
          +reminderDue(task.kind, eventAt, config) !== +new Date(task.dueAt)
        ) {
          task.status = "SKIPPED";
          task.completedAt = now;
          await task.save();
          continue;
        }
        if (planLimitsEnforced()) {
          const ent = await getEntitlements(String(task.workspaceId));
          if (
            !gateDecision(
              { path: "/api/recruitment", method: "GET" } as any,
              ent,
            ).allow
          ) {
            task.status = "SKIPPED";
            await task.save();
            continue;
          }
        }
        const c: any = await Candidate.findOne({
            _id: a.candidateId,
            workspaceId: a.workspaceId,
            archived: false,
          }).lean(),
          j: any = await Job.findOne({
            _id: a.jobId,
            workspaceId: a.workspaceId,
          }).lean();
        if (!c || !j) {
          task.status = "SKIPPED";
          await task.save();
          continue;
        }
        const title =
          task.kind === "INTERVIEW" ? "Interview reminder" : "Joining reminder";
        const when = eventAt.toLocaleString("en-IN", {
          timeZone: item.timezone || config.reminderTimezone || "Asia/Kolkata",
          dateStyle: "medium",
          timeStyle: "short",
        });
        const text = `${title}: ${c.name} for ${j.title}. Scheduled: ${when}.${task.kind === "INTERVIEW" && item.meetingLink ? " Meeting: " + item.meetingLink : ""}`;
        const recipients = [
          ...new Set(
            [
              String(a.workspaceId),
              String(a.recruiterId || ""),
              String(a.hiringManagerId || ""),
              ...(task.kind === "INTERVIEW"
                ? item.participants.map(String)
                : []),
            ].filter(Boolean),
          ),
        ];
        const valid = [];
        for (const id of recipients) {
          if (id === String(a.workspaceId)) {
            valid.push(id);
            continue;
          }
          const member = await TeamMember.findOne({
            _id: id,
            invitedBy: a.workspaceId,
            status: "active",
            isDeleted: false,
          });
          if (
            member &&
            (await hasModulePermission(
              {
                userId: id,
                accountType: "member",
                workspaceId: String(a.workspaceId),
              } as any,
              "recruitment",
              "read",
            ))
          )
            valid.push(id);
        }
        await Notification.updateOne(
          { _id: new mongoose.Types.ObjectId(task.key.slice(0, 24)) },
          {
            $setOnInsert: {
              workspaceId: a.workspaceId,
              recipientType: "user",
              recipientIds: valid,
              source: "activity",
              senderType: "system",
              title,
              message: text,
              link:
                "/dashboard/recruitment?tab=" +
                (task.kind === "INTERVIEW" ? "interviews" : "handover"),
            },
          },
          { upsert: true },
        );
        task.deliveryMode = "INTERNAL";
        if (config.candidateReminderEmails) {
          const provider = getEmailProvider();
          await provider.send({
            workspaceId: String(a.workspaceId),
            to: c.email,
            toName: c.name,
            subject: title + ": " + j.title,
            text,
            html: simpleEmailHtml({
              brandName: await workspaceBrandName(a.workspaceId),
              external: true,
              title: title + ": " + j.title,
              text: "Hello " + (c.name || "there") + ",\n\n" + text,
              reason: "You received this reminder in connection with your job application.",
            }),
          });
          task.deliveryMode =
            provider.name === "log"
              ? "INTERNAL_AND_LOG_ONLY"
              : "INTERNAL_AND_EMAIL";
        }
        task.status = "DONE";
        task.completedAt = now;
        await task.save();
        await Application.updateOne(
          { _id: a._id, workspaceId: a.workspaceId },
          {
            $push: {
              history: {
                action: title + " processed",
                note: task.deliveryMode,
                at: now,
              },
            },
            $inc: { __v: 1 },
          },
        );
      } catch (e) {
        await Reminder.updateOne(
          { _id: task._id, status: "PROCESSING" },
          {
            $set: {
              status: "FAILED",
              lastError:
                "Reminder did not complete. Internal notification may exist; review before a manual email.",
              completedAt: now,
            },
          },
        );
        console.error("[recruitment reminder]", e);
      }
    }
    // Reap only abandoned public-upload objects; confirmed resumes are retained.
    const abandoned: any[] = await RecruitmentFile.find({
      origin: "PUBLIC_APPLICATION",
      status: "pending",
      createdAt: { $lt: new Date(+now - 86400000) },
    })
      .select("+key")
      .limit(50);
    for (const f of abandoned)
      try {
        await s3.deleteObject(f.key);
        f.status = "deleted";
        await f.save();
      } catch (e) {
        console.warn("[recruitment] public upload cleanup deferred");
      }
  } finally {
    running = false;
  }
}
export function startRecruitmentReminders() {
  if (process.env.RECRUITMENT_REMINDERS_ENABLED === "false") return;
  return cron.schedule("* * * * *", () => {
    void runRecruitmentReminders().catch((e) =>
      console.error("[recruitment reminders]", e),
    );
  });
}
