import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * Calculator analytics (anonymous, no PII, no IP stored): what people
 * configure and where they drop off. Kept 180 days (TTL).
 */
export const PRICING_EVENT_TYPES = [
  'calculator_viewed', 'currency_changed', 'seats_changed', 'module_toggled', 'tier_selected', 'term_selected',
  'coupon_applied', 'coupon_rejected', 'configuration_saved', 'signup_started', 'checkout_started', 'trial_started',
  'sales_contact_opened', 'sales_request_submitted',
] as const;
export type PricingEventType = typeof PRICING_EVENT_TYPES[number];

export interface IPricingEvent extends Document {
  type: PricingEventType;
  sessionId?: string;            // random id the page generates per visit
  configurationId?: Types.ObjectId;
  data?: Record<string, string | number | boolean | null>;
  createdAt: Date;
}

const PricingEventSchema = new Schema<IPricingEvent>(
  {
    type:            { type: String, enum: PRICING_EVENT_TYPES, required: true },
    sessionId:       { type: String, maxlength: 64 },
    configurationId: { type: Schema.Types.ObjectId, ref: 'PricingConfiguration' },
    data:            { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

PricingEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 86_400 });
PricingEventSchema.index({ type: 1, createdAt: -1 });

export default mongoose.model<IPricingEvent>('PricingEvent', PricingEventSchema);
