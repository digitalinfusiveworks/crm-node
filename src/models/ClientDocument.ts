import FileAsset from './FileAsset';
import mongoose, { Schema } from "mongoose";
const O = Schema.Types.ObjectId;
const mixed = Schema.Types.Mixed;
function model(name: string, fields: any, indexes: any[] = []) {
  const schema = new Schema(fields, { timestamps: true });
  indexes.forEach(([keys, options]) => schema.index(keys, options || {}));
  return mongoose.model<any>(name, schema);
}
export const ClientDocument = model(
  "ClientDocument",
  {
    workspaceId: { type: O, required: true },
    clientId: { type: O, required: true },
    documentNumber: { type: String, required: true },
    title: { type: String, required: true },
    description: String,
    category: {
      type: String,
      enum: ["Proposal", "Contract", "SOW", "NDA", "ServiceAgreement"],
      required: true,
    },
    sourceMode: {
      type: String,
      enum: ["upload", "quotation"],
      default: "upload",
    },
    ownerId: O,
    ownerModel: String,
    createdBy: O,
    createdByModel: String,
    currentVersionId: O,
    currentVersionNumber: { type: Number, default: 1 },
    latestSignedVersionId: O,
    parentDocumentId: O,
    renewedFromDocumentId: O,
    activeReminderVersionId: O,
    reminderSettings: mixed,
    scheduleRevision: { type: Number, default: 0 },
    revision: { type: Number, default: 1 },
    archivedAt: { type: Date, default: null },
    archivedBy: O,
    archiveReason: String,
  },
  [
    [{ workspaceId: 1, documentNumber: 1 }, { unique: true }],
    [{ workspaceId: 1, clientId: 1, archivedAt: 1, updatedAt: -1 }],
    [{ workspaceId: 1, category: 1, archivedAt: 1, updatedAt: -1 }],
  ],
);
export const ClientDocumentVersion = model(
  "ClientDocumentVersion",
  {
    workspaceId: O,
    clientId: O,
    documentId: O,
    versionNumber: Number,
    revision: { type: Number, default: 1 },
    executionStatus: {
      type: String,
      enum: ["Draft", "Sent", "Signed"],
      default: "Draft",
    },
    quotationId: O,
    quotationVersion: Number,
    quotationSnapshot: mixed,
    originalFileId: O,
    supportingFileIds: [O],
    signedFileId: O,
    titleSnapshot: String,
    categorySnapshot: String,
    clientSnapshot: mixed,
    startDate: String,
    endDate: String,
    timezone: { type: String, default: "Asia/Kolkata" },
    expiresAt: Date,
    emailDispatch: mixed,
    sentAt: Date,
    recordedSentAt: Date,
    sentBy: O,
    recipientSnapshot: mixed,
    signedAt: Date,
    recordedSignedAt: Date,
    signedByName: String,
    signedByEmail: String,
    companySignedAt: Date,
    companySignedByName: String,
    recordedBy: O,
    lockedAt: Date,
    changeReason: String,
    createdBy: O,
    createdByModel: String,
  },
  [
    [{ workspaceId: 1, documentId: 1, versionNumber: 1 }, { unique: true }],
    [{ workspaceId: 1, executionStatus: 1, expiresAt: 1 }],
  ],
);
export const ClientDocumentEvent = model(
  "ClientDocumentEvent",
  {
    workspaceId: O,
    documentId: O,
    versionId: O,
    action: String,
    actorId: O,
    actorModel: String,
    actorName: String,
    detail: mixed,
    text: String,
    deletedAt: Date,
    editedAt: Date,
    editHistory: [mixed],
    requestId: String,
  },
  [[{ workspaceId: 1, documentId: 1, createdAt: -1, _id: -1 }]],
);
export const ClientDocumentFileLink = model(
  "ClientDocumentFileLink",
  {
    workspaceId: O,
    documentId: O,
    versionId: O,
    fileId: O,
    uploadKey: String,
    confirmationToken: String,
    confirmationLease: Date,
    role: { type: String, enum: ["original", "supporting", "signedEvidence"] },
    claimedAt: Date,
    unlinkedAt: Date,
  },
  [
    [{ fileId: 1, versionId: 1, role: 1 }, { unique: true }],
    [{ workspaceId: 1, documentId: 1 }],
  ],
);
export const ClientContractReminder = model(
  "ClientContractReminder",
  {
    workspaceId: O,
    documentId: O,
    versionId: O,
    scheduleRevision: Number,
    recipientId: O,
    channel: { type: String, default: "inApp" },
    leadDays: Number,
    dueAt: Date,
    nextAttemptAt: Date,
    status: {
      type: String,
      enum: [
        "pending",
        "processing",
        "delivered",
        "cancelled",
        "skipped",
        "failed",
      ],
      default: "pending",
    },
    attempts: { type: Number, default: 0 },
    leaseUntil: Date,
    leaseToken: String,
    deliveredAt: Date,
    lastError: String,
    notificationId: O,
  },
  [
    [
      {
        documentId: 1,
        versionId: 1,
        scheduleRevision: 1,
        recipientId: 1,
        channel: 1,
        leadDays: 1,
      },
      { unique: true },
    ],
    [{ status: 1, nextAttemptAt: 1, dueAt: 1 }],
  ],
);
export const ClientDocumentOperation = model(
  "ClientDocumentOperation",
  {
    workspaceId: O,
    actorId: O,
    operation: String,
    key: String,
    fingerprint: String,
    result: mixed,
    expiresAt: Date,
  },
  [
    [{ workspaceId: 1, actorId: 1, operation: 1, key: 1 }, { unique: true }],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
);
export const ClientDocumentCounter = model(
  "ClientDocumentCounter",
  { workspaceId: O, year: Number, seq: { type: Number, default: 0 } },
  [[{ workspaceId: 1, year: 1 }, { unique: true }]],
);
export default ClientDocument;

export async function initializeClientDocuments() {
  await Promise.all(
    [
      FileAsset,
      ClientDocument,
      ClientDocumentVersion,
      ClientDocumentEvent,
      ClientDocumentFileLink,
      ClientContractReminder,
      ClientDocumentOperation,
      ClientDocumentCounter,
    ].map((m) => m.init()),
  );
}
