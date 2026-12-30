import { isSwitchedOff, NOT_AVAILABLE } from "../services/workspaceSwitch";
import { issueEmployeeAccess, validateAccessInput } from '../services/employeeAccess';
import { summarizeHiring } from "../utils/recruitmentHiringStatus";
import {
  interviewSelectionBlocker,
  validInterviewStage,
  validateInterviewStatus,
  syncInterviewStage,
  PENDING_INTERVIEW_STATES,
} from "../services/recruitmentInterviewFlow";
import {
  publicProfile,
  recruitmentUpdates,
  snapshotProfile,
  visibleProfile,
  PROFILE_FIELDS,
} from "../utils/recruitmentProfile";

import { createOfferPdf } from "../services/recruitmentOfferPdf";
import Notification from "../models/Notification";
import { pingRecipients } from "../realtime/socket";
import {
  getEntitlements,
  planLimitsEnforced,
} from "../services/entitlementService";
import { gateDecision } from "../middleware/planGate";
import { Router, Request, Response } from "express";
import crypto from "crypto";
import {
  requireWorkspaceUser,
  requirePermission,
  hasModulePermission,
  modulePermission,
} from "../middleware/auth";
import {
  Job,
  Candidate,
  Application,
  Requisition,
  Settings,
  RecruitmentFile,
  PublicAttempt,
  ResumeGrant,
  Reminder,
} from "../models/Recruitment";
import * as R from "../utils/recruitmentRules";
import TeamMember from "../models/TeamMember";
import User from "../models/User";
import Role from "../models/Role";
import Onboarding from "../models/Onboarding";
import { normalizePermissions } from "../config/modules";
import { assertSeatAvailable } from "../services/entitlementService";
import { createBalancesForNewMember } from "../controllers/leave";
import { getEmailProvider } from "../services/emailProvider";
import { simpleEmailHtml } from "../services/emailLayout";
import { workspaceBrandName } from "../services/emailTemplateRenderer";
import * as storage from "../services/s3Service";

const models: any = {
  jobs: Job,
  candidates: Candidate,
  applications: Application,
  requisitions: Requisition,
};
const wrap =
  (fn: (req: Request, res: Response) => Promise<any>) =>
  async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (e: any) {
      const status =
        e.status ||
        e.statusCode ||
        (e.code === 11000
          ? 409
          : e.name === "VersionError"
            ? 409
            : e.name === "ValidationError"
              ? 400
              : 500);
      if (status === 500) console.error("[recruitment]", e);
      res.status(status).json({
        message:
          status === 500
            ? "Unable to complete recruitment operation."
            : e.code === 11000
              ? "This record already exists."
              : e.name === "VersionError"
                ? "This record changed. Refresh and retry."
                : e.message,
      });
    }
  };
const w = (req: Request) => R.oid((req as any).workspaceId);
const who = (req: Request) => R.oid((req as any).userId);
const guard = (key = "recruitment", action: any = "read") =>
  requirePermission(key, action);
async function get(req: Request, model: any, id: any) {
  const d = await model.findOne({ _id: R.oid(id), workspaceId: w(req) });
  if (!d) R.fail(404, "Record not found.");
  // Legacy applications may predate explicit lifecycle fields.
  if (model === Application && !d.status) d.status = d.stage === "HIRED" ? "HIRED" : "ACTIVE";
  d.$locals.recruitmentBefore=recruitmentActivitySnapshot(d);
  return d;
}
function recruitmentActivitySnapshot(doc:any){
 return {source:doc.source,stage:doc.stage,status:doc.status,employeeLinked:!!doc.employeeId,
  interviews:(doc.interviews||[]).map((i:any)=>({id:String(i._id),stage:i.stage,status:i.status,start:i.start,end:i.end,timezone:i.timezone,type:i.type,participants:(i.participants||[]).map(String),location:i.location,meetingLink:i.meetingLink,feedback:(i.feedback||[]).map((f:any)=>({interviewerId:String(f.interviewerId),recommendation:f.recommendation,comments:f.comments,strengths:f.strengths,concerns:f.concerns,overall:f.overall,at:f.at}))}))};
}
function recruitmentActivityDelta(before:any,after:any){
 const changed=(after.interviews||[]).filter((i:any)=>JSON.stringify(before?.interviews?.find((old:any)=>old.id===i.id))!==JSON.stringify(i));
 return {before:before?{...before,interviews:(before.interviews||[]).filter((i:any)=>changed.some((next:any)=>next.id===i.id))}:null,after:{...after,interviews:changed}};
}
async function audit(req: Request, doc: any, action: string, note = "") {
  const actor =
    (req as any).accountType === "member"
      ? await TeamMember.findById(who(req)).select("name")
      : await User.findById(who(req)).select("name");
  doc.history.push({
    details:recruitmentActivityDelta(doc.$locals.recruitmentBefore,recruitmentActivitySnapshot(doc)),
    actorId: who(req),
    actorName: actor?.name || "Workspace user",
    action,
    stage: doc.stage,
    status: doc.status,
    note: R.text(note, 2000),
  });
}
async function save(req: Request, doc: any, action: string, note = "") {
  await audit(req, doc, action, note);
  const result = await doc.save();
  doc.$locals.recruitmentBefore=recruitmentActivitySnapshot(doc);
  if (
    doc.constructor.modelName === "RecruitmentApplication" &&
    /Interview|Offer|Onboarding/.test(action)
  ) {
    const ids = [
      doc.recruiterId,
      doc.hiringManagerId,
      ...doc.interviews.flatMap((i: any) => i.participants),
    ]
      .filter(Boolean)
      .map(String)
      .filter((id: string) => id !== String(who(req)));
    if (ids.length)
      try {
        const id = R.oid(
          crypto
            .createHash("sha256")
            .update(String(doc._id) + ":" + doc.__v + ":" + action)
            .digest("hex")
            .slice(0, 24),
        );
        await Notification.updateOne(
          { _id: id },
          {
            $setOnInsert: {
              workspaceId: w(req),
              recipientType: "user",
              recipientIds: [...new Set(ids)],
              source: "activity",
              senderType: "system",
              title: action,
              message: "A recruitment application was updated.",
              link: "/dashboard/recruitment?tab=applications",
            },
          },
          { upsert: true },
        );
      } catch (e) {
        console.error("[recruitment notification]", e);
      }
  }
  return result;
}
async function allowed(req: Request, module: string, action: any) {
  if (!(await hasModulePermission(req, module, action)))
    R.fail(403, "You do not have permission for this action.");
}
async function administrator(req: Request) {
  if ((req as any).accountType === "owner") return;
  const m: any = await TeamMember.findById(who(req)).populate(
    "role",
    "accessLevel",
  );
  if (m?.role?.accessLevel !== "Admin")
    R.fail(403, "Owner or Admin approval required.");
}
async function person(req: Request, id: any) {
  if (!id) return undefined;
  const n = R.oid(id);
  if (String(n) === String(w(req))) return n;
  if (
    !(await TeamMember.exists({
      _id: n,
      invitedBy: w(req),
      isDeleted: false,
      status: { $in: ["active", "pending"] },
    }))
  )
    R.fail(400, "Choose a person in this workspace.");
  return n;
}
function jobRecruiters(job: any) {
  return job.recruiterIds ?? (job.recruiterId ? [job.recruiterId] : []);
}

async function recruiterAssignment(req: Request, body: any, current?: any) {
  if (body.recruiterIds === undefined && body.recruiterId === undefined) return {};
  const ids = body.recruiterIds !== undefined
    ? R.list(body.recruiterIds, 100)
    : body.recruiterId ? [body.recruiterId] : [];
  const existing = new Set(current ? jobRecruiters(current).map(String) : []);
  const unique = [...new Set(ids.map((id) => String(R.oid(id))))];
  const recruiterIds = await Promise.all(
    unique.map((id) => existing.has(id) ? R.oid(id) : person(req, id)),
  );
  return { recruiterIds, recruiterId: recruiterIds[0] || null };
}

async function settings(req: Request) {
  return (
    (await Settings.findOne({ workspaceId: w(req) })) ||
    new Settings({ workspaceId: w(req), __v: 0 })
  );
}
async function publicEntitlement(id: any) {
  if (await isSwitchedOff(id, "hrms.recruitment")) R.fail(403, NOT_AVAILABLE);
  if (!planLimitsEnforced()) return;
  const ent = await getEntitlements(String(id));
  const decision = gateDecision(
    { path: "/api/recruitment", method: "GET" } as any,
    ent,
  );
  if (!decision.allow)
    R.fail(403, "Recruitment is unavailable for this workspace.");
}
async function publicLimit(req: Request, key: string) {
  const now = Date.now();
  const hash = crypto
    .createHash("sha256")
    .update(`${req.ip}:${key}:${Math.floor(now / 900000)}`)
    .digest("hex");
  const item = await PublicAttempt.findOneAndUpdate(
    { key: hash },
    {
      $inc: { count: 1 },
      $setOnInsert: { expiresAt: new Date(now + 1800000) },
    },
    { upsert: true, returnDocument: "after" },
  );
  if (item.count > 40)
    R.fail(429, "Too many requests. Please try again later.");
}
function publicJob(d: any) {
  return {
    _id: d._id,
    title: d.title,
    department: d.department,
    location: d.location,
    workMode: d.workMode,
    employmentType: d.employmentType,
    description: d.description,
    responsibilities: d.responsibilities,
    qualifications: d.qualifications,
    requiredSkills: d.requiredSkills,
    benefits: d.benefits,
    requireResume: d.requireResume === true,
    successMessage: d.successMessage || "Your application and resume have been received.",
    afterSubmission: d.afterSubmission || "MESSAGE",
    redirectUrl: d.redirectUrl || "",
    deadline: d.deadline,
  };
}
const hash = (token: string) =>
  crypto.createHash("sha256").update(token).digest("hex");

// Public endpoints expose published job descriptions and token-authorized offers only.

export const getPublicWorkspaceIdJobs = wrap(async (req, res) => {
  await publicLimit(req, "jobs");
  await publicEntitlement(R.oid(req.params.workspaceId));
  res.setHeader("Cache-Control", "no-store");
  const jobs = await Job.find({
    ...(req.query.jobId ? { _id: R.oid(req.query.jobId) } : {}),
    workspaceId: R.oid(req.params.workspaceId),
    status: "OPEN",
    published: true,
    archived: false,
    $or: [{ deadline: null }, { deadline: { $gte: new Date() } }],
  })
    .sort({ createdAt: -1 })
    .limit(100);
  res.json({ items: jobs.map(publicJob) });
});
export const postPublicWorkspaceIdJobsJobIdApply = wrap(async (req, res) => {
  await publicLimit(req, "apply");
  const workspaceId = R.oid(req.params.workspaceId),
    job: any = await Job.findOne({
      _id: R.oid(req.params.jobId),
      workspaceId,
      status: "OPEN",
      published: true,
      archived: false,
    });
  if (!job || (job.deadline && job.deadline < new Date()))
    R.fail(404, "This job is not accepting applications.");
  await publicEntitlement(workspaceId);
  const profile = publicProfile(req.body);
  const mail = profile.email,
    name = profile.name;
  if (req.body.consent !== true)
    R.fail(400, "Consent to process this application is required.");
  let c: any = await Candidate.findOne({ workspaceId, email: mail });
  if (c?.archived || c?.mergedIntoId)
    R.fail(409, "Please contact the recruitment team about your application.");
  if (!c) {
    try {
      c = await Candidate.create({
        workspaceId,
        ...profile,
        profileOrigin: "CAREERS",
        profileSubmittedAt: new Date(),
        source: "Careers page",
        history: [
          {
            action: "Public application received",
            note: "Candidate consent recorded.",
          },
        ],
      });
    } catch (e: any) {
      if (e.code !== 11000) throw e;
      c = await Candidate.findOne({ workspaceId, email: mail });
    }
  }
  const config: any = await Settings.findOne({ workspaceId });
  const created = await Application.updateOne(
    { workspaceId, candidateId: c._id, jobId: job._id },
    {
      $setOnInsert: {
        profileSnapshot: profile,
        profileSubmittedAt: new Date(),
        source: "Careers page",
        stage: "APPLIED",
        status: "ACTIVE",
        archived: false,
        stages: config?.stages || R.DEFAULT_STAGES,
        recruiterId: job.recruiterId,
        hiringManagerId: job.hiringManagerId,
        history: [
          {
            action: "Application received",
            note: "Careers page; consent recorded.",
          },
        ],
      },
    },
    { upsert: true },
  );
  let resumeUploadToken;
  if (created.upsertedId && job.requireResume === true) {
    resumeUploadToken = crypto.randomBytes(32).toString("hex");
    await ResumeGrant.create({
      tokenHash: hash(resumeUploadToken),
      workspaceId,
      candidateId: c._id,
      applicationId: created.upsertedId,
      expiresAt: new Date(Date.now() + 30 * 60000),
    });
  }
  res.setHeader("Cache-Control", "no-store");
  res.status(201).json({
    message: "Your application has been received.",
    resumeUploadToken,
    alreadyRecorded: !created.upsertedId,
    requireResume: job.requireResume === true,
  });
});
export const postOfferView = wrap(async (req, res) => {
  await publicLimit(req, "offer");
  const token = R.text(req.body.token, 100, true);
  const a: any = await Application.findOne({
    "offers.tokenHash": hash(token),
    archived: false,
  }).select("+offers.tokenHash");
  if (!a) R.fail(404, "Offer link is invalid.");
  const o = a.offers.find((x: any) => x.tokenHash === hash(token));
  if (!["SENT", "VIEWED", "ACCEPTED", "REJECTED"].includes(o.status))
    R.fail(409, "This offer is unavailable.");
  if (o.expiresAt < new Date() && !["ACCEPTED", "REJECTED"].includes(o.status))
    R.fail(410, "This offer has expired.");
  const c: any = await Candidate.findOne({
      _id: a.candidateId,
      workspaceId: a.workspaceId,
    }),
    j: any = await Job.findOne({ _id: a.jobId, workspaceId: a.workspaceId });
  if (o.status === "SENT") {
    o.status = "VIEWED";
    a.history.push({ action: "Offer viewed by candidate" });
    await a.save();
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({
    offer: {
      status: o.status,
      version: o.version,
      joiningDate: o.joiningDate,
      expiresAt: o.expiresAt,
      compensation: o.compensation,
      currency: o.currency,
      benefits: o.benefits,
      terms: o.terms,
      probation: o.probation,
      noticeTerms: o.noticeTerms,
    },
    files: await RecruitmentFile.find({
      _id: { $in: o.documentIds || [] },
      workspaceId: a.workspaceId,
      applicationId: a._id,
      offerId: o._id,
      status: "confirmed",
    }).select("_id name mime size"),
    candidate: o.snapshot?.candidate || c?.name,
    job: o.snapshot?.job || j?.title,
  });
});
async function notifyOfferResponse(application: any, offer: any) {
  if (offer.responseSource !== "CANDIDATE_LINK") return;
  const workspaceId = String(application.workspaceId);
  const recipientIds = [workspaceId];
  try {
    if (offer.sentBy && String(offer.sentBy) !== workspaceId) {
      const sender: any = await TeamMember.findOne({
        _id: offer.sentBy, invitedBy: application.workspaceId, isDeleted: { $ne: true }, status: "active",
      }).select("permissions role").populate("role", "accessLevel").lean();
      if (sender && (sender.role?.accessLevel === "Admin" ||
        ["recruitment", "recruitmentOffers"].every(module =>
          modulePermission<{ module: string; permission?: { read?: boolean } }>(sender.permissions, module)?.permission?.read))) {
        recipientIds.push(String(sender._id));
      }
    }
    const notificationId = R.oid(crypto.createHash("sha256").update(`offer-response:${application._id}:${offer._id}`).digest("hex").slice(0, 24));
    const recipientType = recipientIds.length === 1 ? "user" : "explicit-list";
    const accepted = offer.status === "ACCEPTED";
    const result = await Notification.updateOne({ _id: notificationId }, {
      $setOnInsert: {
        workspaceId: application.workspaceId, recipientType, recipientIds, source: "activity", senderType: "system",
        title: accepted ? "Candidate accepted offer" : "Candidate declined offer",
        message: "Open the offer to review the candidate’s response.",
        link: `/dashboard/recruitment?tab=offers&applicationId=${application._id}`,
        meta: { module: "recruitment", entityId: String(application._id), event: accepted ? "offer.accepted" : "offer.declined" },
      },
    }, { upsert: true });
    if (result.upsertedCount) pingRecipients({ recipientType, recipientIds });
  } catch (error) {
    console.error("[recruitment offer response notification]", error);
  }
}
export const postOfferRespond = wrap(async (req, res) => {
  await publicLimit(req, "offer-response");
  const tokenHash = hash(R.text(req.body.token, 100, true));
  res.setHeader("Cache-Control", "no-store");
  const a: any = await Application.findOne({
    "offers.tokenHash": tokenHash,
    archived: false,
  }).select("+offers.tokenHash");
  if (!a) R.fail(404, "Offer link is invalid.");
  const o = a.offers.find((x: any) => x.tokenHash === tokenHash);
  if (!o) R.fail(404, "Offer link is invalid.");
  if (!["ACCEPTED", "REJECTED"].includes(req.body.response))
    R.fail(400, "Choose Accept or Reject.");
  if (o.status === req.body.response) {
    await notifyOfferResponse(a, o);
    res.json({ message: "Response already recorded.", status: o.status });
    return;
  }
  if ((a.status && a.status !== "ACTIVE") || a.stage !== "OFFER" || !["SENT", "VIEWED"].includes(o.status) || o.expiresAt <= new Date())
    R.fail(409, "This offer is no longer open for responses.");
  o.status = req.body.response;
  o.responseAt = new Date();
  o.responseSource = "CANDIDATE_LINK";
  o.responseNote = R.text(req.body.note, 2000);
  if (o.status === "ACCEPTED") a.stage = "OFFER_ACCEPTED";
  a.history.push({
    action: `Candidate ${o.status.toLowerCase()} offer`,
    note: o.responseNote,
  });
  await a.save();
  await notifyOfferResponse(a, o);
  res.json({ message: "Your response has been recorded.", status: o.status });
});
export const postOfferFile = wrap(async (req, res) => {
  await publicLimit(req, "offer-file");
  const a: any = await Application.findOne({
    "offers.tokenHash": hash(R.text(req.body.token, 100, true)),
    archived: false,
  }).select("+offers.tokenHash");
  if (!a) R.fail(404, "Offer link is invalid.");
  const o = a.offers.find((o: any) => o.tokenHash === hash(req.body.token));
  if (
    !["SENT", "VIEWED", "ACCEPTED", "REJECTED"].includes(o.status) ||
    (o.expiresAt < new Date() && !["ACCEPTED", "REJECTED"].includes(o.status))
  )
    R.fail(410, "This offer is unavailable.");
  const id = R.oid(req.body.fileId);
  if (!o.documentIds.map(String).includes(String(id)))
    R.fail(404, "Offer document not found.");
  const file: any = await RecruitmentFile.findOne({
    _id: id,
    workspaceId: a.workspaceId,
    applicationId: a._id,
    offerId: o._id,
    status: "confirmed",
  }).select("+key");
  if (!file) R.fail(404, "Document unavailable.");
  res.setHeader("Cache-Control", "no-store");
  res.json({
    url: await storage.getPresignedDownloadUrl({
      key: file.key,
      downloadFileName: file.name,
    }),
  });
});
export const postOfferPdf = wrap(async (req, res) => {
  await publicLimit(req, "offer-pdf");
  const a: any = await Application.findOne({
    "offers.tokenHash": hash(R.text(req.body.token, 100, true)),
    archived: false,
  }).select("+offers.tokenHash");
  if (!a) R.fail(404, "Offer link is invalid.");
  const offer = a.offers.find((o: any) => o.tokenHash === hash(req.body.token));
  if (
    !["SENT", "VIEWED", "ACCEPTED", "REJECTED"].includes(offer.status) ||
    (offer.expiresAt < new Date() &&
      !["ACCEPTED", "REJECTED"].includes(offer.status))
  )
    R.fail(410, "This offer is unavailable.");
  const c: any = await Candidate.findById(a.candidateId),
    j: any = await Job.findById(a.jobId),
    owner: any = await User.findById(a.workspaceId).select("company name");
  const pdf = await createOfferPdf({
    ...offer.toObject(),
    company:
      offer.snapshot?.company ||
      owner?.company?.name ||
      owner?.name ||
      "Employer",
    candidate: offer.snapshot?.candidate || c?.name || "Candidate",
    email: offer.snapshot?.email || c?.email || "",
    job: offer.snapshot?.job || j?.title || "Position",
    department: offer.snapshot?.department || j?.department,
    location: offer.snapshot?.location || j?.location,
  });
  res.setHeader("Cache-Control", "no-store");
  res
    .type("application/pdf")
    .setHeader(
      "Content-Disposition",
      'attachment; filename="employment-offer.pdf"',
    );
  res.send(pdf);
});

export const getMeta = wrap(async (req, res) => {
  const config = await settings(req);
  const members = await TeamMember.find({
    invitedBy: w(req),
    isDeleted: false,
    status: { $in: ["active", "pending"] },
  })
    .select("_id name email")
    .sort({ name: 1 })
    .limit(1000);
  const owner = await User.findById(w(req)).select("_id name email");
  const offers = await hasModulePermission(req, "recruitmentOffers", "read");
  const roles = (await hasModulePermission(req, "team", "write"))
    ? await Role.find({ workspaceId: w(req), isDeleted: false }).select(
        "_id name",
      )
    : [];
  res.json({
    stages: config.stages,
    sources: config.sources,
    templates: config.templates,
    settingsRevision: config.__v ?? 0,
    people: [...(owner ? [owner] : []), ...members],
    roles,
    offerAccess: offers,
    careersPath: `/careers/${w(req)}`,
  });
});
async function decorate(req: Request, rows: any[]) {
  const canOffer = await hasModulePermission(req, "recruitmentOffers", "read");
  const candidateIds = [
      ...new Set(rows.map((x) => String(x.candidateId || "")).filter(Boolean)),
    ],
    jobIds = [
      ...new Set(rows.map((x) => String(x.jobId || "")).filter(Boolean)),
    ];
  const cs = await Candidate.find({
      _id: { $in: candidateIds },
      workspaceId: w(req),
    }).select(PROFILE_FIELDS.join(" ") + " profileOrigin profileSubmittedAt"),
    js = await Job.find({ _id: { $in: jobIds }, workspaceId: w(req) }).select(
      "title",
    );
  // One grouped query per candidate page. No offer terms or profile contents
  // are loaded for summary badges, and existing records are never rewritten.
  const candidateRows = rows.filter(d => d.email && !d.candidateId);
  const hiringGroups = candidateRows.length ? await Application.aggregate([
    {$match: {workspaceId: candidateRows[0].workspaceId, candidateId: {$in: candidateRows.map(d => d._id)}}},
    {$group: {_id: {candidateId: "$candidateId", stage: "$stage", status: "$status"}, count: {$sum: 1}, hiredAt: {$max: "$hiredAt"}}}
  ]) : [];
  const states = new Map<string, any[]>();
  for (const row of hiringGroups) {
    const key = String(row._id.candidateId);
    if (!states.has(key)) states.set(key, []);
    states.get(key)!.push({stage: row._id.stage, status: row._id.status, count: row.count, hiredAt: row.hiredAt});
  }
  return rows.map((d) => {
    const x = d.toObject ? d.toObject() : { ...d };
    if (d.constructor.modelName === "RecruitmentJob") x.recruiterIds = jobRecruiters(x);
    if (x.candidateId && !x.status) x.status = x.stage === "HIRED" ? "HIRED" : "ACTIVE";
    if (x.candidateId && !x.stages?.length) x.stages = R.DEFAULT_STAGES;
    if (x.email && !x.candidateId) x.hiringSummary = summarizeHiring(states.get(String(x._id)) || []);
    if (!canOffer) {
      delete x.currentSalary;
      delete x.expectedSalary;
      delete x.offers;
      delete x.communications;
    } else
      x.offers = x.offers?.map((o: any) => {
        delete o.tokenHash;
        if (
          ["SENT", "VIEWED", "APPROVED"].includes(o.status) &&
          o.expiresAt < new Date()
        )
          o.status = "EXPIRED";
        return o;
      });
    if (x.candidateId) {
      const candidate = cs.find((c) => String(c._id) === String(x.candidateId));
      x.candidateProfile = visibleProfile(
        x.profileSnapshot || candidate,
        canOffer,
      );
      x.profileSource = x.profileSubmittedAt
        ? "APPLICATION_SUBMISSION"
        : "LEGACY_PROFILE";
      if (x.profileSnapshot)
        x.profileSnapshot = visibleProfile(x.profileSnapshot, canOffer);
    }
    x.candidateName =
      x.profileSnapshot?.name ||
      cs.find((c) => String(c._id) === String(x.candidateId))?.name;
    x.candidateEmail =
      x.profileSnapshot?.email ||
      cs.find((c) => String(c._id) === String(x.candidateId))?.email;
    x.jobTitle = js.find((j) => String(j._id) === String(x.jobId))?.title;
    return x;
  });
}
function filters(req: Request, kind: string) {
  const q: any = {
    workspaceId: w(req),
    archived: req.query.archived === "true" ? true : {$ne: true},
  };
  for (const key of ["candidateId", "jobId", "recruiterId", "hiringManagerId"]) {
    if (!req.query[key]) continue;
    if (kind === "jobs" && key === "recruiterId")
      q.$and = [jobRecruiterMatch(req.query[key])];
    else q[key] = R.oid(req.query[key]);
  }
  for (const key of ["status", "stage", "department", "location", "source"])
    if (req.query[key]) q[key] = R.text(req.query[key], 200);
  if (req.query.talentPool === "true") q.talentPool = true;
  if (req.query.hasOffers === "true") q["offers.0"] = { $exists: true };
  if (req.query.q) {
    const rx = new RegExp(R.escapeRegex(R.text(req.query.q, 100)), "i");
    q.$or = (
      kind === "candidates"
        ? ["name", "email", "phone", "currentDesignation"]
        : kind === "applications"
          ? ["source", "stage"]
          : ["title", "department", "location"]
    ).map((k) => ({ [k]: rx }));
  }
  if (req.query.from || req.query.to) {
    q.createdAt = {};
    if (req.query.from) q.createdAt.$gte = R.date(req.query.from, true);
    if (req.query.to) {
      const end = R.date(req.query.to, true)!;
      end.setUTCHours(23, 59, 59, 999);
      q.createdAt.$lte = end;
    }
  }
  return q;
}
function jobRecruiterMatch(recruiter: unknown) {
  const id = R.oid(recruiter);
  return { $or: [{ recruiterIds: id }, { recruiterIds: { $exists: false }, recruiterId: id }] };
}

function assignedOpenJobs(req: Request, recruiter: unknown) {
  return {
    workspaceId: w(req),
    archived: { $ne: true },
    status: "OPEN",
    ...jobRecruiterMatch(recruiter),
  };
}

async function candidateFilters(req: Request) {
  const query = filters(req, "candidates");
  if (!req.query.jobRecruiterId && !req.query.jobId) return query;
  delete query.jobId;
  const jobMatch: any = req.query.jobRecruiterId
    ? assignedOpenJobs(req, req.query.jobRecruiterId)
    : { workspaceId: w(req), archived: { $ne: true } };
  if (req.query.jobId) jobMatch._id = R.oid(req.query.jobId);
  const jobIds = await Job.distinct("_id", jobMatch);
  const candidateIds = await Application.distinct("candidateId", {
    workspaceId: w(req),
    archived: { $ne: true },
    jobId: { $in: jobIds },
  });
  query._id = { $in: candidateIds };
  return query;
}

async function recordFilters(req: Request, kind: string) {
  if (kind === "applications") return applicationFilters(req);
  if (kind === "candidates") return candidateFilters(req);
  return filters(req, kind);
}

export const getCandidateJobOptions = wrap(async (req, res) => {
  const items = await Job.find(assignedOpenJobs(req, req.query.recruiterId))
    .select("title")
    .sort({ title: 1, _id: 1 })
    .lean();
  res.json({ items });
});

async function applicationFilters(req: Request) {
  const query = filters(req, "applications");
  const jobMatch: any = { workspaceId: w(req) };
  let filterJob = false;
  for (const key of ["department", "location"])
    if (req.query[key]) {
      jobMatch[key] = R.text(req.query[key], 200);
      delete query[key];
      filterJob = true;
    }
  if (filterJob) {
    const jobs = await Job.find(jobMatch).select("_id");
    const ids = jobs.map((j) => j._id);
    if (query.jobId)
      query.jobId = {
        $in: ids.filter((id) => String(id) === String(query.jobId)),
      };
    else query.jobId = { $in: ids };
  }
  return query;
}
export const getRecordsKind = wrap(async (req, res) => {
  const model = models[String(req.params.kind)];
  if (!model) R.fail(404, "Unknown list.");
  const page = Math.floor(R.number(req.query.page || 1, 1, 100000)),
    limit = Math.floor(R.number(req.query.limit || 25, 1, 100));
  const query = await recordFilters(req, String(req.params.kind));
  const [items, total] = await Promise.all([
    model
      .find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    model.countDocuments(query),
  ]);
  res.json({ items: await decorate(req, items), total, page, limit });
});
export const getRecordsKindId = wrap(async (req, res) => {
  const model = models[String(req.params.kind)];
  if (!model) R.fail(404, "Unknown record.");
  const d = await get(req, model, req.params.id);
  const result = (await decorate(req, [d]))[0];
  if (req.params.kind === "candidates") {
    result.applications = await decorate(
      req,
      await Application.find({ workspaceId: w(req), candidateId: d._id })
        .sort({ createdAt: -1 })
        .limit(100),
    );
  }
  res.json(result);
});
async function jobData(req: Request, b: any, current?: any) {
  const data: any = {};
  for (const k of [
    "title",
    "department",
    "designation",
    "location",
    "workMode",
    "employmentType",
    "priority",
    "currency",
  ])
    if (b[k] !== undefined) data[k] = R.text(b[k], 200, k === "title");
  for (const k of [
    "description",
    "responsibilities",
    "qualifications",
    "benefits",
  ])
    if (b[k] !== undefined) data[k] = R.text(b[k], 15000);
  for (const k of [
    "headcount",
    "salaryMin",
    "salaryMax",
    "experienceMin",
    "experienceMax",
  ])
    if (b[k] !== undefined)
      data[k] = R.number(
        b[k],
        k === "headcount" ? 1 : 0,
        k === "headcount" ? 1000 : 1e10,
      );
  if (data.headcount && !Number.isInteger(data.headcount))
    R.fail(400, "Headcount must be a whole number.");
  for (const k of ["requiredSkills", "preferredSkills"])
    if (b[k] !== undefined) data[k] = R.list(b[k]);
  for (const k of ["joiningDate", "deadline"])
    if (b[k] !== undefined) data[k] = R.date(b[k]);
  Object.assign(data, await recruiterAssignment(req, b, current));
  if (b.hiringManagerId !== undefined)
    data.hiringManagerId = (await person(req, b.hiringManagerId)) || null;
  if (b.requireResume !== undefined) {
    if (typeof b.requireResume !== "boolean") R.fail(400, "Require resume upload must be checked or unchecked.");
    data.requireResume = b.requireResume;
  }
  if (b.successMessage !== undefined) data.successMessage = R.text(b.successMessage, 2000) || "Your application and resume have been received.";
  if (b.afterSubmission !== undefined) {
    if (!["MESSAGE", "REDIRECT"].includes(b.afterSubmission || "MESSAGE")) R.fail(400, "Choose Show message or Redirect to URL.");
    data.afterSubmission = b.afterSubmission || "MESSAGE";
  }
  if (b.redirectUrl !== undefined) {
    data.redirectUrl = R.text(b.redirectUrl, 2000);
    if (data.redirectUrl) {
      let url: URL;
      try { url = new URL(data.redirectUrl); } catch { R.fail(400, "Enter a valid redirect URL starting with https:// or http://."); }
      if (!["https:", "http:"].includes(url!.protocol) || url!.username || url!.password) R.fail(400, "Use an HTTP or HTTPS redirect URL without credentials.");
    }
  }
  if (data.afterSubmission === "REDIRECT" && !data.redirectUrl) R.fail(400, "Redirect URL is required when redirecting after submission.");
  return data;
}
async function candidateData(req: Request, b: any) {
  const data: any = {};
  for (const k of [
    "name",
    "phone",
    "location",
    "currentCompany",
    "currentDesignation",
    "source",
    "availability",
  ])
    if (b[k] !== undefined) data[k] = R.text(b[k], 200, k === "name");
  for (const k of ["notes", "education", "experience"])
    if (b[k] !== undefined) data[k] = R.text(b[k], 15000);
  if (b.email !== undefined) data.email = R.email(b.email);
  for (const k of ["skills", "tags"])
    if (b[k] !== undefined) data[k] = R.list(b[k]);
  for (const k of [
    "experienceYears",
    "noticePeriodDays",
    "currentSalary",
    "expectedSalary",
  ])
    if (b[k] !== undefined && b[k] !== "") {
      if (k.includes("Salary")) await allowed(req, "recruitmentOffers", "read");
      data[k] = R.number(b[k], 0, k === "experienceYears" ? 80 : 1e10);
    }
  if (b.recruiterId !== undefined)
    data.recruiterId = (await person(req, b.recruiterId)) || null;
  if (b.talentPool !== undefined) data.talentPool = b.talentPool === true;
  return data;
}
export const postRecordsKind = wrap(async (req, res) => {
  const b = req.body,
    kind = String(req.params.kind);
  let d: any;
  if (kind === "jobs") {
    const data = await jobData(req, b);
    if (!data.title) R.fail(400, "Job title is required.");
    if (
      data.salaryMax < data.salaryMin ||
      data.experienceMax < data.experienceMin
    )
      R.fail(400, "Maximum must be at least minimum.");
    d = new Job({ workspaceId: w(req), createdBy: who(req), ...data });
  } else if (kind === "candidates") {
    const data = await candidateData(req, b);
    if (!data.name || !data.email)
      R.fail(400, "Candidate name and email are required.");
    d = new Candidate({ workspaceId: w(req), createdBy: who(req), ...data });
  } else if (kind === "requisitions") {
    d = new Requisition({
      workspaceId: w(req),
      createdBy: who(req),
      title: R.text(b.title, 200, true),
      department: R.text(b.department),
      location: R.text(b.location),
      headcount: R.number(b.headcount || 1, 1, 1000),
      reason: R.text(b.reason, 5000, true),
    });
  } else if (kind === "applications") {
    const c = await get(req, Candidate, b.candidateId),
      j = await get(req, Job, b.jobId);
    if (
      c.archived ||
      c.mergedIntoId ||
      j.archived ||
      j.status !== "OPEN" ||
      (j.deadline && j.deadline < new Date())
    )
      R.fail(
        409,
        "Choose an active candidate and an open job before its deadline.",
      );
    const config = await settings(req);
    d = new Application({
      workspaceId: w(req),
      createdBy: who(req),
      candidateId: c._id,
      jobId: j._id,
      profileSnapshot: snapshotProfile(c),
      source: R.text(b.source || c.source),
      recruiterId: j.recruiterId,
      hiringManagerId: j.hiringManagerId,
      stages: config.stages,
    });
  } else R.fail(404, "Unknown record type.");
  await save(req, d, "Created");
  res.status(201).json((await decorate(req, [d]))[0]);
});
export const patchRecordsKindId = wrap(async (req, res) => {
  const kind = String(req.params.kind);
  if (!["jobs", "candidates", "requisitions"].includes(kind))
    R.fail(400, "Use application actions.");
  const d = await get(req, models[kind], req.params.id);
  R.revision(d, req.body.revision);
  if (d.archived) R.fail(409, "Restore this record before editing.");
  if (kind === "jobs") {
    d.versions.push({
      at: new Date(),
      title: d.title,
      description: d.description,
      responsibilities: d.responsibilities,
      qualifications: d.qualifications,
      requiredSkills: d.requiredSkills,
      salaryMin: d.salaryMin,
      salaryMax: d.salaryMax,
    });
    const updates = await jobData(req, req.body, d);
    if (d.published && jobRecruiters(d).length && updates.recruiterIds?.length === 0)
      R.fail(400, "Assign at least one recruiter to a published job.");
    Object.assign(d, updates);
    if (d.headcount < (d.hireSlots?.length || 0))
      R.fail(400, "Headcount cannot be lower than completed hires.");
    if (d.salaryMax < d.salaryMin || d.experienceMax < d.experienceMin)
      R.fail(400, "Invalid salary or experience range.");
  } else if (kind === "candidates") {
    const updates = recruitmentUpdates(req.body);
    if (req.body.recruiterId !== undefined)
      updates.recruiterId = (await person(req, req.body.recruiterId)) || null;
    Object.assign(d, updates);
  } else {
    if (!["DRAFT", "REJECTED"].includes(d.status))
      R.fail(409, "Only draft or rejected requests can be edited.");
    d.title = R.text(req.body.title, 200, true);
    d.reason = R.text(req.body.reason, 5000, true);
    d.department = R.text(req.body.department);
    d.location = R.text(req.body.location);
    d.headcount = R.number(req.body.headcount, 1, 1000);
  }
  await save(req, d, "Updated", R.text(req.body.reasonForChange, 2000));
  res.json((await decorate(req, [d]))[0]);
});
export const postRecordsKindIdArchive = wrap(async (req, res) => {
  const m = models[String(req.params.kind)];
  if (!m) R.fail(404, "Unknown record.");
  const d = await get(req, m, req.params.id);
  R.revision(d, req.body.revision);
  d.archived = req.body.restore !== true;
  if (d.published) d.published = false;
  await save(req, d, d.archived ? "Archived" : "Restored", R.text(req.body.note, 2000));
  res.json({ message: "Saved." });
});
export const postJobsIdStatus = wrap(async (req, res) => {
  const d = await get(req, Job, req.params.id);
  R.revision(d, req.body.revision);
  if (d.archived) R.fail(409, "Restore this job first.");
  const next = R.text(req.body.status);
  R.transition(R.JOB_STATES, d.status, next);
  if (next === "OPEN" && !d.description)
    R.fail(400, "Add a job description before opening.");
  d.status = next;
  if (next === "OPEN" && !d.openedAt) d.openedAt = new Date();
  if (next === "CLOSED") d.closedAt = new Date();
  if (next !== "OPEN") d.published = false;
  await save(req, d, "Job status changed", next);
  res.json(d);
});
export const postJobsIdPublish = wrap(async (req, res) => {
  const d = await get(req, Job, req.params.id);
  R.revision(d, req.body.revision);
  if (d.status !== "OPEN" || d.archived)
    R.fail(409, "Only an open job can be published.");
  if (d.deadline && d.deadline < new Date())
    R.fail(409, "Extend the application deadline before publishing.");
  if (req.body.publish === true) {
    Object.assign(d, await recruiterAssignment(req, req.body, d));
    if (!jobRecruiters(d).length)
      R.fail(400, "Assign at least one recruiter before publishing.");
    d.publishedAt = new Date();
  }
  d.published = req.body.publish === true;
  await save(req, d, d.published ? "Published to careers page" : "Unpublished");
  res.json(d);
});
export const postRequisitionsIdAction = wrap(async (req, res) => {
  const d = await get(req, Requisition, req.params.id);
  R.revision(d, req.body.revision);
  if (d.archived) R.fail(409, "Restore this request first.");
  const next = R.text(req.body.status);
  const states: any = {
    DRAFT: ["MANAGER_REVIEW"],
    MANAGER_REVIEW: ["HR_REVIEW", "REJECTED"],
    HR_REVIEW: ["APPROVED", "REJECTED"],
    REJECTED: ["MANAGER_REVIEW"],
  };
  R.transition(states, d.status, next);
  if (next !== "MANAGER_REVIEW") await administrator(req);
  d.status = next;
  await save(
    req,
    d,
    "Requisition status changed",
    next + ": " + R.text(req.body.note, 2000),
  );
  res.json(d);
});
export const postRequisitionsIdCreatejob = wrap(async (req, res) => {
  const d = await get(req, Requisition, req.params.id);
  if (d.status !== "APPROVED" || d.archived)
    R.fail(409, "Approve the request first.");
  let job = await Job.findOne({ workspaceId: w(req), requisitionId: d._id });
  if (!job) {
    job = new Job({
      workspaceId: w(req),
      createdBy: who(req),
      requisitionId: d._id,
      title: d.title,
      department: d.department,
      location: d.location,
      headcount: d.headcount,
    });
    await save(req, job, "Created from approved requisition");
  }
  d.jobId = job._id;
  await save(req, d, "Job linked", String(job._id));
  res.json(job);
});
export const getCandidatesIdDuplicates = wrap(async (req, res) => {
  const c = await get(req, Candidate, req.params.id);
  const matches: any[] = [{ email: c.email }];
  if (c.phone) matches.push({ phone: c.phone });
  if (c.name)
    matches.push({
      name: new RegExp("^" + R.escapeRegex(c.name) + "$", "i"),
    });
  res.json({
    items: await decorate(
      req,
      await Candidate.find({
        workspaceId: w(req),
        _id: { $ne: c._id },
        archived: false,
        $or: matches,
      }).limit(25),
    ),
  });
});
export const postCandidatesIdMerge = wrap(async (req, res) => {
  await administrator(req);
  const source = await get(req, Candidate, req.params.id),
    target = await get(req, Candidate, req.body.targetId);
  if (
    String(source._id) === String(target._id) ||
    source.archived ||
    target.archived
  )
    R.fail(400, "Choose two active, different candidates.");
  const sourceApps = await Application.find({
    workspaceId: w(req),
    candidateId: source._id,
  });
  const targetApps = await Application.find({
    workspaceId: w(req),
    candidateId: target._id,
  });
  if (
    sourceApps.some((a: any) =>
      targetApps.some((b: any) => String(a.jobId) === String(b.jobId)),
    )
  )
    R.fail(
      409,
      "Both candidates applied to the same job. Resolve these applications before merging; history will not be discarded.",
    );
  source.mergedIntoId = target._id;
  await save(req, source, "Merge started", String(target._id));
  for (const a of sourceApps) {
    if (!a.profileSnapshot) a.profileSnapshot = snapshotProfile(source);
    a.candidateId = target._id;
    await save(req, a, "Candidate merged", String(source._id));
  }
  await RecruitmentFile.updateMany(
    { workspaceId: w(req), candidateId: source._id },
    { $set: { candidateId: target._id } },
  );
  // Candidate-supplied profile fields stay unchanged during a merge.
  // Each application's profile snapshot is retained.
  target.tags = [...new Set([...target.tags, ...source.tags])];
  target.notes = [target.notes, source.notes].filter(Boolean).join("\n");
  target.history.push(...source.history);
  await save(
    req,
    target,
    "Candidate merged",
    `Source ${source._id}; email ${source.email}`,
  );
  source.archived = true;
  await save(req, source, "Merge completed", String(target._id));
  res.json({
    message: "Merged; source profile retained as archived history.",
  });
});
export const postCandidatesImport = wrap(async (req, res) => {
  if (!Array.isArray(req.body.rows) || req.body.rows.length > 250)
    R.fail(400, "Import up to 250 rows at a time.");
  const result = [];
  for (const [i, row] of req.body.rows.entries()) {
    try {
      const data = await candidateData(req, row);
      if (!data.name || !data.email)
        R.fail(400, "Name and email are required.");
      const c = new Candidate({
        workspaceId: w(req),
        createdBy: who(req),
        ...data,
      });
      await save(req, c, "Imported");
      result.push({ row: i + 1, status: "created" });
    } catch (e: any) {
      result.push({
        row: i + 1,
        status: "failed",
        message: e.code === 11000 ? "Duplicate email" : e.message,
      });
    }
  }
  res.json({ results: result });
});

export const postApplicationsIdAction = wrap(async (req, res) => {
  const a = await get(req, Application, req.params.id);
  R.revision(a, req.body.revision);
  if (a.archived) R.fail(409, "Restore this application first.");
  const b = req.body,
    action = R.text(b.action, 50, true),
    note = R.text(b.note, 2000);
  if (
    ["REJECTED", "WITHDRAWN", "HIRED"].includes(a.status) &&
    !["reopen"].includes(action)
  )
    R.fail(409, "This application is closed.");
  if (action === "move") {
    if (a.status !== "ACTIVE") R.fail(409, "Resume this application first.");
    const stage = R.text(b.stage, 100, true);
    if (
      !a.stages.includes(stage) ||
      ["SELECTED", "OFFER", "OFFER_ACCEPTED", "HIRED"].includes(stage)
    )
      R.fail(
        400,
        "Use evaluation, offer and onboarding actions for the final stages.",
      );
    if (["OFFER", "OFFER_ACCEPTED"].includes(a.stage))
      R.fail(
        409,
        "Withdraw or resolve the current offer before changing stage.",
      );
    if (!note) R.fail(400, "Explain this stage change.");
    a.stage = stage;
  } else if (action === "hold") {
    a.previousStatus = a.status;
    a.status = "ON_HOLD";
    if (!note) R.fail(400, "A hold reason is required.");
  } else if (action === "resume") {
    if (a.status !== "ON_HOLD") R.fail(409, "Application is not on hold.");
    a.status = "ACTIVE";
  } else if (action === "reject" || action === "withdraw") {
    if (
      a.offers.some((o: any) =>
        [
          "PENDING_APPROVAL",
          "APPROVED",
          "SENDING",
          "SENT",
          "VIEWED",
          "ACCEPTED",
        ].includes(o.status),
      )
    )
      R.fail(409, "Resolve or withdraw the current offer first.");
    if (!note) R.fail(400, "A reason is required.");
    a.status = action === "reject" ? "REJECTED" : "WITHDRAWN";
    a.rejectionReason = note;
  } else if (action === "reopen") {
    if (!["REJECTED", "WITHDRAWN"].includes(a.status) || !note)
      R.fail(
        409,
        "Only rejected/withdrawn applications can reopen, with a reason.",
      );
    a.status = "ACTIVE";
    a.stage = "SCREENING";
  } else if (action === "screen") {
    if (
      a.offers.some(
        (o: any) => !["REJECTED", "WITHDRAWN", "EXPIRED"].includes(o.status),
      )
    )
      R.fail(409, "Resolve the existing offer first.");
    const score = R.number(b.score, 0, 5),
      recommendation = R.text(b.recommendation);
    if (!["SHORTLIST", "REJECT", "HOLD"].includes(recommendation))
      R.fail(400, "Choose a screening recommendation.");
    if (!note) R.fail(400, "Screening notes are required.");
    if (a.screening) a.screeningHistory.push(a.screening);
    a.screening = {
      score,
      recommendation,
      note,
      by: who(req),
      at: new Date(),
    };
    if (recommendation === "SHORTLIST") a.stage = "SHORTLISTED";
    else if (recommendation === "HOLD") a.status = "ON_HOLD";
    else {
      a.status = "REJECTED";
      a.rejectionReason = note;
    }
  } else if (action === "evaluate") {
    if (b.decision === "SELECT") {
      const blocker = interviewSelectionBlocker(a.interviews);
      if (blocker) R.fail(409, blocker);
    }
    if (
      b.decision === "SELECT" &&
      a.screening?.recommendation !== "SHORTLIST" &&
      ![
        "SHORTLISTED",
        "INTERVIEW_1",
        "INTERVIEW_2",
        "FINAL_INTERVIEW",
        "SELECTED",
      ].includes(a.stage)
    )
      R.fail(
        409,
        "Shortlist this application before recording a selection decision.",
      );
    if (!["SELECT", "REJECT", "HOLD"].includes(b.decision) || !note)
      R.fail(400, "Choose a decision and give a reason.");
    if (
      a.offers.some(
        (o: any) => !["REJECTED", "WITHDRAWN", "EXPIRED"].includes(o.status),
      )
    )
      R.fail(409, "Resolve the existing offer first.");
    if (a.evaluation) a.evaluationHistory.push(a.evaluation);
    a.evaluation = {
      decision: b.decision,
      note,
      by: who(req),
      at: new Date(),
    };
    if (b.decision === "SELECT") {
      a.stage = "SELECTED";
      a.selectedAt = new Date();
    } else if (b.decision === "HOLD") a.status = "ON_HOLD";
    else {
      a.status = "REJECTED";
      a.rejectionReason = note;
    }
  } else R.fail(400, "Unknown application action.");
  await save(req, a, action, note);
  res.json((await decorate(req, [a]))[0]);
});
export const getInterviews = wrap(async (req, res) => {
  const q: any = {
    workspaceId: w(req),
    archived: false,
    "interviews.0": { $exists: true },
  };
  if (req.query.jobId) q.jobId = R.oid(req.query.jobId);
  const applications = await decorate(
    req,
    await Application.find(q).sort({ updatedAt: -1 }).limit(1000),
  );
  let items = applications.flatMap((a) =>
    (a.interviews || []).map((i: any) => ({
      ...i,
      applicationId: a._id,
      applicationRevision: a.__v,
      candidateName: a.candidateName,
      jobTitle: a.jobTitle,
    })),
  );
  if (req.query.from)
    items = items.filter(
      (i: any) => new Date(i.start) >= R.date(req.query.from, true)!,
    );
  if (req.query.to)
    items = items.filter(
      (i: any) => new Date(i.start) <= R.date(req.query.to, true)!,
    );
  if (req.query.participantId)
    items = items.filter((i: any) =>
      i.participants.map(String).includes(String(req.query.participantId)),
    );
  res.json({
    items: items.sort(
      (a: any, b: any) => +new Date(a.start) - +new Date(b.start),
    ),
    truncated: applications.length === 1000,
  });
});
async function interviewValues(
  req: Request,
  b: any,
  applicationId: any,
  excludeId?: any,
) {
  const start = R.date(b.start, true)!,
    duration = R.number(b.duration, 15, 480);
  if (duration % 15 !== 0) R.fail(400, "Use 15-minute duration increments.");
  if (start < new Date()) R.fail(400, "Schedule an interview in the future.");
  const end = new Date(+start + duration * 60000);
  const ids = R.list(b.participants, 20);
  if (!ids.length) R.fail(400, "Choose at least one interviewer.");
  const participants = await Promise.all(ids.map((id) => person(req, id)));
  const timezone = R.text(b.timezone || "Asia/Kolkata", 100);
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    R.fail(400, "Invalid timezone.");
  }
  const conflicts = await Application.find({
    workspaceId: w(req),
    archived: false,
    interviews: {
      $elemMatch: {
        participants: { $in: participants },
        start: { $lt: end },
        end: { $gt: start },
        status: { $in: ["SCHEDULED", "CONFIRMED", "RESCHEDULED"] },
      },
    },
  }).select("interviews");
  for (const c of conflicts)
    for (const i of c.interviews)
      if (
        String(i._id) !== String(excludeId) &&
        i.participants.some((x: any) => ids.includes(String(x))) &&
        ["SCHEDULED", "CONFIRMED", "RESCHEDULED"].includes(i.status) &&
        R.overlap(start, end, i.start, i.end)
      )
        R.fail(409, "An interviewer already has an overlapping interview.");
  const link = R.text(b.meetingLink, 2000);
  if (link && !/^https:\/\//.test(link))
    R.fail(400, "Meeting links must use HTTPS.");
  return {
    start,
    end,
    participants,
    timezone,
    type: R.text(b.type || "Video", 100),
    stage: R.text(b.stage || "INTERVIEW_1", 100),
    meetingLink: link,
    location: R.text(b.location, 500),
    instructions: R.text(b.instructions, 5000),
  };
}
export const postApplicationsIdInterviews = wrap(async (req, res) => {
  const a = await get(req, Application, req.params.id);
  R.revision(a, req.body.revision);
  if (
    a.status !== "ACTIVE" ||
    a.archived ||
    ["SELECTED", "OFFER", "OFFER_ACCEPTED", "HIRED"].includes(a.stage)
  )
    R.fail(
      409,
      "Schedule interviews for an active application before recording selection or an offer.",
    );
  const values = await interviewValues(req, req.body, a._id);
  validInterviewStage(a, values.stage, values.type);
  if (req.body.pipelineDrop === true && a.interviews.some((interview: any) =>
    interview.stage === values.stage && PENDING_INTERVIEW_STATES.includes(interview.status),
  ))
    R.fail(409, "This round already has a scheduled interview. Open the interview to review or reschedule it.");
  a.interviews.push(values);
  syncInterviewStage(a);
  if (req.body.pipelineDrop === true && a.stage !== values.stage)
    R.fail(409, "This application has an interview in a later round. Review its interview schedule before moving it back.");
  await save(req, a, "Interview scheduled");
  res.json((await decorate(req, [a]))[0]);
});
export const postApplicationsIdInterviewsInterviewId = wrap(
  async (req, res) => {
    const a = await get(req, Application, req.params.id);
    R.revision(a, req.body.revision);
    if (a.archived) R.fail(409, "Restore the application first.");
    const i = a.interviews.id(R.oid(req.params.interviewId));
    if (!i) R.fail(404, "Interview not found.");
    const b = req.body;
    if (b.action && !["reschedule", "feedback"].includes(b.action))
      R.fail(400, "Unknown interview action.");
    if (b.action === "reschedule") {
      if (
        a.status !== "ACTIVE" ||
        ["SELECTED", "OFFER", "OFFER_ACCEPTED", "HIRED"].includes(a.stage)
      )
        R.fail(
          409,
          "Resume an application in the interview stage before rescheduling.",
        );
      if (["COMPLETED", "CANCELLED"].includes(i.status))
        R.fail(409, "This interview is closed.");
      if (i.feedback.length)
        R.fail(
          409,
          "Feedback has already been recorded. Complete this session and schedule another round instead of changing its time.",
        );
      const values = await interviewValues(req, b, a._id, i._id);
      validInterviewStage(a, values.stage, values.type);
      i.rescheduleHistory.push({
        start: i.start,
        end: i.end,
        timezone: i.timezone,
        stage: i.stage,
        type: i.type,
        at: new Date(),
        by: who(req),
        reason: R.text(b.note, 2000, true),
      });
      Object.assign(i, values);
      i.status = "RESCHEDULED";
    } else if (b.action === "feedback") {
      if (!i.participants.map(String).includes(String(who(req))))
        R.fail(403, "Only assigned interviewers can submit feedback.");
      if (
        !["COMPLETED", "CONFIRMED", "SCHEDULED", "RESCHEDULED"].includes(
          i.status,
        ) ||
        i.start > new Date()
      )
        R.fail(409, "Feedback is available after the interview starts.");
      if (
        i.feedback.some(
          (f: any) => String(f.interviewerId) === String(who(req)),
        )
      )
        R.fail(409, "Feedback is already submitted.");
      if (
        !["STRONG_YES", "YES", "MAYBE", "NO", "STRONG_NO"].includes(
          b.recommendation,
        )
      )
        R.fail(400, "Choose a recommendation.");
      const value: any = {
        interviewerId: who(req),
        recommendation: b.recommendation,
        strengths: R.text(b.strengths, 3000),
        concerns: R.text(b.concerns, 3000),
        comments: R.text(b.comments, 5000),
      };
      for (const k of [
        "overall",
        "technical",
        "communication",
        "competency",
        "behavior",
      ])
        value[k] = R.number(b[k], 1, 5);
      i.feedback.push(value);
    } else {
      if (a.status !== "ACTIVE")
        R.fail(
          409,
          "Resume this application before changing an interview status.",
        );
      const state = R.text(b.status);
      validateInterviewStatus(i, state);
      i.status = state;
    }
    syncInterviewStage(a);
    await save(
      req,
      a,
      "Interview " + (b.action || b.status),
      R.text(b.note, 2000),
    );
    res.json((await decorate(req, [a]))[0]);
  },
);

export const postApplicationsIdOffers = wrap(async (req, res) => {
  const a = await get(req, Application, req.params.id);
  R.revision(a, req.body.revision);
  if (
    a.archived ||
    a.status !== "ACTIVE" ||
    !["SELECTED", "OFFER"].includes(a.stage)
  )
    R.fail(409, "Select the candidate before creating an offer.");
  for (const o of a.offers)
    if (
      ["APPROVED", "SENT", "VIEWED", "PENDING_APPROVAL"].includes(o.status) &&
      o.expiresAt < new Date()
    )
      o.status = "EXPIRED";
  if (
    a.offers.some(
      (o: any) => !["REJECTED", "WITHDRAWN", "EXPIRED"].includes(o.status),
    )
  )
    R.fail(409, "Resolve the existing offer before creating another version.");
  const b = req.body,
    expiry = R.date(b.expiresAt, true)!,
    joining = R.date(b.joiningDate, true)!;
  if (expiry <= new Date() || joining < new Date() || joining < expiry)
    R.fail(
      400,
      "Offer expiry must be in the future and no later than joining.",
    );
  a.offers.push({
    version: a.offers.length + 1,
    joiningDate: joining,
    expiresAt: expiry,
    compensation: R.number(b.compensation, 1),
    currency: R.text(b.currency || "INR", 10, true),
    benefits: R.text(b.benefits, 5000),
    probation: R.text(b.probation, 1000),
    noticeTerms: R.text(b.noticeTerms, 1000),
    terms: R.text(b.terms, 15000, true),
    approverId: (await person(req, b.approverId)) || w(req),
    createdBy: who(req),
  });
  a.stage = "OFFER";
  await save(req, a, "Offer draft created");
  res.json((await decorate(req, [a]))[0]);
});
export const getApplicationsIdOffersOfferIdPdf = wrap(async (req, res) => {
  const a = await get(req, Application, req.params.id),
    offer = a.offers.id(R.oid(req.params.offerId));
  if (!offer) R.fail(404, "Offer not found.");
  const c = await get(req, Candidate, a.candidateId),
    j = await get(req, Job, a.jobId),
    owner: any = await User.findById(w(req)).select("company name");
  const pdf = await createOfferPdf({
    ...offer.toObject(),
    company:
      offer.snapshot?.company ||
      owner?.company?.name ||
      owner?.name ||
      "Employer",
    candidate: offer.snapshot?.candidate || a.profileSnapshot?.name || c.name,
    email: offer.snapshot?.email || a.profileSnapshot?.email || c.email,
    job: offer.snapshot?.job || j.title,
    department: offer.snapshot?.department || j.department,
    location: offer.snapshot?.location || j.location,
  });
  res
    .type("application/pdf")
    .setHeader(
      "Content-Disposition",
      `attachment; filename="offer-v${offer.version}.pdf"`,
    );
  res.send(pdf);
});
export const postApplicationsIdOffersOfferIdAction = wrap(async (req, res) => {
  const a = await get(req, Application, req.params.id);
  R.revision(a, req.body.revision);
  if (a.archived || a.status !== "ACTIVE")
    R.fail(409, "Only active applications can change offers.");
  const o = a.offers.id(R.oid(req.params.offerId));
  if (!o) R.fail(404, "Offer not found.");
  const action = R.text(req.body.action);
  if (action === "record-acceptance") {
    await allowed(req, "recruitment", "update");
    await allowed(req, "recruitmentOffers", "read");
    if (a.stage !== "OFFER" || !["SENT", "VIEWED"].includes(o.status) || !(o.expiresAt > new Date()))
      R.fail(409, "Only a sent, unexpired offer can be recorded as accepted.");
    const note = R.text(req.body.note, 2000, true);
    o.status = "ACCEPTED";
    o.responseAt = new Date();
    o.responseSource = "STAFF";
    o.responseNote = note;
    a.stage = "OFFER_ACCEPTED";
    await save(req, a, "Offer acceptance recorded by staff", note);
    res.json((await decorate(req, [a]))[0]);
    return;
  }
  if (
    o.expiresAt < new Date() &&
    !["ACCEPTED", "REJECTED", "WITHDRAWN"].includes(o.status)
  ) {
    o.status = "EXPIRED";
    await save(req, a, "Offer expired");
    R.fail(409, "Offer expired. Refresh and create a new version.");
  }
  if (action === "submit") {
    R.transition(R.OFFER_STATES, o.status, "PENDING_APPROVAL");
    o.documentIds = (
      await RecruitmentFile.find({
        workspaceId: w(req),
        applicationId: a._id,
        offerId: o._id,
        status: "confirmed",
      }).select("_id")
    ).map((f) => f._id);
    const candidate = await get(req, Candidate, a.candidateId),
      job = await get(req, Job, a.jobId),
      owner: any = await User.findById(w(req)).select("company name");
    const submitted = snapshotProfile(a.profileSnapshot || candidate);
    o.snapshot = {
      candidate: submitted.name,
      email: candidate.email,
      job: job.title,
      department: job.department,
      location: job.location,
      company: owner?.company?.name || owner?.name || "Employer",
    };
    o.status = "PENDING_APPROVAL";
  } else if (action === "approve" || action === "reject") {
    await allowed(req, "recruitmentOffers", "update");
    if (String(who(req)) !== String(o.approverId)) await administrator(req);
    R.transition(
      R.OFFER_STATES,
      o.status,
      action === "approve" ? "APPROVED" : "REJECTED",
    );
    o.status = action === "approve" ? "APPROVED" : "REJECTED";
    o.approvedBy = who(req);
    o.approvedAt = new Date();
    if (action === "reject") o.responseNote = R.text(req.body.note, 2000, true);
  } else if (action === "recover-send") {
    await administrator(req);
    if (o.status !== "SENDING")
      R.fail(409, "This offer is not in a sending state.");
    o.status = "APPROVED";
    o.tokenHash = undefined;
    o.responseNote = R.text(req.body.note, 2000, true);
  } else if (action === "withdraw") {
    if (o.status === "ACCEPTED") await administrator(req);
    else R.transition(R.OFFER_STATES, o.status, "WITHDRAWN");
    o.status = "WITHDRAWN";
    o.responseNote = R.text(req.body.note, 2000, true);
    a.stage = "SELECTED";
  } else if (action === "send") {
    R.transition(R.OFFER_STATES, o.status, "SENT");
    let frontend: URL;
    try {
      frontend = new URL(process.env.CLIENT_URL || "");
      if (!["http:", "https:"].includes(frontend.protocol) || frontend.username || frontend.password || frontend.search || frontend.hash)
        throw new Error("Invalid frontend URL");
    } catch {
      R.fail(503, "Configure CLIENT_URL with the candidate-facing website address before sending offers.");
    }
    const c = await get(req, Candidate, a.candidateId),
      j = await get(req, Job, a.jobId);
    const token = crypto.randomBytes(32).toString("hex");
    frontend.pathname = frontend.pathname.replace(/\/$/, "") + "/recruitment-offer";
    frontend.hash = token;
    const url = frontend.href;
    const recipient = o.snapshot?.email || c.email;
    const name = o.snapshot?.candidate || c.name;
    const title = o.snapshot?.job || j.title;
    const summary = `Hello ${name},\n\nOffer: ${title}\nAnnual compensation: ${o.currency} ${o.compensation}\nJoining date: ${o.joiningDate.toISOString().slice(0, 10)}\n\n${o.terms}`;
    const provider = getEmailProvider();
    o.tokenHash = hash(token);
    o.sentBy = who(req);
    o.status = "SENDING";
    await save(req, a, "Offer sending started");
    try {
      await provider.send({
        workspaceId: String(w(req)),
        to: recipient,
        toName: name,
        subject: `Offer: ${title}`,
        text: `${summary}\n\nReview your offer and choose Accept or Decline: ${url}`,
        html: simpleEmailHtml({
          brandName: await workspaceBrandName(w(req)),
          external: true,
          title: `Offer: ${title}`,
          text: `${summary}\n\nOpen the link below to review the offer, then choose Accept or Decline.`,
          cta: { text: "Review and respond to your offer", url },
          signOff: "",
          reason: "You received this email because an offer was prepared for you.",
        }),
      });
    } catch (error) {
      o.status = "APPROVED";
      o.tokenHash = undefined;
      await save(req, a, "Offer delivery failed", "Confirm delivery with the candidate before attempting another send.");
      throw error;
    }
    o.status = "SENT";
    o.sentAt = new Date();
    o.deliveryMode = provider.name === "log" ? "LOG_ONLY" : "EMAIL";
    await save(req, a, o.deliveryMode === "LOG_ONLY" ? "Offer simulated (development log)" : "Offer sent");
    res.json({
      application: (await decorate(req, [a]))[0],
      deliveryMode: o.deliveryMode,
      message: o.deliveryMode === "LOG_ONLY"
        ? "Development preview created. No email was sent."
        : `Offer email sent to ${recipient}. Waiting for the candidate’s response.`,
      previewLink: o.deliveryMode === "LOG_ONLY" ? url : undefined,
    });
    return;
  } else R.fail(400, "Unknown offer action.");
  await save(req, a, "Offer " + action, R.text(req.body.note, 2000));
  res.json((await decorate(req, [a]))[0]);
});
export const postApplicationsIdCommunicate = wrap(async (req, res) => {
  await allowed(req, "recruitmentOffers", "read");
  const a = await get(req, Application, req.params.id);
  R.revision(a, req.body.revision);
  if (a.archived)
    R.fail(409, "Restore this application before sending a message.");
  const c = await get(req, Candidate, a.candidateId);
  const subject = R.text(req.body.subject, 200, true),
    body = R.text(req.body.body, 15000, true);
  const provider = getEmailProvider();
  const result = await provider.send({
    workspaceId: String(w(req)),
    to: c.email,
    subject,
    text: body,
    html: simpleEmailHtml({
      brandName: await workspaceBrandName(w(req)),
      external: true,
      title: subject,
      text: body,
      signOff: "",
      reason: "You received this email in connection with your job application.",
    }),
  });
  a.communications.push({
    subject,
    body,
    recipient: c.email,
    sentAt: new Date(),
    deliveryMode: provider.name === "log" ? "LOG_ONLY" : "EMAIL",
    messageId: result.messageId,
  });
  await save(
    req,
    a,
    "Communication " + (provider.name === "log" ? "simulated" : "sent"),
    subject,
  );
  await Candidate.updateOne(
    { _id: c._id, workspaceId: w(req) },
    { $set: { lastContactAt: new Date() } },
  );
  res.json({
    message:
      provider.name === "log"
        ? "Development log only; no email delivered."
        : "Email sent.",
  });
});
export const postApplicationsIdHandover = wrap(async (req, res) => {
  await allowed(req, "recruitmentOffers", "read");
  await allowed(req, "team", "write");
  await allowed(req, "onboarding", "write");
  const a = await get(req, Application, req.params.id);
  if (
    a.archived ||
    a.stage !== "OFFER_ACCEPTED" ||
    !a.offers.some((o: any) => o.status === "ACCEPTED")
  )
    R.fail(409, "An accepted offer is required.");
  if (a.employeeId) {
    res.json({
      employeeId: a.employeeId,
      loginAccess: { preserved: true, message: "Existing login access preserved." },
      message: "Already linked to Employee Directory and Onboarding.",
    });
    return;
  }
  const storedCandidate = await get(req, Candidate, a.candidateId);
  const c = snapshotProfile(a.profileSnapshot || storedCandidate);
  let employee: any = await TeamMember.findOne({
    invitedBy: w(req),
    email: c.email,
    isDeleted: false,
  });
  const newEmployee=!employee;
  if (newEmployee && req.body.credentialType) validateAccessInput(req.body);
  if (!employee) {
    const role: any = await Role.findOne({
      _id: R.oid(req.body.roleId),
      workspaceId: w(req),
      isDeleted: false,
    });
    if (!role) R.fail(400, "Choose a valid employee role.");
    await assertSeatAvailable(w(req));
    try {
      employee = await TeamMember.create({
        invitedBy: w(req),
        name: c.name,
        email: c.email,
        role: role._id,
        accessType: "role",
        permissions: await normalizePermissions(role.permissions),
        status: "pending",
        credentialType: "link",
        firstLogin: true,
        isEmployee:true,employeeSince:new Date(),
        employeeCode: "EMP-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
        joiningDate: a.offers.find((o: any) => o.status === "ACCEPTED")
          .joiningDate,
      });
    } catch (e: any) {
      if (e.code !== 11000) throw e;
      employee = await TeamMember.findOne({
        invitedBy: w(req),
        email: c.email,
        isDeleted: false,
      });
      if (!employee) throw e;
    }
  }
  if (!["pending", "active"].includes(employee.status))
    R.fail(
      409,
      "The existing employee is suspended or archived. Resolve their status in Employee Directory.",
    );
  await Onboarding.updateOne(
    { employeeId: employee._id },
    {
      $setOnInsert: {
        workspaceId: w(req),
        employeeId: employee._id,
        contactDetails: {
          personalEmail: c.email,
          alternatePhone: c.phone || "",
        },
        status: "ONBOARDING_IN_PROGRESS",
        address: { city: c.location || "" },
      },
    },
    { upsert: true },
  );
  await createBalancesForNewMember(
    String(w(req)),
    String(employee._id),
    new Date().getFullYear(),
  );
  a.employeeId = employee._id;
  if (!a.joiningPreparationAt) a.joiningPreparationAt = new Date();
  await save(req, a, "Onboarding handover", 'Employee record linked to onboarding.');
  let loginAccess:any={preserved:true,message:'Existing login access preserved.'};
  if(req.body.credentialType && (newEmployee || (!employee.accessIssuedAt && employee.status==='pending' && employee.credentialType==='link'))) {
    try{loginAccess=await issueEmployeeAccess(employee,req.body,who(req));}
    catch(error:any){loginAccess={failed:true,message:error.status?error.message:'Account linked, but access setup needs retry in Employee Profile.'};}
  }
  res.json({
    employeeId: employee._id,
    loginAccess,
    message:
      "Linked to Employee Directory and Onboarding. Existing employees are reused.",
  });
});
export const postApplicationsIdJoined = wrap(async (req, res) => {
  await allowed(req, "employees", "update");
  const a = await get(req, Application, req.params.id);
  R.revision(a, req.body.revision);
  if (a.stage !== "OFFER_ACCEPTED" || !a.employeeId)
    R.fail(409, "Complete onboarding handover first.");
  const o = a.offers.find((o: any) => o.status === "ACCEPTED");
  if (!o || o.joiningDate > new Date())
    R.fail(409, "Joining can only be recorded on or after the joining date.");
  const member: any = await TeamMember.findOne({
    _id: a.employeeId,
    invitedBy: w(req),
    isDeleted: false,
  });
  if (!member) R.fail(409, "Linked employee is unavailable.");
  const onboarding = await Onboarding.findOne({
    employeeId: member._id,
    workspaceId: w(req),
  });
  if (!onboarding || onboarding.status !== "APPROVED")
    R.fail(
      409,
      "Approve the employee in the existing onboarding module before marking hired.",
    );
  const job: any = await get(req, Job, a.jobId);
  const existing = job.hireSlots?.map(String).includes(String(a._id));
  if (!existing) {
    const reserved = await Job.findOneAndUpdate(
      {
        _id: job._id,
        workspaceId: w(req),
        $expr: {
          $lt: [{ $size: { $ifNull: ["$hireSlots", []] } }, "$headcount"],
        },
      },
      { $addToSet: { hireSlots: a._id } },
      { returnDocument: "after" },
    );
    if (!reserved) R.fail(409, "This job has no remaining vacancies.");
  }
  a.stage = "HIRED";
  a.status = "HIRED";
  a.hiredAt = new Date();
  try {
    await save(req, a, "Employee joined");
  } catch (e) {
    if (!existing)
      await Job.updateOne(
        { _id: job._id, workspaceId: w(req) },
        { $pull: { hireSlots: a._id } },
      );
    throw e;
  }
  res.json({ message: "Hiring completed." });
});

export const getFiles = wrap(async (req, res) => {
  const candidate = await get(req, Candidate, req.query.candidateId);
  const items = await RecruitmentFile.find({
    workspaceId: w(req),
    candidateId: candidate._id,
    status: "confirmed",
  })
    .select("-history")
    .sort({ createdAt: -1 });
  const canOffer = await hasModulePermission(req, "recruitmentOffers", "read");
  res.json({ items: items.filter((f) => canOffer || !f.offerId) });
});
export const postFilesUpload = wrap(async (req, res) => {
  const c = await get(req, Candidate, req.body.candidateId);
  if (c.archived) R.fail(409, "Candidate is archived.");
  const name = R.text(req.body.name, 200, true),
    mime = R.text(req.body.mime, 200, true),
    size = R.number(req.body.size, 1, 20 * 1024 * 1024);
  R.documentFile(mime, size, name);
  let applicationId, offerId;
  if (req.body.applicationId) {
    const a = await get(req, Application, req.body.applicationId);
    if (String(a.candidateId) !== String(c._id))
      R.fail(400, "Application must belong to this candidate.");
    applicationId = a._id;
    if (req.body.offerId) {
      await allowed(req, "recruitmentOffers", "update");
      const offer = a.offers.id(R.oid(req.body.offerId));
      if (!offer || offer.status !== "DRAFT")
        R.fail(409, "Offer files can only be attached to a draft.");
      offerId = offer._id;
    }
  }
  const key = storage.buildObjectKey({
    workspaceId: String(w(req)),
    module: "recruitment",
    entityId: String(c._id),
    fileName: name,
  });
  const f = await RecruitmentFile.create({
    workspaceId: w(req),
    candidateId: c._id,
    applicationId,
    offerId,
    name,
    mime,
    size,
    key,
    createdBy: who(req),
  });
  res.json({
    id: f._id,
    url: await storage.getPresignedUploadUrl({ key, contentType: mime }),
    mime,
  });
});
export const postFilesIdConfirm = wrap(async (req, res) => {
  const f: any = await get(req, RecruitmentFile, req.params.id);
  if (f.status === "confirmed") {
    res.json({ message: "File already saved." });
    return;
  }
  if (f.offerId) {
    await allowed(req, "recruitmentOffers", "update");
    const a = await get(req, Application, f.applicationId);
    if (a.offers.id(f.offerId)?.status !== "DRAFT")
      R.fail(
        409,
        "This offer is frozen. Create another version to add documents.",
      );
  }
  if (String(f.createdBy) !== String(who(req)))
    R.fail(403, "Only the uploader can confirm this file.");
  const secret: any = await RecruitmentFile.findById(f._id).select("+key");
  const head = await storage.headObject(secret.key);
  if (!head || head.sizeBytes !== f.size || head.contentType !== f.mime)
    R.fail(400, "File upload is incomplete or does not match.");
  R.fileHeader(f.mime, await storage.readObjectHeader(secret.key, head.etag));
  f.key = await storage.sealContractObject(secret.key, head.etag);
  f.status = "confirmed";
  await save(req, f, "Document uploaded", f.name);
  try {
    await storage.deleteObject(secret.key);
  } catch (e) {
    console.warn("[recruitment] temporary upload cleanup failed");
  }
  res.json({ message: "File saved." });
});
export const getFilesIdUrl = wrap(async (req, res) => {
  const f: any = await get(req, RecruitmentFile, req.params.id);
  if (f.offerId) await allowed(req, "recruitmentOffers", "read");
  if (f.status !== "confirmed") R.fail(404, "File is unavailable.");
  const secret: any = await RecruitmentFile.findById(f._id).select("+key");
  res.json({
    url: await storage.getPresignedDownloadUrl({
      key: secret.key,
      downloadFileName: f.name,
    }),
  });
});
export const getReminders = wrap(async (req, res) => {
  res.json({
    items: await Reminder.find({ workspaceId: w(req) })
      .sort({ dueAt: -1 })
      .limit(100)
      .select("kind dueAt eventAt status deliveryMode lastError completedAt"),
  });
});
export const getSettings = wrap(async (req, res) =>
  res.json(await settings(req)),
);
export const putSettings = wrap(async (req, res) => {
  const config = await settings(req);
  R.revision(config, req.body.revision);
  const stages = R.list(req.body.stages, 30);
  for (const stage of [
    "APPLIED",
    "SCREENING",
    "SHORTLISTED",
    "SELECTED",
    "OFFER",
    "OFFER_ACCEPTED",
    "HIRED",
  ])
    if (!stages.includes(stage))
      R.fail(400, "Required stage missing: " + stage);
  if (stages[0] !== "APPLIED" || stages[stages.length - 1] !== "HIRED")
    R.fail(400, "Stages must start with APPLIED and end with HIRED.");
  if (req.body.remindersEnabled !== undefined)
    config.remindersEnabled = req.body.remindersEnabled === true;
  if (req.body.candidateReminderEmails !== undefined)
    config.candidateReminderEmails = req.body.candidateReminderEmails === true;
  if (req.body.interviewLeadMinutes !== undefined)
    config.interviewLeadMinutes = R.number(
      req.body.interviewLeadMinutes,
      5,
      10080,
    );
  if (req.body.joiningLeadDays !== undefined)
    config.joiningLeadDays = R.number(req.body.joiningLeadDays, 1, 30);
  if (req.body.reminderTimezone !== undefined) {
    const tz = R.text(req.body.reminderTimezone, 100, true);
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
    } catch {
      R.fail(400, "Invalid reminder timezone.");
    }
    config.reminderTimezone = tz;
  }
  config.stages = stages;
  config.sources = R.list(req.body.sources, 100);
  if (!Array.isArray(req.body.templates) || req.body.templates.length > 30)
    R.fail(400, "Use at most 30 communication templates.");
  config.templates = req.body.templates.map((t: any) => ({
    name: R.text(t.name, 100, true),
    subject: R.text(t.subject, 200, true),
    body: R.text(t.body, 15000, true),
  }));
  await save(req, config, "Recruitment settings updated");
  res.json(config);
});
async function statistics(req: Request) {
  const query = await applicationFilters(req);
  delete query.q;
  const apps: any[] = await Application.find(query).lean(),
    jobs: any[] = await Job.find({
      workspaceId: w(req),
      archived: false,
    }).lean();
  const stages: any = {},
    sources: any = {},
    rejections: any = {};
  for (const a of apps) {
    stages[a.stage] = (stages[a.stage] || 0) + 1;
    sources[a.source || "Unknown"] = (sources[a.source || "Unknown"] || 0) + 1;
    if (a.status === "REJECTED")
      rejections[a.rejectionReason || "Unspecified"] =
        (rejections[a.rejectionReason || "Unspecified"] || 0) + 1;
  }
  const reached: Record<string, number> = {};
  for (const a of apps) {
    const stagesSeen = new Set<string>([
      "APPLIED",
      a.stage,
      ...(a.history || []).map((e: any) => e.stage).filter(Boolean),
    ]);
    for (const stage of stagesSeen) reached[stage] = (reached[stage] || 0) + 1;
  }
  const stageConversion = Object.fromEntries(
    Object.entries(reached).map(([stage, count]) => [
      stage,
      {
        reached: count,
        percentOfApplicants: apps.length
          ? Math.round((count / apps.length) * 1000) / 10
          : 0,
      },
    ]),
  );
  const performance = (key: "department" | "location" | "recruiterId") => {
    const result: Record<string, any> = {};
    for (const a of apps) {
      const j = jobs.find((j) => String(j._id) === String(a.jobId));
      const value = String(
        key === "recruiterId"
          ? a.recruiterId || "Unassigned"
          : j?.[key] || "Unassigned",
      );
      result[value] ??= { applications: 0, hired: 0 };
      result[value].applications++;
      if (a.hiredAt) result[value].hired++;
    }
    return result;
  };
  const hired = apps.filter((a) => a.hiredAt),
    mean = (v: number[]) =>
      v.length
        ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10
        : 0;
  const offers = apps.flatMap((a) => a.offers || []),
    interviews = apps.flatMap((a) => a.interviews || []);
  return {
    openJobs: jobs.filter((j) => j.status === "OPEN").length,
    onHoldJobs: jobs.filter((j) => j.status === "ON_HOLD").length,
    closedJobs: jobs.filter((j) => j.status === "CLOSED").length,
    totalApplications: apps.length,
    shortlisted: apps.filter((a) => a.stage === "SHORTLISTED").length,
    screening: apps.filter((a) => a.stage === "SCREENING").length,
    hired: hired.length,
    scheduledInterviews: interviews.filter((i) =>
      ["SCHEDULED", "CONFIRMED", "RESCHEDULED"].includes(i.status),
    ).length,
    completedInterviews: interviews.filter((i) => i.status === "COMPLETED")
      .length,
    pendingOffers: offers.filter(
      (o) =>
        ["SENT", "VIEWED", "PENDING_APPROVAL", "APPROVED"].includes(o.status) &&
        new Date(o.expiresAt) >= new Date(),
    ).length,
    acceptedOffers: offers.filter((o) => o.status === "ACCEPTED").length,
    timeToHireDays: mean(
      hired.map(
        (a) => (+new Date(a.hiredAt) - +new Date(a.appliedAt)) / 86400000,
      ),
    ),
    timeToFillDays: mean(
      hired
        .map((a) => {
          const j = jobs.find((j) => String(j._id) === String(a.jobId));
          return j?.openedAt
            ? (+new Date(a.hiredAt) - +new Date(j.openedAt)) / 86400000
            : NaN;
        })
        .filter(Number.isFinite),
    ),
    stages,
    sources,
    rejections,
    stageConversion,
    departmentPerformance: performance("department"),
    locationPerformance: performance("location"),
    recruiterPerformance: performance("recruiterId"),
    definitions: {
      timeToHire: "Application received to actual hiring completion, in days.",
      timeToFill: "Job first opened to each actual hire; average across hires.",
      stages: "Current-stage counts, not historical conversion rates.",
    },
  };
}
export const getDashboard = wrap(async (req, res) => {
  const stats: any = await statistics(req);
  if (!(await hasModulePermission(req, "recruitmentOffers", "read"))) {
    delete stats.pendingOffers;
    delete stats.acceptedOffers;
  }
  if (!(await hasModulePermission(req, "recruitmentReports", "read"))) {
    delete stats.stageConversion;
    delete stats.departmentPerformance;
    delete stats.locationPerformance;
    delete stats.recruiterPerformance;
  }
  res.json(stats);
});
export const getReports = wrap(async (req, res) =>
  res.json(await statistics(req)),
);
export const getExportKind = wrap(async (req, res) => {
  const kind = String(req.params.kind);
  if (!["candidates", "applications", "jobs"].includes(kind))
    R.fail(400, "Choose candidates, applications or jobs.");
  const rows = await decorate(
    req,
    await models[kind]
      .find(await recordFilters(req, kind))
      .limit(10000),
  );
  const keys =
    kind === "candidates"
      ? ["name", "email", "phone", "location", "experienceYears", "source"]
      : kind === "jobs"
        ? ["title", "department", "location", "status", "headcount"]
        : [
            "candidateName",
            "jobTitle",
            "stage",
            "status",
            "source",
            "appliedAt",
          ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="recruitment-${kind}.csv"`,
  );
  res.send(
    "\uFEFF" +
      [keys, ...rows.map((r) => keys.map((k) => r[k]))]
        .map((row) => row.map(R.csvCell).join(","))
        .join("\r\n"),
  );
});
export const getAudit = wrap(async (req, res) => {
  const page = Math.floor(R.number(req.query.page || 1, 1, 100000)),
    limit = 50;
  const pipelines: any[] = [];
  for (const [kind, model] of Object.entries({
    ...models,
    settings: Settings,
    files: RecruitmentFile,
  }) as any) {
    const records = await model.aggregate([
      { $match: { workspaceId: w(req) } },
      { $unwind: "$history" },
      {
        $project: {
          entityId: "$_id",
          title: { $ifNull: ["$title", "$name"] },
          event: "$history",
        },
      },
      { $sort: { "event.at": -1 } },
      { $limit: page * limit },
    ]);
    pipelines.push(...records.map((r: any) => ({ ...r, kind })));
  }
  pipelines.sort((a, b) => +new Date(b.event.at) - +new Date(a.event.at));
  res.json({
    items: pipelines.slice((page - 1) * limit, page * limit),
    page,
    hasMore: pipelines.length > page * limit,
  });
});

// Candidate list selection uses the same filters as the visible results.
export const getCandidateSelection = wrap(async (req, res) => {
  const items = await Candidate.find(await candidateFilters(req)).select("_id __v").sort({createdAt: -1}).limit(5001).lean();
  if (items.length > 5000) R.fail(422, "Narrow your filters to at most 5,000 candidates before selecting all.");
  res.json({items});
});
async function deleteArchivedCandidate(req: Request, candidate: any) {
  if (!candidate.archived) R.fail(409, "Archive the candidate before deleting.");
  const scope = {workspaceId: w(req), candidateId: candidate._id};
  const applications: any[] = await Application.find(scope);
  if (applications.some(a => a.employeeId || a.status === "HIRED" || a.stage === "HIRED" || a.offers?.length))
    R.fail(409, "This candidate has offers or employee/hiring links. Keep the recruitment record for its hiring history.");
  if (applications.some(a => !a.archived))
    R.fail(409, "Archive this candidate’s linked applications first, then retry deletion.");
  const appIds = applications.map(a => a._id);
  const related = {workspaceId: w(req), $or: [{candidateId: candidate._id}, {applicationId: {$in: appIds}}]};
  const files: any[] = await RecruitmentFile.find(related).select("+key");
  // Delete objects first. On failure keep DB records so cleanup can be retried.
  for (const file of files) if (file.key) await storage.deleteObject(file.key);
  await RecruitmentFile.deleteMany(related);
  await ResumeGrant.deleteMany(related);
  await Reminder.deleteMany({workspaceId: w(req), applicationId: {$in: appIds}});
  await Application.deleteMany({...scope, archived: true, _id: {$in: appIds}});
  const result = await Candidate.deleteOne({_id: candidate._id, workspaceId: w(req), archived: true, __v: candidate.__v});
  if (!result.deletedCount) R.fail(409, "Candidate changed. Refresh before trying again.");
}
export const postCandidateDelete = wrap(async (req, res) => {
  const candidate = await get(req, Candidate, req.params.id);
  R.revision(candidate, req.body.revision);
  await deleteArchivedCandidate(req, candidate);
  res.json({message: "Candidate permanently deleted."});
});
export const postCandidateBulk = wrap(async (req, res) => {
  const {items, action} = req.body;
  if (!["archive", "delete"].includes(action) || !Array.isArray(items) || !items.length || items.length > 50)
    R.fail(400, "Provide an archive/delete action and 1–50 candidates.");
  const ids = items.map((item: any) => R.oid(item?.id));
  if (new Set(ids.map(String)).size !== ids.length) R.fail(400, "Select each candidate only once.");
  const results = [];
  for (let index = 0; index < items.length; index++) {
    let candidate: any;
    try {
      candidate = await get(req, Candidate, ids[index]);
      R.revision(candidate, items[index].revision);
      if (action === "delete") await deleteArchivedCandidate(req, candidate);
      else {
        if (candidate.archived) R.fail(409, "Candidate is already archived.");
        candidate.archived = true;
        await save(req, candidate, "Archived in bulk");
      }
      results.push({id: String(ids[index]), ok: true});
    } catch (e: any) {
      const status = e.status || e.statusCode || (e.name === "VersionError" ? 409 : 500);
      results.push({id: String(ids[index]), name: candidate?.name, ok: false, message: status >= 500 ? "Unable to process candidate. Refresh and retry." : e.message});
    }
  }
  res.json({results});
});
