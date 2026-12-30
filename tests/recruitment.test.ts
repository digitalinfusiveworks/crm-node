import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import * as rules from "../src/utils/recruitmentRules";
import router from "../src/routes/recruitment";
import {
  Job,
  Candidate,
  Application,
  Settings,
  Requisition,
  RecruitmentFile,
  PublicAttempt,
} from "../src/models/Recruitment";
import User from "../src/models/User";
import Role from "../src/models/Role";
import TeamMember from "../src/models/TeamMember";
import Onboarding from "../src/models/Onboarding";

test("ATS rules prevent invalid transitions, unsafe search patterns, bad ratings and stale revisions", () => {
  assert.throws(() => rules.transition(rules.JOB_STATES, "DRAFT", "CLOSED"));
  assert.throws(() => rules.transition(rules.OFFER_STATES, "DRAFT", "SENT"));
  assert.throws(() => rules.revision({ __v: 2 }, 1));
  assert.throws(() => rules.number(-1, 0, 5));
  assert.throws(() => rules.number("NaN", 0, 5));
  assert.throws(() => rules.email("bad-address"));
  assert.equal(rules.email(" Candidate@Example.com "), "candidate@example.com");
  assert.equal(new RegExp(rules.escapeRegex("[")).test("["), true);
  assert.equal(
    rules.overlap(new Date(0), new Date(10), new Date(10), new Date(20)),
    false,
  );
  assert.equal(
    rules.overlap(new Date(0), new Date(11), new Date(10), new Date(20)),
    true,
  );
  assert.equal(rules.csvCell("=1+1"), '"\'=1+1"');
  assert.throws(() => rules.documentFile("image/png", 100, "photo.png"));
  assert.throws(() => rules.documentFile("application/pdf", 100, "photo.jpg"));
  assert.throws(() =>
    rules.fileHeader("application/pdf", Buffer.from("<html>bad</html>")),
  );
  rules.documentFile("application/pdf", 100, "resume.pdf");
  rules.fileHeader("application/pdf", Buffer.from("%PDF-1.7"));
});

test(
  "ATS standalone MongoDB workflow, workspace isolation, permission checks and candidate offer response",
  { skip: !process.env.TEST_MONGO_URI },
  async (t) => {
    process.env.JWT_SECRET = "recruitment-test-only-secret";
    process.env.ENFORCE_PLAN_LIMITS = "false";
    process.env.EMAIL_DELIVERY_MODE = "log";
    process.env.CLIENT_URL = "http://localhost:5173";
    // Use a new randomly named database, never the database named in the supplied URI.
    await mongoose.connect(process.env.TEST_MONGO_URI!, {
      dbName: "recruitment_test_" + crypto.randomBytes(6).toString("hex"),
    });
    t.after(async () => {
      if (mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
      }
    });
    await Promise.all(
      [
        Job,
        Candidate,
        Application,
        Settings,
        Requisition,
        RecruitmentFile,
        PublicAttempt,
        User,
        Role,
        TeamMember,
        Onboarding,
      ].map((m) => m.init()),
    );
    const owner = await User.create({
      name: "ATS owner",
      jobTitle: "HR",
      email: "owner@ats-test.example",
      password: "TestPassword123!",
    });
    const other = await User.create({
      name: "Other owner",
      jobTitle: "HR",
      email: "other@ats-test.example",
      password: "TestPassword123!",
    });
    const role = await Role.create({
      workspaceId: owner._id,
      name: "New employee",
      accessLevel: "Executive",
      permissions: [],
    });
    const member = await TeamMember.create({
      invitedBy: owner._id,
      name: "Unprivileged member",
      email: "member@ats-test.example",
      role: role._id,
      accessType: "custom",
      permissions: [],
      status: "active",
    });
    const token = jwt.sign(
      { id: String(owner._id), accountType: "owner" },
      process.env.JWT_SECRET!,
    );
    const otherToken = jwt.sign(
      { id: String(other._id), accountType: "owner" },
      process.env.JWT_SECRET!,
    );
    const memberToken = jwt.sign(
      {
        id: String(member._id),
        accountType: "member",
        invitedBy: String(owner._id),
      },
      process.env.JWT_SECRET!,
    );
    const app = express();
    app.use(express.json());
    app.use("/api/recruitment", router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.on("listening", r));
    const address = server.address() as any;
    const base = `http://127.0.0.1:${address.port}/api/recruitment`;
    async function call(
      method: string,
      path: string,
      body?: any,
      auth: string | null = token,
    ) {
      const r = await fetch(base + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          Connection: "close",
          ...(auth ? { Authorization: "Bearer " + auth } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await r.json();
      return { status: r.status, data };
    }
    let job: any,
      candidate: any,
      application: any,
      offer: any,
      responseToken: string;
    try {
      await t.test(
        "unauthenticated and ungranted staff cannot read recruitment",
        async () => {
          assert.equal(
            (await call("GET", "/records/jobs", undefined, null)).status,
            401,
          );
          assert.equal(
            (await call("GET", "/records/jobs", undefined, memberToken)).status,
            403,
          );
        },
      );
      await t.test(
        "job drafts require descriptions and publishing exposes only public fields",
        async () => {
          let r = await call("POST", "/records/jobs", {
            title: "Frontend Engineer",
            department: "Engineering",
            headcount: 1,
            recruiterId: String(owner._id),
          });
          assert.equal(r.status, 201, JSON.stringify(r.data));
          job = r.data;
          assert.equal(
            (
              await call("POST", `/jobs/${job._id}/status`, {
                revision: job.__v,
                status: "OPEN",
              })
            ).status,
            400,
          );
          r = await call("PATCH", `/records/jobs/${job._id}`, {
            revision: job.__v,
            description: "Build accessible React applications.",
          });
          assert.equal(r.status, 200, JSON.stringify(r.data));
          job = r.data;
          r = await call("POST", `/jobs/${job._id}/status`, {
            revision: job.__v,
            status: "OPEN",
          });
          assert.equal(r.status, 200);
          job = r.data;
          r = await call("POST", `/jobs/${job._id}/publish`, {
            revision: job.__v,
            publish: true,
            recruiterIds: [String(owner._id)],
          });
          assert.equal(r.status, 200);
          job = r.data;
          const publicJobs = await call(
            "GET",
            `/public/${owner._id}/jobs`,
            undefined,
            null,
          );
          assert.equal(publicJobs.data.items.length, 1);
          assert.equal(publicJobs.data.items[0].recruiterId, undefined);
          assert.equal(publicJobs.data.items[0].history, undefined);
          assert.equal(
            (
              await call(
                "GET",
                `/records/jobs/${job._id}`,
                undefined,
                otherToken,
              )
            ).status,
            404,
          );
        },
      );
      await t.test(
        "public application records consent and reapplication does not duplicate profiles",
        async () => {
          const path = `/public/${owner._id}/jobs/${job._id}/apply`;
          assert.equal(
            (
              await call(
                "POST",
                path,
                { name: "Candidate", email: "candidate@ats-test.example" },
                null,
              )
            ).status,
            400,
          );
          const payload = {
            name: "Candidate",
            email: "candidate@ats-test.example",
            consent: true, education: "BSc, Example University", experience: "Frontend projects", experienceYears: 0, skills: ["React"],
          };
          assert.equal((await call("POST", path, payload, null)).status, 201);
          assert.equal((await call("POST", path, payload, null)).status, 201);
          assert.equal(
            await Candidate.countDocuments({ workspaceId: owner._id }),
            1,
          );
          assert.equal(
            await Application.countDocuments({ workspaceId: owner._id }),
            1,
          );
          candidate = (await call("GET", "/records/candidates")).data.items[0];
          application = (await call("GET", "/records/applications")).data
            .items[0];
          assert.equal(
            (
              await call("POST", "/records/candidates", {
                name: "Duplicate",
                email: "CANDIDATE@ats-test.example",
              })
            ).status,
            409,
          );
          assert.equal(
            (
              await call("POST", "/records/applications", {
                candidateId: candidate._id,
                jobId: job._id,
              })
            ).status,
            409,
          );
        },
      );
      await t.test(
        "screening saves audit history and stale updates are rejected",
        async () => {
          const r = await call(
            "POST",
            `/applications/${application._id}/action`,
            {
              revision: application.__v,
              action: "screen",
              score: 4,
              recommendation: "SHORTLIST",
              note: "Skills and experience fit.",
            },
          );
          assert.equal(r.status, 200, JSON.stringify(r.data));
          const stale = application.__v;
          application = r.data;
          assert.equal(application.stage, "SHORTLISTED");
          assert.equal(application.screening.score, 4);
          assert.ok(application.history.length >= 2);
          assert.equal(
            (
              await call("POST", `/applications/${application._id}/action`, {
                revision: stale,
                action: "hold",
                note: "stale",
              })
            ).status,
            409,
          );
        },
      );
      await t.test(
        "interviews reject overlaps and prevent premature feedback",
        async () => {
          const payload = {
            revision: application.__v,
            type: "Technical",
            stage: "INTERVIEW_1",
            start: new Date(Date.now() + 86400000).toISOString(),
            duration: 60,
            timezone: "Asia/Kolkata",
            participants: [String(owner._id)],
          };
          let r = await call(
            "POST",
            `/applications/${application._id}/interviews`,
            payload,
          );
          assert.equal(r.status, 200, JSON.stringify(r.data));
          application = r.data;
          r = await call(
            "POST",
            `/applications/${application._id}/interviews`,
            { ...payload, revision: application.__v },
          );
          assert.equal(r.status, 409, JSON.stringify(r.data));
          r = await call(
            "POST",
            `/applications/${application._id}/interviews/${application.interviews[0]._id}`,
            {
              revision: application.__v,
              action: "feedback",
              overall: 4,
              technical: 4,
              communication: 4,
              competency: 4,
              behavior: 4,
              recommendation: "YES",
            },
          );
          assert.equal(r.status, 409);
        },
      );
      await t.test(
        "offers require selection and approval before a real candidate response",
        async () => {
          const payload = {
            joiningDate: new Date(Date.now() + 7 * 86400000).toISOString(),
            expiresAt: new Date(Date.now() + 2 * 86400000).toISOString(),
            compensation: 1200000,
            currency: "INR",
            terms: "Annual compensation and standard employment terms.",
          };
          assert.equal(
            (
              await call("POST", `/applications/${application._id}/offers`, {
                revision: application.__v,
                ...payload,
              })
            ).status,
            409,
          );
          // Simulate an elapsed interview in this disposable test database.
          await Application.updateOne({ _id: application._id }, { $set: { "interviews.0.start": new Date(Date.now() - 7200000), "interviews.0.end": new Date(Date.now() - 3600000) } });
          let completed = await call("POST", `/applications/${application._id}/interviews/${application.interviews[0]._id}`, { revision: application.__v, status: "COMPLETED" });
          assert.equal(completed.status, 200, JSON.stringify(completed.data)); application = completed.data;
          completed = await call("POST", `/applications/${application._id}/interviews/${application.interviews[0]._id}`, { revision: application.__v, action: "feedback", overall: 4, technical: 4, communication: 4, competency: 4, behavior: 4, recommendation: "YES" });
          assert.equal(completed.status, 200, JSON.stringify(completed.data)); application = completed.data;
          let r = await call(
            "POST",
            `/applications/${application._id}/action`,
            {
              revision: application.__v,
              action: "evaluate",
              decision: "SELECT",
              note: "Approved by hiring team.",
            },
          );
          assert.equal(r.status, 200);
          application = r.data;
          r = await call("POST", `/applications/${application._id}/offers`, {
            revision: application.__v,
            ...payload,
          });
          assert.equal(r.status, 200, JSON.stringify(r.data));
          application = r.data;
          offer = application.offers[0];
          assert.equal(
            (
              await call(
                "POST",
                `/applications/${application._id}/offers/${offer._id}/action`,
                { revision: application.__v, action: "send" },
              )
            ).status,
            409,
          );
          for (const action of ["submit", "approve"]) {
            r = await call(
              "POST",
              `/applications/${application._id}/offers/${offer._id}/action`,
              { revision: application.__v, action },
            );
            assert.equal(r.status, 200, JSON.stringify(r.data));
            application = r.data;
          }
          r = await call(
            "POST",
            `/applications/${application._id}/offers/${offer._id}/action`,
            { revision: application.__v, action: "send" },
          );
          assert.equal(r.status, 200, JSON.stringify(r.data));
          assert.equal(r.data.deliveryMode, "LOG_ONLY");
          responseToken = r.data.previewLink.split("#")[1];
          assert.equal(r.data.application.offers[0].tokenHash, undefined);
          r = await call("POST", "/offer/view", { token: responseToken }, null);
          assert.equal(r.status, 200, JSON.stringify(r.data));
          assert.equal(r.data.offer.status, "VIEWED");
          r = await call(
            "POST",
            "/offer/respond",
            { token: responseToken, response: "ACCEPTED" },
            null,
          );
          assert.equal(r.status, 200, JSON.stringify(r.data));
          assert.equal(
            (
              await call(
                "POST",
                "/offer/respond",
                { token: responseToken, response: "ACCEPTED" },
                null,
              )
            ).status,
            200,
          );
          assert.equal(
            (await call("POST", "/offer/view", { token: "forged-token" }, null))
              .status,
            404,
          );
          application = (
            await call("GET", `/records/applications/${application._id}`)
          ).data;
          assert.equal(application.stage, "OFFER_ACCEPTED");
        },
      );
      await t.test(
        "handover reuses employee records and hiring requires approved onboarding",
        async () => {
          const path = `/applications/${application._id}/handover`;
          let r = await call("POST", path, { roleId: String(role._id) });
          assert.equal(r.status, 200, JSON.stringify(r.data));
          const employeeId = r.data.employeeId;
          assert.equal(
            (await call("POST", path, { roleId: String(role._id) })).status,
            200,
          );
          assert.equal(
            await TeamMember.countDocuments({
              invitedBy: owner._id,
              email: candidate.email,
            }),
            1,
          );
          assert.equal(await Onboarding.countDocuments({ employeeId }), 1);
          application = (
            await call("GET", `/records/applications/${application._id}`)
          ).data;
          assert.equal(
            (
              await call("POST", `/applications/${application._id}/joined`, {
                revision: application.__v,
              })
            ).status,
            409,
          );
          await Application.updateOne(
            { _id: application._id, "offers._id": offer._id },
            {
              $set: { "offers.$.joiningDate": new Date(Date.now() - 86400000) },
            },
          );
          assert.equal(
            (
              await call("POST", `/applications/${application._id}/joined`, {
                revision: application.__v,
              })
            ).status,
            409,
          );
          await Onboarding.updateOne(
            { employeeId },
            { $set: { status: "APPROVED" } },
          );
          r = await call("POST", `/applications/${application._id}/joined`, {
            revision: application.__v,
          });
          assert.equal(r.status, 200, JSON.stringify(r.data));
          assert.equal(
            (await Application.findById(application._id))?.status,
            "HIRED",
          );
        },
      );
      await t.test(
        "reports and CSV export reflect persisted records",
        async () => {
          const r = await call("GET", "/reports");
          assert.equal(r.status, 200);
          assert.equal(r.data.hired, 1);
          assert.equal(r.data.totalApplications, 1);
          const response = await fetch(base + "/export/candidates", {
            headers: { Connection: "close", Authorization: "Bearer " + token },
          });
          assert.equal(response.status, 200);
          assert.match(await response.text(), /candidate@ats-test.example/);
        },
      );
      await t.test(
        "settings keep required stages and reject stale updates",
        async () => {
          let r = await call("GET", "/settings");
          const config = r.data;
          assert.equal(
            (
              await call("PUT", "/settings", {
                revision: config.__v || 0,
                stages: ["APPLIED", "HIRED"],
                sources: [],
                templates: [],
              })
            ).status,
            400,
          );
          r = await call("PUT", "/settings", {
            revision: config.__v || 0,
            stages: rules.DEFAULT_STAGES,
            sources: ["Referral", "Direct"],
            templates: [
              {
                name: "Acknowledgement",
                subject: "Application received",
                body: "Thank you for applying.",
              },
            ],
          });
          assert.equal(r.status, 200, JSON.stringify(r.data));
          assert.equal(
            (
              await call("PUT", "/settings", {
                revision: -1,
                stages: rules.DEFAULT_STAGES,
                sources: [],
                templates: [],
              })
            ).status,
            409,
          );
        },
      );
      await t.test(
        "approved requisitions create one linked job on repeated requests",
        async () => {
          let r = await call("POST", "/records/requisitions", {
            title: "QA Engineer",
            department: "Engineering",
            headcount: 1,
            reason: "Test coverage for new releases",
          });
          assert.equal(r.status, 201);
          let request = r.data;
          assert.equal(
            (await call("POST", `/requisitions/${request._id}/create-job`))
              .status,
            409,
          );
          for (const status of ["MANAGER_REVIEW", "HR_REVIEW", "APPROVED"]) {
            r = await call("POST", `/requisitions/${request._id}/action`, {
              revision: request.__v,
              status,
            });
            assert.equal(r.status, 200, JSON.stringify(r.data));
            request = r.data;
          }
          const first = await call(
            "POST",
            `/requisitions/${request._id}/create-job`,
          );
          const second = await call(
            "POST",
            `/requisitions/${request._id}/create-job`,
          );
          assert.equal(first.status, 200);
          assert.equal(second.status, 200);
          assert.equal(first.data._id, second.data._id);
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  },
);
