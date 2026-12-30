/**
 * The dummy payment window's answer (POST /api/billing/demo/complete). Only exists while demo
 * payments are on (config/payments.ts demoPaymentsEnabled()); everywhere else it answers 404.
 * It records the person's choice on the DemoPayment row — the demo adapter then reports it back
 * through the normal verify / status calls, so nothing here activates a plan by itself.
 */
import { randomBytes } from 'crypto';
import mongoose from 'mongoose';
import DemoPayment from '../../models/DemoPayment';
import { demoPaymentsEnabled } from '../../config/payments';
import { BillingError, audit } from './billingSupport';

type Id = string | mongoose.Types.ObjectId;

export async function completeDemoPayment(workspaceId: Id, actor: string, input: { reference?: unknown; outcome?: unknown }) {
  if (!demoPaymentsEnabled()) throw new BillingError(404, 'NOT_FOUND', 'Not found');
  const reference = String(input.reference || '').trim();
  const outcome = String(input.outcome || '');
  if (!reference) throw new BillingError(400, 'INVALID_INPUT', 'reference is required');
  if (outcome !== 'success' && outcome !== 'failed') throw new BillingError(400, 'INVALID_INPUT', 'outcome must be "success" or "failed"');

  const doc = await DemoPayment.findOne({ reference });
  if (!doc || doc.workspaceId !== String(workspaceId)) throw new BillingError(404, 'NOT_FOUND', 'This demo payment was not found');
  // One answer per payment: a second press (double click, another tab) returns what was already recorded.
  if (doc.outcome !== 'pending') return { reference, outcome: doc.outcome, kind: doc.kind, demo: true as const };

  const paymentId = `${outcome === 'success' ? 'pay' : 'payfail'}_demo_${randomBytes(8).toString('hex')}`;
  const updated = await DemoPayment.findOneAndUpdate(
    { _id: doc._id, outcome: 'pending' },
    { $set: { outcome, paymentId, completedAt: new Date() } },
    { returnDocument: 'after' },
  );
  const final = updated || (await DemoPayment.findById(doc._id));
  await audit({
    workspaceId, actor, action: 'demo_payment.completed', targetType: 'DemoPayment', targetId: reference,
    after: { outcome: final?.outcome, kind: doc.kind, amountMinor: doc.amountMinor, currency: doc.currency },
  }).catch(() => undefined);
  return { reference, outcome: final?.outcome || outcome, kind: doc.kind, demo: true as const };
}
