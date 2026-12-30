import { isSwitchedOff } from '../services/workspaceSwitch';
import cron from "node-cron";
import crypto from "crypto";
import { clientModuleWrite } from "../services/clientModuleWrite";
import {
  ClientDocument as D,
  ClientDocumentVersion as V,
  ClientContractReminder as R,
} from "../models/ClientDocument";
import Client from "../models/Client";
import Notification from "../models/Notification";
import { validateRecipient } from "../services/clientDocumentService";
import { entitlement } from "../services/clientDocumentAccess";
import { pingRecipients } from "../realtime/socket";
let running = false;
// Stable notification IDs make retries idempotent, including on standalone MongoDB.
export async function runClientContractReminders(now = new Date()) {
  if (running) return;
  running = true;
  try {
    for (let i = 0; i < 100; i++) {
      const token = crypto.randomUUID();
      const r: any = await R.findOneAndUpdate(
        {
          $or: [
            { status: "pending", nextAttemptAt: { $lte: now } },
            { status: "processing", leaseUntil: { $lt: now } },
          ],
        },
        {
          $set: {
            status: "processing",
            leaseToken: token,
            leaseUntil: new Date(+now + 120000),
          },
          $inc: { attempts: 1 },
        },
        { returnDocument: "after", sort: { dueAt: 1 } },
      );
      if (!r) break;
      let delivered = false;
      if (await isSwitchedOff(r.workspaceId, "clients.contracts")) {
        // Held, not lost: tried again in an hour (and skipped as usual once it is a day late).
        await R.updateOne(
          { _id: r._id, leaseToken: token },
          { $set: { status: "pending", nextAttemptAt: new Date(+now + 3600000), leaseUntil: null }, $inc: { attempts: -1 } },
        );
        continue;
      }
      try {
        await entitlement(String(r.workspaceId));
        await clientModuleWrite(async (s) => {
          const item: any = await R.findOne({
            _id: r._id,
            status: "processing",
            leaseToken: token,
          }).session(s ?? null);
          if (!item) return;
          const d: any = await D.findOne({
            _id: r.documentId,
            workspaceId: r.workspaceId,
          }).session(s ?? null);
          const v: any = await V.findOne({
            _id: r.versionId,
            documentId: r.documentId,
            workspaceId: r.workspaceId,
          }).session(s ?? null);
          const client: any =
            d &&
            (await Client.findOne({
              _id: d.clientId,
              workspaceId: r.workspaceId,
              isDeleted: { $ne: true },
            }).session(s ?? null));
          if (
            !d ||
            !v ||
            !client ||
            d.archivedAt ||
            !d.reminderSettings?.enabled ||
            d.scheduleRevision !== r.scheduleRevision ||
            String(d.activeReminderVersionId) !== String(v._id)
          ) {
            item.status = "cancelled";
            await item.save({ session: s });
            return;
          }
          if (
            !v.expiresAt ||
            new Date(v.expiresAt) <= now ||
            +now - +new Date(r.dueAt) > 86400000
          ) {
            item.status = "skipped";
            await item.save({ session: s });
            return;
          }
          await validateRecipient(
            String(r.workspaceId),
            String(r.recipientId),
            s,
          );
          await Notification.updateOne(
            { _id: r._id },
            {
              $setOnInsert: {
                workspaceId: r.workspaceId,
                recipientType: "user",
                recipientIds: [r.recipientId],
                source: "activity",
                senderType: "system",
                title: `Renewal: ${d.documentNumber}`,
                message: `${client.companyName}: ${d.title} ends on ${v.endDate}. Reminder: ${r.leadDays} day(s) before expiry.`,
                link: `/dashboard/client-documents/${d._id}`,
                meta: {
                  module: "contractsProposals",
                  entityId: String(d._id),
                  event: "renewal-reminder",
                },
              },
            },
            { upsert: true, session: s },
          );
          item.status = "delivered";
          item.deliveredAt = now;
          item.notificationId = r._id;
          item.leaseUntil = null;
          await item.save({ session: s });
          delivered = true;
        });
        if (delivered)
          pingRecipients({
            recipientType: "user",
            recipientIds: [String(r.recipientId)],
          });
      } catch (e: any) {
        const delays = [60000, 300000, 900000, 3600000, 21600000];
        await R.updateOne(
          { _id: r._id, status: "processing", leaseToken: token },
          {
            $set: {
              status: r.attempts >= delays.length ? "failed" : "pending",
              nextAttemptAt: new Date(
                +now + delays[Math.min(r.attempts - 1, delays.length - 1)],
              ),
              lastError: String(
                e.status ? e.message : "Reminder processing failed",
              ).slice(0, 300),
              leaseUntil: null,
            },
          },
        );
      }
    }
  } finally {
    running = false;
  }
}
export function startClientContractReminders() {
  if (process.env.CONTRACT_REMINDERS_ENABLED === "false") return;
  return cron.schedule("* * * * *", () => {
    void runClientContractReminders().catch((e) =>
      console.error("[contract-reminders]", e.message),
    );
  });
}
