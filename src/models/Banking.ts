import mongoose, { Schema } from 'mongoose';
import { CURRENCIES } from './User';

const objectId = Schema.Types.ObjectId;
const actor = new Schema({
  id: { type: objectId, required: true },
  model: { type: String, enum: ['User', 'TeamMember'], required: true },
  name: String,
}, { _id: false });

const account = new Schema({
  workspaceId: { type: objectId, required: true, index: true },
  label: { type: String, required: true },
  bankName: { type: String, required: true },
  type: { type: String, enum: ['Current', 'Savings', 'Other'], required: true },
  currency: { type: String, enum: CURRENCIES, required: true },
  lastFour: { type: String, required: true },
  archivedAt: Date,
  archivedBy: actor,
  createdBy: { type: actor, required: true },
  updatedBy: actor,
}, { timestamps: true });

const row = new Schema({
  sourceRow: { type: Number, required: true },
  bookingDate: { type: String, required: true },
  valueDate: String,
  signedMinor: { type: Number, required: true },
  balanceMinor: Number,
  reference: String,
  description: String,
});

const audit = new Schema({
  action: { type: String, enum: ['opened', 'finalized', 'reopened'], required: true },
  at: { type: Date, required: true },
  by: { type: actor, required: true },
  reason: String,
  version: { type: Number, required: true },
  digest: String,
  matched: Number,
  exceptions: Number,
  matchedNetMinor: Number,
  exceptionNetMinor: Number,
}, { _id: false });

const statement = new Schema({
  workspaceId: { type: objectId, required: true },
  accountId: { type: objectId, required: true },
  currency: { type: String, enum: CURRENCIES, required: true },
  fileDigest: { type: String, required: true },
  identityDigest: { type: String, required: true },
  format: { type: Schema.Types.Mixed, required: true },
  formatDigest: { type: String, required: true },
  start: { type: String, required: true },
  end: { type: String, required: true },
  openingMinor: { type: Number, required: true },
  closingMinor: { type: Number, required: true },
  creditMinor: { type: Number, required: true },
  debitMinor: { type: Number, required: true },
  rowCount: { type: Number, required: true },
  rows: { type: [row], select: false, required: true },
  status: { type: String, enum: ['preview', 'committed', 'withdrawn'], required: true },
  withdrawnAt: Date,
  withdrawnBy: actor,
  withdrawalReason: String,
  committedAt: Date,
  committedBy: actor,
  previewExpiresAt: Date,
  accountFieldsVerified: Boolean,
  createdBy: { type: actor, required: true },
  periodStatus: { type: String, enum: ['open', 'finalized'] },
  periodVersion: { type: Number, default: 0, required: true },
  periodAudit: { type: [audit], default: [], select: false },
}, { timestamps: true });
statement.index({ workspaceId: 1, accountId: 1, identityDigest: 1 }, { unique: true });
statement.index({ workspaceId: 1, accountId: 1, status: 1, start: 1, end: 1 });
statement.index({ previewExpiresAt: 1 }, { expireAfterSeconds: 0 });

const decision = new Schema({
  workspaceId: { type: objectId, required: true },
  statementId: { type: objectId, required: true },
  rowId: { type: objectId, required: true },
  kind: { type: String, enum: ['match', 'exception'], required: true },
  active: { type: Boolean, required: true },
  sourceKey: String,
  sourceKeys: { type: [String], default: undefined },
  allocations: [{
    _id: false, sourceId: objectId, invoiceId: objectId, invoiceNumber: String,
    amountMinor: Number, effectiveAt: Date,
  }],
  sourceKind: { type: String, enum: ['receipt', 'refund'] },
  sourceId: objectId,
  invoiceId: objectId,
  invoiceNumber: String,
  effectiveAt: Date,
  reason: String,
  category: String,
  signedMinor: { type: Number, required: true },
  createdBy: { type: actor, required: true },
  reversedAt: Date,
  reversedBy: actor,
  reversalReason: String,
}, { timestamps: true });
decision.index({ workspaceId: 1, rowId: 1 }, { unique: true, partialFilterExpression: { active: true } });
decision.index({ workspaceId: 1, sourceKey: 1 }, {
  unique: true, partialFilterExpression: { active: true, sourceKey: { $type: 'string' } },
});
decision.index({ workspaceId: 1, sourceKeys: 1 }, {
  unique: true, partialFilterExpression: { active: true, sourceKeys: { $type: 'array' } },
});
decision.index({ workspaceId: 1, statementId: 1, createdAt: 1 });

const lock = new Schema({
  _id: { type: String, required: true },
  owner: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { versionKey: false });

export const BankAccount = mongoose.model('BankAccount', account);
export const BankStatement = mongoose.model('BankStatement', statement);
export const BankDecision = mongoose.model('BankDecision', decision);
export const BankWriteLock = mongoose.model('BankWriteLock', lock);
