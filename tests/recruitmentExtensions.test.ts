import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import router from "../src/routes/recruitment";
import {
  Job,
  Candidate,
  Application,
  ResumeGrant,
  RecruitmentFile,
  Settings,
  Reminder,
  PublicAttempt,
} from "../src/models/Recruitment";
import User from "../src/models/User";
import Notification from "../src/models/Notification";
import * as storage from "../src/services/s3Service";
import { createOfferPdf } from "../src/services/recruitmentOfferPdf";
import {
  runRecruitmentReminders,
  reminderDue,
} from "../src/jobs/recruitmentReminders";

test("offer PDF generator creates a real multipage document for long terms", async () => {
  const pdf = await createOfferPdf({
    company: "Cubigent",
    candidate: "Example Candidate",
    email: "candidate@example.test",
    job: "Frontend Engineer",
    version: 1,
    status: "DRAFT",
    currency: "INR",
    compensation: 1200000,
    joiningDate: "2026-12-01",
    expiresAt: "2026-11-20",
    terms: "Review and follow the agreed employment terms. ".repeat(200),
  });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(pdf.length > 2000);
  assert.match(pdf.toString("latin1"), /\/Count [2-9]/);
});
test("joining reminders use 9 AM in the configured timezone", () => {
  assert.equal(
    reminderDue("JOINING", new Date("2026-12-01T00:00:00Z"), {
      joiningLeadDays: 1,
      reminderTimezone: "Asia/Kolkata",
    }).toISOString(),
    "2026-11-30T03:30:00.000Z",
  );
  assert.equal(
    reminderDue("INTERVIEW", new Date("2026-12-01T10:00:00Z"), {
      interviewLeadMinutes: 60,
    }).toISOString(),
    "2026-12-01T09:00:00.000Z",
  );
});

test(
  "recruitment extension API and reminder worker with isolated standalone MongoDB",
  { skip: !process.env.TEST_MONGO_URI },
  async (t) => {
    process.env.JWT_SECRET = "ats-extension-test-secret";
    process.env.ENFORCE_PLAN_LIMITS = "false";
    process.env.EMAIL_DELIVERY_MODE = "log";
    await mongoose.connect(process.env.TEST_MONGO_URI!, {
      dbName: "recruitment_ext_test_" + crypto.randomBytes(6).toString("hex"),
    });
    t.after(async () => {
      if (mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
      }
    });
    await Promise.all(
      [
        User,
        Job,
        Candidate,
        Application,
        ResumeGrant,
        RecruitmentFile,
        Settings,
        Reminder,
        PublicAttempt,
        Notification,
      ].map((m) => m.init()),
    );
    const owner = await User.create({
      name: "Extension Test Owner",
      jobTitle: "HR",
      email: "owner@extension.example",
      password: "TestPassword123!",
      company: { name: "Cubigent" },
    });
    const auth = jwt.sign(
      { id: String(owner._id), accountType: "owner" },
      process.env.JWT_SECRET!,
    );
    const job = await Job.create({
      workspaceId: owner._id,
      title: "Frontend Engineer",
      status: "OPEN",
      published: true,
      description: "Build accessible products.",
    });
    const app = express();
    app.use(express.json());
    app.use("/api/recruitment", router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.on("listening", resolve));
    const base =
      "http://127.0.0.1:" + (server.address() as any).port + "/api/recruitment";
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    async function call(path: string, body?: any, authenticated = false) {
      const r = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          Connection: "close",
          ...(authenticated ? { Authorization: "Bearer " + auth } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    }
    const fakeStorage = new Map<string, Buffer>();
    const module = require("../src/services/s3Service");
    const original: any = {};
    for (const name of [
      "getPresignedUploadUrl",
      "headObject",
      "readObjectHeader",
      "sealContractObject",
      "deleteObject",
    ])
      original[name] = module[name];
    module.getPresignedUploadUrl = async () => "https://example.test/upload";
    module.headObject = async (key: string) =>
      fakeStorage.has(key)
        ? {
            sizeBytes: fakeStorage.get(key)!.length,
            contentType: "application/pdf",
            etag: '"test-etag"',
          }
        : null;
    module.readObjectHeader = async (key: string) => fakeStorage.get(key);
    module.sealContractObject = async (key: string) => {
      const sealed = key + ".sealed";
      fakeStorage.set(sealed, Buffer.from(fakeStorage.get(key)!));
      return sealed;
    };
    module.deleteObject = async (key: string) => {
      fakeStorage.delete(key);
    };
    t.after(() => {
      for (const [key, value] of Object.entries(original)) module[key] = value;
    });
    let receipt: string, fileId: string, application: any;
    await t.test(
      "new applications receive a scoped upload session; repeats do not reopen it",
      async () => {
        const path = `/public/${owner._id}/jobs/${job._id}/apply`;
        const r = await call(path, {
          name: "Applicant",
          email: "applicant@extension.example",
          consent: true, education: "BSc, Example University", experience: "Frontend projects", experienceYears: 0, skills: ["React"],
        });
        assert.equal(r.status, 201);
        receipt = r.data.resumeUploadToken;
        assert.equal(receipt.length, 64);
        const again = await call(path, {
          name: "Applicant",
          email: "applicant@extension.example",
          consent: true, education: "BSc, Example University", experience: "Frontend projects", experienceYears: 0, skills: ["React"],
        });
        assert.equal(again.data.resumeUploadToken, undefined);
        assert.equal(
          await Application.countDocuments({ workspaceId: owner._id }),
          1,
        );
        application = await Application.findOne({ workspaceId: owner._id });
      },
    );
    await t.test(
      "resume intents reject forged sessions, invalid formats and a second file",
      async () => {
        assert.equal(
          (
            await call("/public/resume/upload", {
              token: "forged",
              name: "resume.pdf",
              mime: "application/pdf",
              size: 10,
            })
          ).status,
          404,
        );
        assert.equal(
          (
            await call("/public/resume/upload", {
              token: receipt,
              name: "photo.png",
              mime: "image/png",
              size: 10,
            })
          ).status,
          415,
        );
        const bytes = Buffer.from("%PDF-1.7\nresume");
        const r = await call("/public/resume/upload", {
          token: receipt,
          name: "resume.pdf",
          mime: "application/pdf",
          size: bytes.length,
        });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        fileId = r.data.fileId;
        const file: any = await RecruitmentFile.findById(fileId).select("+key");
        assert.equal(String(file.applicationId), String(application._id));
        assert.equal(file.origin, "PUBLIC_APPLICATION");
        fakeStorage.set(file.key, bytes);
        assert.equal(
          (
            await call("/public/resume/upload", {
              token: receipt,
              name: "other.pdf",
              mime: "application/pdf",
              size: bytes.length,
            })
          ).status,
          409,
        );
      },
    );
    await t.test(
      "confirmation seals the resume and is idempotent",
      async () => {
        const r = await call("/public/resume/confirm", { token: receipt });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.equal(
          (await call("/public/resume/confirm", { token: receipt })).status,
          200,
        );
        const file: any = await RecruitmentFile.findById(fileId).select("+key");
        assert.equal(file.status, "confirmed");
        assert.ok(file.key.endsWith(".sealed"));
        assert.equal(
          (
            await call("/public/resume/upload", {
              token: receipt,
              name: "resume.pdf",
              mime: "application/pdf",
              size: 15,
            })
          ).data.confirmed,
          true,
        );
      },
    );
    await t.test(
      "staff and candidate offer PDFs require the correct authorization",
      async () => {
        const cand = await Candidate.findById(application.candidateId);
        const token = crypto.randomBytes(32).toString("hex");
        application.offers.push({
          version: 1,
          status: "SENT",
          compensation: 900000,
          currency: "INR",
          joiningDate: new Date(Date.now() + 7 * 86400000),
          expiresAt: new Date(Date.now() + 86400000),
          terms: "Agreed employment terms.",
          tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
          snapshot: {
            company: "Cubigent",
            candidate: "Frozen Name",
            email: cand!.email,
            job: "Frozen Job",
          },
        });
        await application.save();
        const offer = application.offers[0];
        const denied = await fetch(
          base + `/applications/${application._id}/offers/${offer._id}/pdf`,
        );
        assert.equal(denied.status, 401);
        const staff = await fetch(
          base + `/applications/${application._id}/offers/${offer._id}/pdf`,
          { headers: { Authorization: "Bearer " + auth, Connection: "close" } },
        );
        assert.equal(staff.status, 200);
        assert.match(staff.headers.get("content-type")!, /application\/pdf/);
        const pub = await fetch(base + "/offer/pdf", {
          method: "POST",
          headers: { "Content-Type": "application/json", Connection: "close" },
          body: JSON.stringify({ token }),
        });
        assert.equal(pub.status, 200);
        const view = await call("/offer/view", { token });
        assert.equal(view.data.candidate, "Frozen Name");
        assert.equal(view.data.job, "Frozen Job");
        assert.equal(
          Buffer.from(await pub.arrayBuffer())
            .subarray(0, 5)
            .toString(),
          "%PDF-",
        );
        assert.equal(
          (await call("/offer/pdf", { token: "forged" })).status,
          404,
        );
      },
    );
    await t.test("email offer links record candidate acceptance and notify the recruiter once", async () => {
      const candidate = await Candidate.create({ workspaceId: owner._id, name: "Email Applicant", email: "email-applicant@example.test" });
      const app = await Application.create({
        workspaceId: owner._id, candidateId: candidate._id, jobId: job._id, status: "ACTIVE", stage: "OFFER",
        offers: [{ version: 1, status: "APPROVED", currency: "INR", compensation: 900000, terms: "Terms & conditions",
          joiningDate: new Date(Date.now() + 86400000 * 7), expiresAt: new Date(Date.now() + 86400000) }],
      });
      const offerId = app.offers[0]._id;
      const path = `/applications/${app._id}/offers/${offerId}/action`;
      const emailModule = require("../src/services/emailProvider");
      const originalProvider = emailModule.getEmailProvider;
      const originalClient = process.env.CLIENT_URL;
      const emails: { to: string; html: string }[] = [];
      emailModule.getEmailProvider = () => ({ name: "test-smtp", send: async (email: typeof emails[number]) => {
        emails.push(email); return { messageId: "test-offer" };
      } });
      process.env.CLIENT_URL = "https://jobs.example.test/";
      try {
        const sent = await call(path, { action: "send", revision: app.__v }, true);
        assert.equal(sent.status, 200, JSON.stringify(sent.data));
        assert.equal(sent.data.deliveryMode, "EMAIL");
        assert.equal(sent.data.previewLink, undefined);
        assert.equal(emails.length, 1);
        assert.equal(emails[0].to, candidate.email);
        assert.match(emails[0].html, /Terms &amp; conditions/);
        const token = emails[0].html.match(/<a href="https:\/\/jobs\.example\.test\/recruitment-offer#([a-f0-9]{64})"/)?.[1];
        assert.ok(token, "the email contains a clickable candidate offer link");
        const view = await call("/offer/view", { token });
        assert.equal(view.status, 200);
        assert.equal(view.data.offer.status, "VIEWED");
        const accepted = await call("/offer/respond", { token, response: "ACCEPTED" });
        assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
        assert.equal(accepted.data.status, "ACCEPTED");
        const repeated = await call("/offer/respond", { token, response: "ACCEPTED" });
        assert.equal(repeated.status, 200);
        const detail = await call(`/records/applications/${app._id}`, undefined, true);
        assert.equal(detail.data.stage, "OFFER_ACCEPTED");
        assert.equal(detail.data.offers[0].responseSource, "CANDIDATE_LINK");
        assert.equal(detail.data.offers[0].tokenHash, undefined);
        assert.equal(await Notification.countDocuments({
          workspaceId: owner._id, recipientIds: owner._id, "meta.event": "offer.accepted",
          link: `/dashboard/recruitment?tab=offers&applicationId=${app._id}`,
        }), 1);
      } finally {
        emailModule.getEmailProvider = originalProvider;
        if (originalClient === undefined) delete process.env.CLIENT_URL;
        else process.env.CLIENT_URL = originalClient;
      }
    });
    await t.test(
      "reminder worker sends one internal notification and skips cancelled occurrences",
      async () => {
        const now = new Date("2026-11-20T04:00:00Z");
        await Settings.create({
          workspaceId: owner._id,
          remindersEnabled: true,
          candidateReminderEmails: false,
          interviewLeadMinutes: 60,
          joiningLeadDays: 1,
        });
        application = await Application.findById(application._id);
        application.status = "ACTIVE";
        application.stage = "INTERVIEW_1";
        application.interviews = [
          {
            type: "Technical",
            stage: "INTERVIEW_1",
            start: new Date(+now + 3600000),
            end: new Date(+now + 7200000),
            status: "SCHEDULED",
            participants: [owner._id],
            timezone: "Asia/Kolkata",
          },
        ];
        await application.save();
        await runRecruitmentReminders(now);
        await runRecruitmentReminders(now);
        assert.equal(await Reminder.countDocuments({ status: "DONE" }), 1);
        assert.equal(
          await Notification.countDocuments({ title: "Interview reminder" }),
          1,
        );
        application = await Application.findById(application._id);
        application.interviews.push({
          type: "HR",
          stage: "INTERVIEW_2",
          start: new Date(+now + 3 * 3600000),
          end: new Date(+now + 4 * 3600000),
          status: "SCHEDULED",
          participants: [owner._id],
        });
        await application.save();
        await runRecruitmentReminders(now);
        application = await Application.findById(application._id);
        application.interviews[1].status = "CANCELLED";
        await application.save();
        await runRecruitmentReminders(new Date(+now + 2 * 3600000));
        assert.equal(await Reminder.countDocuments({ status: "DONE" }), 1);
        assert.equal(await Reminder.countDocuments({ status: "SKIPPED" }), 1);
      },
    );
  },
);
