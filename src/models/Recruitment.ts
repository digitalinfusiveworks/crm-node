import mongoose, { Schema } from "mongoose";
import { DEFAULT_STAGES } from "../utils/recruitmentRules";
const O = Schema.Types.ObjectId;
const event = new Schema(
  {
    at: { type: Date, default: Date.now },
    actorId: O,
    actorName: String,
    action: String,
    stage: String,
    status: String,
    note: String,
    details: Schema.Types.Mixed,
  },
  { _id: false },
);
const base = {
  workspaceId: { type: O, required: true },
  createdBy: O,
  archived: { type: Boolean, default: false },
  history: { type: [event], default: [] },
};
function model(name: string, fields: any, indexes: any[] = []) {
  const s = new Schema(
    { ...base, ...fields },
    { timestamps: true, optimisticConcurrency: true },
  );
  for (const [key, options] of indexes) s.index(key, options);
  return mongoose.model<any>(name, s);
}
export const Job = model(
  "RecruitmentJob",
  {
    title: { type: String, required: true },
    department: String,
    designation: String,
    location: String,
    workMode: { type: String, default: "On-site" },
    employmentType: { type: String, default: "Full-Time" },
    headcount: { type: Number, default: 1 },
    priority: { type: String, default: "Normal" },
    recruiterId: O,
    recruiterIds: { type: [O], default: undefined },
    hiringManagerId: O,
    salaryMin: Number,
    salaryMax: Number,
    currency: { type: String, default: "INR" },
    experienceMin: Number,
    experienceMax: Number,
    requiredSkills: [String],
    preferredSkills: [String],
    description: String,
    responsibilities: String,
    qualifications: String,
    benefits: String,
    joiningDate: Date,
    deadline: Date,
    status: {
      type: String,
      enum: ["DRAFT", "OPEN", "ON_HOLD", "CLOSED"],
      default: "DRAFT",
    },
    published: { type: Boolean, default: false },
    publishedAt: Date,
    requireResume: { type: Boolean, default: false },
    successMessage: { type: String, default: "Your application has been received." },
    afterSubmission: { type: String, enum: ["MESSAGE", "REDIRECT"], default: "MESSAGE" },
    redirectUrl: { type: String, default: "" },
    openedAt: Date,
    closedAt: Date,
    requisitionId: O,
    versions: { type: [Schema.Types.Mixed], default: [] },
    hireSlots: [O],
  },
  [
    [
      { workspaceId: 1, requisitionId: 1 },
      {
        unique: true,
        partialFilterExpression: { requisitionId: { $type: "objectId" } },
      },
    ],
    [{ workspaceId: 1, status: 1, recruiterIds: 1 }, {}],
  ],
);
export const Requisition = model("RecruitmentRequisition", {
  title: { type: String, required: true },
  department: String,
  location: String,
  headcount: Number,
  reason: String,
  status: { type: String, default: "DRAFT" },
  jobId: O,
});
export const Candidate = model(
  "RecruitmentCandidate",
  {
    profileOrigin: { type: String, default: "STAFF" },
    profileSubmittedAt: Date,
    name: { type: String, required: true },
    email: { type: String, required: true, lowercase: true },
    phone: String,
    location: String,
    skills: [String],
    experienceYears: { type: Number, default: 0 },
    education: String,
    experience: String,
    currentCompany: String,
    currentDesignation: String,
    noticePeriodDays: Number,
    currentSalary: Number,
    expectedSalary: Number,
    compensationCurrency: String,
    source: String,
    recruiterId: O,
    tags: [String],
    notes: String,
    talentPool: { type: Boolean, default: false },
    availability: String,
    lastContactAt: Date,
    mergedIntoId: O,
  },
  [
    [{ workspaceId: 1, email: 1 }, { unique: true }],
    [{ workspaceId: 1, name: 1 }, {}],
  ],
);
const feedback = new Schema({
  interviewerId: O,
  overall: Number,
  technical: Number,
  communication: Number,
  competency: Number,
  behavior: Number,
  strengths: String,
  concerns: String,
  recommendation: String,
  comments: String,
  at: { type: Date, default: Date.now },
});
const interview = new Schema({
  type: String,
  stage: String,
  start: { type: Date, required: true },
  end: { type: Date, required: true },
  timezone: { type: String, default: "Asia/Kolkata" },
  participants: [O],
  meetingLink: String,
  location: String,
  instructions: String,
  status: { type: String, default: "SCHEDULED" },
  feedback: { type: [feedback], default: [] },
  rescheduleHistory: { type: [Schema.Types.Mixed], default: [] },
});
const offer = new Schema({
  version: Number,
  documentIds: [O],
  status: { type: String, default: "DRAFT" },
  joiningDate: Date,
  expiresAt: Date,
  compensation: Number,
  currency: String,
  benefits: String,
  probation: String,
  noticeTerms: String,
  terms: String,
  approverId: O,
  approvedBy: O,
  approvedAt: Date,
  createdBy: O,
  sentAt: Date,
  sentBy: O,
  responseAt: Date,
  responseSource: { type: String, enum: ["CANDIDATE_LINK", "STAFF"] },
  responseNote: String,
  tokenHash: { type: String, select: false },
  deliveryMode: String,
  snapshot: Schema.Types.Mixed,
});
const submittedProfile = new Schema({
  name: String, email: String, phone: String, location: String, skills: [String],
  experienceYears: Number, education: String, experience: String, currentCompany: String,
  currentDesignation: String, noticePeriodDays: Number, currentSalary: Number,
  expectedSalary: Number, availability: String, compensationCurrency: String,
}, { _id: false });
export const Application = model(
  "RecruitmentApplication",
  {
    profileSnapshot: { type: submittedProfile, default: undefined },
    profileSubmittedAt: Date,
    candidateId: { type: O, required: true },
    jobId: { type: O, required: true },
    source: String,
    recruiterId: O,
    hiringManagerId: O,
    stage: { type: String, default: "APPLIED" },
    status: {
      type: String,
      enum: ["ACTIVE", "ON_HOLD", "REJECTED", "WITHDRAWN", "HIRED"],
      default: "ACTIVE",
    },
    previousStatus: String,
    stages: [String],
    appliedAt: { type: Date, default: Date.now },
    selectedAt: Date,
    hiredAt: Date,
    rejectionReason: String,
    screening: Schema.Types.Mixed,
    screeningHistory: { type: [Schema.Types.Mixed], default: [] },
    evaluationHistory: { type: [Schema.Types.Mixed], default: [] },
    evaluation: Schema.Types.Mixed,
    interviews: { type: [interview], default: [] },
    offers: { type: [offer], default: [] },
    employeeId: O,
    joiningPreparationAt: Date,
    communications: {
      type: [
        new Schema({
          subject: String,
          body: String,
          recipient: String,
          sentAt: Date,
          deliveryMode: String,
          messageId: String,
        }),
      ],
      default: [],
    },
  },
  [
    [{ workspaceId: 1, candidateId: 1, jobId: 1 }, { unique: true }],
    [{ workspaceId: 1, status: 1, stage: 1 }, {}],
    [{ workspaceId: 1, jobId: 1, archived: 1 }, {}],
  ],
);
export const Settings = model(
  "RecruitmentSettings",
  {
    reminderTimezone: { type: String, default: "Asia/Kolkata" },
    remindersEnabled: { type: Boolean, default: false },
    candidateReminderEmails: { type: Boolean, default: false },
    interviewLeadMinutes: { type: Number, default: 60 },
    joiningLeadDays: { type: Number, default: 1 },
    stages: { type: [String], default: DEFAULT_STAGES },
    sources: {
      type: [String],
      default: ["Careers page", "Referral", "LinkedIn", "Agency", "Direct"],
    },
    templates: {
      type: [new Schema({ name: String, subject: String, body: String })],
      default: [],
    },
  },
  [[{ workspaceId: 1 }, { unique: true }]],
);
export const RecruitmentFile = model(
  "RecruitmentFile",
  {
    candidateId: O,
    origin: { type: String, default: "STAFF" },
    applicationId: O,
    offerId: O,
    name: String,
    mime: String,
    size: Number,
    key: { type: String, select: false },
    status: { type: String, default: "pending" },
  },
  [[{ workspaceId: 1, candidateId: 1 }, {}]],
);
export const PublicAttempt = mongoose.model<any>(
  "RecruitmentPublicAttempt",
  new Schema({
    key: { type: String, unique: true },
    count: { type: Number, default: 0 },
    expiresAt: { type: Date, index: { expires: 0 } },
  }),
);

export const ResumeGrant = mongoose.model<any>(
  "RecruitmentResumeGrant",
  new Schema(
    {
      tokenHash: { type: String, unique: true, required: true },
      workspaceId: O,
      candidateId: O,
      applicationId: O,
      fileId: O,
      expiresAt: { type: Date, index: { expires: 0 } },
      state: { type: String, default: "NEW" },
      leaseUntil: Date,
      confirmationToken: String,
    },
    { timestamps: true },
  ),
);
export const Reminder = mongoose.model<any>(
  "RecruitmentReminder",
  new Schema(
    {
      workspaceId: { type: O, index: true },
      key: { type: String, unique: true },
      applicationId: O,
      itemId: O,
      kind: String,
      eventAt: Date,
      dueAt: { type: Date, index: true },
      status: { type: String, default: "PENDING" },
      leaseUntil: Date,
      deliveryMode: String,
      lastError: String,
      completedAt: Date,
    },
    { timestamps: true },
  ),
);
