import mongoose, { Document, Schema } from 'mongoose';

export const CONSENT_CHANNELS = ['whatsapp'] as const;
export type ConsentChannel = typeof CONSENT_CHANNELS[number];
export type ConsentStatus = 'opted_in' | 'opted_out' | 'unknown';

/**
 * Consent AND the suppression list, in one place (handover §7.4: "Do not treat a
 * contact imported into Cubigent as consent"). Keyed by the phone number itself,
 * not by a contact id, so a STOP from a number we have no contact for still
 * suppresses it — and later deleting or re-importing a contact can never drop it.
 *
 * `history` is append-only. There is deliberately NO TTL index on this collection.
 */
export interface IMarketingConsent extends Document {
  workspaceId: mongoose.Types.ObjectId;
  channel: ConsentChannel;
  phoneKey: string;
  contactId?: mongoose.Types.ObjectId | null;
  status: ConsentStatus;
  /** What the person agreed to. A 'utility' opt-in does not cover promotions. */
  scope: 'marketing' | 'utility' | 'all';
  source: 'form' | 'import' | 'inbound_message' | 'manual' | 'crm' | 'stop_keyword';
  /** Pointer to the proof (form submission id, import id, message id …). */
  evidenceRef?: string | null;
  policyVersion: string;
  capturedAt?: Date | null;
  withdrawnAt?: Date | null;
  history: Array<{ status: ConsentStatus; scope: string; source: string; at: Date; byId?: mongoose.Types.ObjectId | null; evidenceRef?: string | null }>;
  createdAt: Date;
  updatedAt: Date;
}
const MarketingConsentSchema = new Schema<IMarketingConsent>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    channel: { type: String, enum: CONSENT_CHANNELS, required: true },
    phoneKey: { type: String, required: true },
    contactId: { type: Schema.Types.ObjectId, default: null },
    status: { type: String, enum: ['opted_in', 'opted_out', 'unknown'], default: 'unknown' },
    scope: { type: String, enum: ['marketing', 'utility', 'all'], default: 'marketing' },
    source: { type: String, enum: ['form', 'import', 'inbound_message', 'manual', 'crm', 'stop_keyword'], required: true },
    evidenceRef: { type: String, default: null },
    policyVersion: { type: String, default: 'v1' },
    capturedAt: { type: Date, default: null },
    withdrawnAt: { type: Date, default: null },
    history: {
      type: [{
        status: { type: String, enum: ['opted_in', 'opted_out', 'unknown'] },
        scope: String, source: String,
        at: { type: Date, default: Date.now },
        byId: { type: Schema.Types.ObjectId, default: null },
        evidenceRef: { type: String, default: null },
        _id: false,
      }],
      default: [],
    },
  },
  { timestamps: true },
);
MarketingConsentSchema.index({ workspaceId: 1, channel: 1, phoneKey: 1 }, { unique: true });
MarketingConsentSchema.index({ workspaceId: 1, channel: 1, status: 1 });
export default mongoose.model<IMarketingConsent>('MarketingConsent', MarketingConsentSchema);
