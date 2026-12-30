import mongoose, { Schema } from "mongoose";

const O = Schema.Types.ObjectId;

/**
 * A private e-signature link sent to a client for one document version.
 * Only a SHA-256 hash of the link token is stored, so a database leak cannot be used to sign.
 */
const schema = new Schema(
  {
    workspaceId: { type: O, required: true },
    documentId: { type: O, required: true },
    versionId: { type: O, required: true },
    tokenHash: { type: String, required: true, unique: true },
    signerName: String,
    signerEmail: { type: String, required: true },
    message: String,
    status: {
      type: String,
      enum: ["pending", "processing", "signed", "revoked", "expired"],
      default: "pending",
    },
    expiresAt: { type: Date, required: true },
    viewedAt: Date,
    signedAt: Date,
    signerIp: String,
    signerUserAgent: String,
    createdBy: O,
    createdByModel: String,
  },
  { timestamps: true },
);
schema.index({ workspaceId: 1, documentId: 1, versionId: 1, status: 1 });

export const ClientDocumentSignRequest =
  (mongoose.models.ClientDocumentSignRequest as mongoose.Model<any>) ||
  mongoose.model<any>("ClientDocumentSignRequest", schema);

/** The company-side signature for one version. Kept out of the version document so list/detail payloads stay small. */
const signatureSchema = new Schema(
  {
    workspaceId: { type: O, required: true },
    documentId: { type: O, required: true },
    versionId: { type: O, required: true, unique: true },
    name: { type: String, required: true },
    email: String,
    signedAt: { type: Date, required: true },
    ip: String,
    imageDataUrl: { type: String, required: true },
    signerId: O,
    signerModel: String,
  },
  { timestamps: true },
);

export const ClientDocumentSignature =
  (mongoose.models.ClientDocumentSignature as mongoose.Model<any>) ||
  mongoose.model<any>("ClientDocumentSignature", signatureSchema);
