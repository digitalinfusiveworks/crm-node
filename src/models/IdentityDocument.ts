import mongoose, { Document, Schema } from 'mongoose';

export const DOCUMENT_TYPES = ['PAN', 'AADHAAR', 'DRIVING_LICENCE', 'PASSPORT'] as const;
export type DocumentType = typeof DOCUMENT_TYPES[number];
export const MANDATORY_DOCUMENT_TYPES: DocumentType[] = ['PAN', 'AADHAAR'];

export const VERIFICATION_STATUSES = ['PENDING', 'VERIFIED', 'REJECTED', 'CORRECTION_REQUIRED', 'NOT_APPLICABLE'] as const;
export type VerificationStatus = typeof VERIFICATION_STATUSES[number];

export interface IIdentityDocument extends Document {
  workspaceId: mongoose.Types.ObjectId;
  employeeId:  mongoose.Types.ObjectId; // ref TeamMember
  documentType: DocumentType;

  documentNumberMasked:    string; // e.g. "XXXXX1234F" — always safe to return to any authorized viewer
  documentNumberEncrypted: string; // AES-256-GCM ciphertext — never decrypted by any route today

  fileId: mongoose.Types.ObjectId; // ref FileAsset (module: 'identityDocument') — the uploaded scan/photo (front side)
  fileIdBack?: mongoose.Types.ObjectId | null; // ref FileAsset — back-side scan. Required for AADHAAR only; unused for other types.

  status: VerificationStatus;
  correctionReason?: string;
  verifiedBy?:      mongoose.Types.ObjectId;
  verifiedByModel?: 'User' | 'TeamMember';
  verifiedAt?:      Date | null;

  // Driving Licence-specific (spec section "Driving Licence — Optional")
  issuingState?: string;
  validFrom?:    Date | null;
  validUntil?:   Date | null;

  // Passport-specific (spec section "Passport — Optional")
  issueDate?:      Date | null;
  expiryDate?:      Date | null;
  issuingCountry?: string;

  createdAt: Date;
  updatedAt: Date;
}

const IdentityDocumentSchema = new Schema<IIdentityDocument>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    employeeId:  { type: Schema.Types.ObjectId, ref: 'TeamMember', required: true },
    documentType: { type: String, enum: DOCUMENT_TYPES, required: true },

    documentNumberMasked:    { type: String, required: true },
    documentNumberEncrypted: { type: String, required: true },

    fileId: { type: Schema.Types.ObjectId, ref: 'FileAsset', required: true },
    fileIdBack: { type: Schema.Types.ObjectId, ref: 'FileAsset', default: null },

    status: { type: String, enum: VERIFICATION_STATUSES, default: 'PENDING' },
    correctionReason: { type: String, default: '' },
    verifiedBy:      { type: Schema.Types.ObjectId, default: null },
    verifiedByModel: { type: String, enum: ['User', 'TeamMember'], default: null },
    verifiedAt:      { type: Date, default: null },

    issuingState: { type: String, default: null },
    validFrom:    { type: Date, default: null },
    validUntil:   { type: Date, default: null },

    issueDate:      { type: Date, default: null },
    expiryDate:      { type: Date, default: null },
    issuingCountry: { type: String, default: null },
  },
  { timestamps: true }
);

// One record per document type per employee — a re-upload updates this
// record in place (see controllers/onboarding.ts uploadDocument) rather than
// inserting a new row, so verification history stays attached to one place.
IdentityDocumentSchema.index({ employeeId: 1, documentType: 1 }, { unique: true });

export default mongoose.model<IIdentityDocument>('IdentityDocument', IdentityDocumentSchema);