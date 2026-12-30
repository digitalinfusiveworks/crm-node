import mongoose, { Document, Schema } from 'mongoose';
import { GATEWAY_CODES, GatewayCode } from '../config/payments';

/**
 * SuperAdmin switches per gateway: whether checkout offers it, and which one
 * is pre-selected. A gateway also needs its credentials in env to be offered
 * (adapter.isConfigured()); this row can only turn a configured gateway off,
 * never conjure keys. Missing row = enabled if configured.
 */
export interface IPaymentGatewayConfig extends Document {
  gateway: GatewayCode;
  enabled: boolean;
  isDefault: boolean;
  displayName?: string;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PaymentGatewayConfigSchema = new Schema<IPaymentGatewayConfig>(
  {
    gateway:     { type: String, enum: GATEWAY_CODES, required: true, unique: true },
    enabled:     { type: Boolean, default: true },
    isDefault:   { type: Boolean, default: false },
    displayName: String,
    updatedBy:   String,
  },
  { timestamps: true }
);

export default mongoose.model<IPaymentGatewayConfig>('PaymentGatewayConfig', PaymentGatewayConfigSchema);
