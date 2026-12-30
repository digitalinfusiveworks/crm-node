import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import express from "express";
import jwt from "jsonwebtoken";
import {
  dates,
  visibleStatus,
  reminderDates,
  checkMagic,
  validateFile,
  editable,
} from "../src/services/clientDocumentRules";
import { moduleForPath } from "../src/config/billingModules";

test("contract dates, expiry and reminder boundaries use the stored timezone", () => {
  const v = dates("2026-10-01", "2026-10-31", "Asia/Kolkata");
  assert.equal(v.expiresAt?.toISOString(), "2026-10-31T18:30:00.000Z");
  assert.equal(
    visibleStatus(
      { ...v, executionStatus: "Signed" },
      new Date("2026-10-31T18:29:59Z"),
    ),
    "Signed",
  );
  assert.equal(
    visibleStatus(
      { ...v, executionStatus: "Signed" },
      new Date("2026-10-31T18:30:00Z"),
    ),
    "Expired",
  );
  assert.equal(
    visibleStatus({ ...v, executionStatus: "Draft" }, new Date("2026-12-01Z")),
    "Draft",
  );
  assert.throws(() => dates("2026-11-01", "2026-10-01", "UTC"));
  assert.throws(() => dates("", "2026-02-30", "UTC"));
  const [reminder] = reminderDates(
    "2026-10-31",
    "Asia/Kolkata",
    "09:00",
    [1],
    new Date("2026-01-01Z"),
  );
  assert.equal(reminder.dueAt.toISOString(), "2026-10-30T03:30:00.000Z");
  const [dst] = reminderDates(
    "2026-03-09",
    "America/New_York",
    "09:00",
    [1],
    new Date("2026-01-01Z"),
  );
  assert.equal(dst.dueAt.toISOString(), "2026-03-08T13:00:00.000Z");
  assert.throws(() => reminderDates("2026-10-31", "UTC", "09:00", [1, 1]));
});
test("signed evidence and linked quotations do not confuse acceptance with signing", () => {
  assert.throws(() => editable({ executionStatus: "Signed" }));
  assert.equal(
    visibleStatus({
      quotationVersion: 1,
      quotationSnapshot: {
        status: "Accepted",
        signature: { status: "Pending" },
      },
    }),
    "Sent",
  );
  assert.equal(
    visibleStatus({
      quotationVersion: 1,
      quotationSnapshot: {
        status: "Accepted",
        signature: { status: "Signed", versionNumber: 2 },
      },
    }),
    "Sent",
  );
  assert.equal(
    visibleStatus({
      quotationVersion: 1,
      quotationSnapshot: {
        status: "Accepted",
        signature: { status: "Signed", versionNumber: 1 },
      },
    }),
    "Signed",
  );
  assert.equal(moduleForPath("/api/client-documents"), "finance");
});
test("file policy rejects unsupported types, oversized files and fake PDF bytes", () => {
  assert.throws(() => validateFile("text/html", 100));
  for (const mime of ["image/png", "image/jpeg", "image/webp"])
    assert.throws(() => validateFile(mime, 100));
  validateFile("application/pdf", 100, "agreement.PDF");
  validateFile("application/msword", 100, "agreement.doc");
  validateFile("application/vnd.openxmlformats-officedocument.wordprocessingml.document", 100, "agreement.docx");
  assert.throws(() => validateFile("application/pdf", 100, "photo.png"));
  assert.throws(() => validateFile("application/msword", 100, "agreement.pdf"));
  assert.throws(() => validateFile("application/pdf", 21 * 1024 * 1024));
  assert.throws(() =>
    checkMagic("application/pdf", Buffer.from("<script>bad</script>")),
  );
  checkMagic("application/pdf", Buffer.from("%PDF-1.7\n"));
});

test(
  "Contracts & Proposals API integration with real MongoDB transactions",
  { skip: !process.env.TEST_MONGO_URI },
  async (t) => {
    await mongoose.connect(process.env.TEST_MONGO_URI!);
    t.after(async () => {
      await mongoose.disconnect();
    });
    const models = await import("../src/models/ClientDocument");
    const Client = (await import("../src/models/Client")).default;
    const FileAsset = (await import("../src/models/FileAsset")).default;
    const User = (await import("../src/models/User")).default;
    const Member = (await import("../src/models/TeamMember")).default;
    const Role = (await import("../src/models/Role")).default;
    const Quotation = (await import("../src/models/Quotation")).default;
    const Notification = (await import("../src/models/Notification")).default;
    const s3 = require("../src/services/s3Service");
    Object.assign(s3, {
      getBucketName: () => "test-private",
      getPresignedUploadUrl: async () => "https://example.invalid/upload",
      getPresignedDownloadUrl: async () => "https://example.invalid/download",
      headObject: async () => ({
        sizeBytes: 100,
        contentType: "application/pdf",
      }),
      readObjectHeader: async () => Buffer.from("%PDF-1.7\n"),
      sealContractObject: async (key: string) => key + ".sealed-test",
      deleteObject: async () => {},
    });
    const { default: router } = await import("../src/routes/clientDocuments");
    const { default: filesRouter } = await import("../src/routes/files");
    const { runClientContractReminders } =
      await import("../src/jobs/clientContractReminders");
    const all = [
      ...Object.values(models),
      Client,
      FileAsset,
      User,
      Member,
      Role,
      Quotation,
      Notification,
    ].filter((m: any) => m?.init);
    await Promise.all(all.map((m: any) => m.init()));
    const owner = new mongoose.Types.ObjectId(),
      other = new mongoose.Types.ObjectId(),
      memberId = new mongoose.Types.ObjectId(),
      roleId = new mongoose.Types.ObjectId();
    await User.collection.insertMany([
      { _id: owner, name: "Owner", email: "owner@contract.test" },
      { _id: other, name: "Other workspace", email: "other@contract.test" },
    ] as any);
    await Role.collection.insertOne({
      _id: roleId,
      workspaceId: owner,
      accessLevel: "Executive",
      name: "Contract editor",
    } as any);
    await Member.collection.insertOne({
      _id: memberId,
      invitedBy: owner,
      status: "active",
      isDeleted: false,
      name: "Editor",
      role: roleId,
      permissions: [
        {
          module: "contractsProposals",
          permission: { read: true, write: true, update: true, delete: true },
        },
      ],
    } as any);
    const client = await Client.create({
      workspaceId: owner,
      companyName: "Contract Test Client",
      companyNameKey: "contract test client",
    });
    const foreign = await Client.create({
      workspaceId: other,
      companyName: "Other",
      companyNameKey: "other",
    });
    const app = express();
    app.use(express.json());
    app.use("/api/client-documents", router);
    app.use("/api/files", filesRouter);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", r));
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    const token = (id: any, member = false) =>
      jwt.sign(
        {
          id: String(id),
          accountType: member ? "member" : "owner",
          ...(member ? { invitedBy: String(owner) } : {}),
        },
        process.env.JWT_SECRET!,
      );
    const ownerToken = token(owner),
      memberToken = token(memberId, true);
    let serial = 0;
    async function call(
      method: string,
      path: string,
      body?: any,
      auth = ownerToken,
      key?: string,
    ) {
      const response = await fetch(url + "/api" + path, {
        method,
        headers: {
          Authorization: `Bearer ${auth}`,
          "Content-Type": "application/json",
          "Idempotency-Key": key || `test-${++serial}`,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as any };
    }
    const refs = (d: any) => ({
      versionId: d.currentVersion._id,
      expectedDocumentRevision: d.revision,
      expectedVersionRevision: d.currentVersion.revision,
    });
    let d: any;
    try {
      await t.test("create is idempotent and isolates workspaces", async () => {
        const payload = {
          clientId: String(client._id),
          category: "Contract",
          sourceMode: "upload",
          title: "Annual agreement",
          timezone: "Asia/Kolkata",
          startDate: "2026-01-01",
          endDate: "2030-10-31",
        };
        const r = await call(
          "POST",
          "/client-documents",
          payload,
          ownerToken,
          "stable-create",
        );
        assert.equal(r.status, 201, JSON.stringify(r.body));
        d = r.body.document;
        const replay = await call(
          "POST",
          "/client-documents",
          payload,
          ownerToken,
          "stable-create",
        );
        assert.equal(replay.body.document._id, d._id);
        assert.equal(
          (
            await call(
              "POST",
              "/client-documents",
              { ...payload, title: "Different" },
              ownerToken,
              "stable-create",
            )
          ).status,
          409,
        );
        assert.equal(
          (
            await call("POST", "/client-documents", {
              ...payload,
              clientId: String(foreign._id),
            })
          ).status,
          400,
        );
        assert.equal(
          (
            await call(
              "GET",
              `/client-documents/${d._id}`,
              undefined,
              token(other),
            )
          ).status,
          404,
        );
        const list = await call("GET", "/client-documents?q=Annual");
        assert.equal(list.status, 200, JSON.stringify(list.body));
        assert.equal(list.body.pagination.total, 1);
      });
      await t.test(
        "confirmed uploads are required; generic file routes cannot bypass protection",
        async () => {
          const input = {
            ...refs(d),
            role: "original",
            fileName: "contract.pdf",
            mimeType: "application/pdf",
            sizeBytes: 100,
          };
          const upload = await call(
            "POST",
            `/client-documents/${d._id}/upload-url`,
            input,
          );
          assert.equal(upload.status, 200, JSON.stringify(upload.body));
          const fileId = upload.body.fileId;
          assert.equal(
            (
              await call(
                "POST",
                `/client-documents/${d._id}/files/${fileId}/attach`,
                { ...refs(d), role: "original" },
              )
            ).status,
            400,
          );
          assert.equal(
            (
              await call(
                "POST",
                `/client-documents/${d._id}/files/${fileId}/confirm`,
                {},
              )
            ).status,
            200,
          );
          const attach = await call(
            "POST",
            `/client-documents/${d._id}/files/${fileId}/attach`,
            { ...refs(d), role: "original" },
          );
          assert.equal(attach.status, 200, JSON.stringify(attach.body));
          d = attach.body.document;
          assert.equal((await call("GET", `/files/${fileId}/url`)).status, 403);
          assert.equal(
            (await call("DELETE", `/files/${fileId}`, {})).status,
            403,
          );
          assert.equal(
            (await call("GET", "/files?module=contractDocument")).body.files
              .length,
            0,
          );
          assert.equal(
            (
              await call(
                "GET",
                `/client-documents/${d._id}/files/${fileId}/url`,
              )
            ).status,
            200,
          );
        },
      );
      await t.test(
        "cleanup removes old unclaimed uploads but retains claimed originals",
        async () => {
          const input = {
            ...refs(d),
            role: "supporting",
            fileName: "unused.pdf",
            mimeType: "application/pdf",
            sizeBytes: 100,
          };
          const upload = await call(
            "POST",
            `/client-documents/${d._id}/upload-url`,
            input,
          );
          assert.equal(upload.status, 200);
          const old = new Date(Date.now() - 2 * 86400000);
          await FileAsset.collection.updateOne(
            { _id: new mongoose.Types.ObjectId(upload.body.fileId) },
            { $set: { createdAt: old } },
          );
          await models.ClientDocumentFileLink.collection.updateMany(
            { fileId: new mongoose.Types.ObjectId(upload.body.fileId) },
            { $set: { createdAt: old } },
          );
          await FileAsset.collection.updateOne(
            {
              _id: new mongoose.Types.ObjectId(d.currentVersion.originalFileId),
            },
            { $set: { createdAt: old } },
          );
          const { cleanupContractUploads } =
            await import("../src/jobs/clientDocumentCleanup");
          await cleanupContractUploads();
          assert.equal(
            await FileAsset.exists({ _id: upload.body.fileId }),
            null,
          );
          assert.ok(
            await FileAsset.exists({
              _id: d.currentVersion.originalFileId,
              status: "confirmed",
            }),
          );
        },
      );
      await t.test(
        "concurrent edits conflict; sending freezes the version",
        async () => {
          const input = { ...refs(d), title: "Revised agreement" };
          const rs = await Promise.all([
            call("PUT", `/client-documents/${d._id}`, input),
            call("PUT", `/client-documents/${d._id}`, {
              ...input,
              title: "Other edit",
            }),
          ]);
          assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
          d = rs.find((r) => r.status === 200)!.body.document;
          const sent = await call(
            "POST",
            `/client-documents/${d._id}/record-sent`,
            {
              ...refs(d),
              recipient: "client@example.com",
              sentAt: new Date(Date.now() - 60000).toISOString(),
            },
          );
          assert.equal(sent.status, 200, JSON.stringify(sent.body));
          d = sent.body.document;
          assert.equal(d.currentVersion.status, "Sent");
          assert.equal(
            (
              await call("PUT", `/client-documents/${d._id}`, {
                ...refs(d),
                title: "Illegal overwrite",
              })
            ).status,
            409,
          );
        },
      );
      await t.test(
        "signed copy is retained and renewal reminders deliver exactly one in-app occurrence",
        async () => {
          const upload = await call(
            "POST",
            `/client-documents/${d._id}/upload-url`,
            {
              ...refs(d),
              role: "signedEvidence",
              fileName: "signed.pdf",
              mimeType: "application/pdf",
              sizeBytes: 100,
            },
          );
          assert.equal(upload.status, 200, JSON.stringify(upload.body));
          await call(
            "POST",
            `/client-documents/${d._id}/files/${upload.body.fileId}/confirm`,
            {},
          );
          const signed = await call(
            "POST",
            `/client-documents/${d._id}/record-signature`,
            {
              ...refs(d),
              signedFileId: upload.body.fileId,
              signedByName: "Client",
              signedAt: new Date(Date.now() - 30000).toISOString(),
            },
          );
          assert.equal(signed.status, 200, JSON.stringify(signed.body));
          d = signed.body.document;
          assert.equal(d.currentVersion.status, "Signed");
          assert.ok(d.currentVersion.signedFileId);
          const configured = await call(
            "PUT",
            `/client-documents/${d._id}/reminder-settings`,
            {
              ...refs(d),
              enabled: true,
              reminderVersionId: d.currentVersion._id,
              leadDays: [30, 7, 1],
              localTime: "09:00",
              timezone: "Asia/Kolkata",
              recipientIds: [String(owner)],
              channels: ["inApp"],
            },
          );
          assert.equal(configured.status, 200, JSON.stringify(configured.body));
          d = configured.body.document;
          const occurrence: any = await models.ClientContractReminder.findOne({
            documentId: d._id,
            status: "pending",
          });
          assert.ok(occurrence);
          await models.ClientContractReminder.updateOne(
            { _id: occurrence._id },
            {
              $set: {
                dueAt: new Date(Date.now() - 1000),
                nextAttemptAt: new Date(Date.now() - 1000),
              },
            },
          );
          await runClientContractReminders();
          await runClientContractReminders();
          assert.equal(
            await Notification.countDocuments({ _id: occurrence._id }),
            1,
          );
          assert.equal(
            (await models.ClientContractReminder.findById(occurrence._id))
              .status,
            "delivered",
          );
        },
      );
      await t.test(
        "API list, summary and detail agree on expired signed documents",
        async () => {
          const old = await models.ClientDocumentVersion.findById(
            d.currentVersion._id,
          );
          await models.ClientDocumentVersion.updateOne(
            { _id: old._id },
            { $set: { expiresAt: new Date(Date.now() - 1000) } },
          );
          const read = await call("GET", `/client-documents/${d._id}`);
          assert.equal(read.body.document.currentVersion.status, "Expired");
          assert.ok(read.body.document.currentVersion.signed);
          const list = await call("GET", "/client-documents?status=Expired");
          assert.ok(list.body.documents.some((x: any) => x._id === d._id));
          const summary = await call("GET", "/client-documents/summary");
          assert.equal(summary.body.summary.Expired, 1);
          await models.ClientDocumentVersion.updateOne(
            { _id: old._id },
            { $set: { expiresAt: old.expiresAt } },
          );
        },
      );
      await t.test(
        "new revision preserves signed history and active reminder version; archive cancels pending work",
        async () => {
          const old = d.currentVersion;
          const next = await call(
            "POST",
            `/client-documents/${d._id}/versions`,
            { ...refs(d), reason: "Amendment" },
          );
          assert.equal(next.status, 200, JSON.stringify(next.body));
          d = next.body.document;
          assert.equal(d.currentVersion.status, "Draft");
          assert.equal(d.activeReminderVersionId, old._id);
          assert.equal(d.latestSignedVersionId, old._id);
          const historical = await call(
            "GET",
            `/client-documents/${d._id}/versions/${old._id}`,
          );
          assert.equal(historical.body.version.signedFileId, old.signedFileId);
          const renewed = await call(
            "POST",
            `/client-documents/${d._id}/renew`,
            refs(d),
          );
          assert.equal(renewed.status, 200);
          assert.notEqual(renewed.body.document._id, d._id);
          assert.ok(!renewed.body.document.currentVersion.signedFileId);
          const archived = await call(
            "POST",
            `/client-documents/${d._id}/archive`,
            { ...refs(d), reason: "Replaced" },
          );
          assert.equal(archived.status, 200);
          d = archived.body.document;
          assert.equal(
            await models.ClientContractReminder.countDocuments({
              documentId: d._id,
              status: "pending",
            }),
            0,
          );
          assert.equal(
            (await call("GET", "/client-documents")).body.documents.some(
              (x: any) => x._id === d._id,
            ),
            false,
          );
          const restored = await call(
            "POST",
            `/client-documents/${d._id}/restore`,
            refs(d),
          );
          assert.equal(restored.status, 200);
          d = restored.body.document;
          assert.equal(d.reminderSettings.enabled, false);
        },
      );
      await t.test(
        "quotation content is not exposed to a module-only member; access revocation applies",
        async () => {
          const qid = new mongoose.Types.ObjectId();
          await Quotation.collection.insertOne({
            _id: qid,
            workspaceId: owner,
            clientId: client._id,
            quotationNumber: "Q-test",
            currentVersion: 1,
            status: "Accepted",
            signature: { status: "Pending" },
            validUntil: new Date("2030-01-01"),
          } as any);
          const linked = await call("POST", "/client-documents", {
            clientId: String(client._id),
            category: "Proposal",
            sourceMode: "quotation",
            quotationId: String(qid),
            title: "Commercial proposal",
          });
          assert.equal(linked.status, 201, JSON.stringify(linked.body));
          assert.equal(linked.body.document.currentVersion.status, "Sent");
          assert.equal(
            (
              await call(
                "GET",
                `/client-documents/${linked.body.document._id}`,
                undefined,
                memberToken,
              )
            ).status,
            403,
          );
          const list = await call(
            "GET",
            "/client-documents",
            undefined,
            memberToken,
          );
          assert.equal(list.status, 200);
          assert.ok(
            !list.body.documents.some((x: any) => x.sourceMode === "quotation"),
          );
          await Member.updateOne(
            { _id: memberId },
            { $set: { permissions: [] } },
          );
          assert.equal(
            (await call("GET", "/client-documents", undefined, memberToken))
              .status,
            403,
          );
        },
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await mongoose.disconnect();
    }
  },
);
