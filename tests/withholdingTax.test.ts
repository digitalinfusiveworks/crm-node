import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request } from 'express';
import { Types } from 'mongoose';
import { BankDecision, BankStatement, BankWriteLock } from '../src/models/Banking';
import Invoice from '../src/models/Invoice';
import { MeetingSettings } from '../src/models/Meetings';
import Payment from '../src/models/Payment';
import { postInvoicePayment, requestRefund, voidInvoiceReceipt, type LedgerEntry } from '../src/services/finance/ledger';
import { transactionStages, withholdingActivity } from '../src/services/finance/reports';

test('withholding settles the invoice while the receipt remains cash-only, including retries and voids', async t => {
  const workspaceId = new Types.ObjectId();
  const invoiceId = new Types.ObjectId();
  const invoice = {
    _id: invoiceId, workspaceId, clientId: new Types.ObjectId(), currency: 'INR', grandTotal: 10000,
    amountPaid: 0, amountDue: 10000, status: 'Sent', dueDate: new Date('2030-01-01'), financeEntries: [] as LedgerEntry[],
  };
  const selected = (value: unknown) => ({ select: () => ({ lean: async () => value }) });
  t.mock.method(MeetingSettings, 'findOne', () => selected(null));
  t.mock.method(Invoice, 'findOne', () => selected(invoice));
  t.mock.method(Payment, 'find', () => ({ lean: async () => [] }));
  t.mock.method(Invoice, 'findOneAndUpdate', (_filter: unknown, update: { $set: object; $push: { financeEntries: LedgerEntry } }) => ({
    lean: async () => {
      Object.assign(invoice, update.$set);
      invoice.financeEntries.push(update.$push.financeEntries);
      return invoice;
    },
  }));
  t.mock.method(BankDecision, 'createIndexes', async () => []);
  t.mock.method(BankStatement, 'createIndexes', async () => []);
  t.mock.method(BankDecision, 'exists', async () => null);
  t.mock.method(BankWriteLock, 'findOneAndUpdate', (_filter: unknown, update: { $set: object }) => ({
    lean: async () => update.$set,
  }));
  t.mock.method(BankWriteLock, 'deleteOne', async () => ({ deletedCount: 1 }));

  const req = (body: object, key: string): Request => ({
    body, get: () => key, workspaceId: String(workspaceId), userId: String(workspaceId),
  }) as unknown as Request;
  const split = { amount: '9000', withholdingAmount: '1000', withholdingReference: 'CERT-001', paymentMethod: 'Bank Transfer' };
  await assert.rejects(postInvoicePayment(req({ ...split, amount: '9001' }, 'too-much'), invoiceId), { code: 'PAYMENT_EXCEEDS_BALANCE' });
  assert.equal(invoice.financeEntries.length, 0);
  const result = await postInvoicePayment(req(split, 'payment'), invoiceId);
  assert.equal(result.invoice.status, 'Paid');
  assert.equal(invoice.amountDue, 0);
  assert.equal(result.invoice.amountPaid, 10000);
  assert.equal((result.invoice as { amountWithheld?: number }).amountWithheld, 1000);
  assert.equal(result.payment?.amount, 9000);
  assert.equal(result.payment?.withholdingMinor, 100000);
  assert.equal(result.payment?.withholdingReference, 'CERT-001');
  assert.equal(result.payment?.refundableMinor, 900000);
  assert.equal(invoice.financeEntries[0].amountMinor, 900000);

  assert.equal((await postInvoicePayment(req(split, 'payment'), invoiceId)).replayed, true);
  await assert.rejects(postInvoicePayment(req({ ...split, withholdingAmount: '900' }, 'payment'), invoiceId), { code: 'FINANCE_CONFLICT' });
  assert.equal(invoice.financeEntries.length, 1);
  await assert.rejects(requestRefund(req({ amount: '9001', reason: 'Refund' }, 'refund'), invoiceId, result.payment!._id), { code: 'FINANCE_CONFLICT' });

  const reversed = await voidInvoiceReceipt(req({ reason: 'Correction' }, 'void'), invoiceId, result.payment!._id);
  assert.equal(reversed.payment?.status, 'Voided');
  assert.equal(reversed.invoice.status, 'Sent');
  assert.equal(invoice.amountDue, 10000);
  assert.equal(invoice.financeEntries[1].withholdingMinor, 100000);

  const onlyWithholding = await postInvoicePayment(req({ ...split, amount: '0' }, 'withholding-only'), invoiceId);
  assert.equal(onlyWithholding.payment?.refundableMinor, 0);
  assert.equal(invoice.amountDue, 9000);
  const bankStages = transactionStages(workspaceId, {}, { invoiceId });
  assert.ok(bankStages.some(stage => '$match' in stage && JSON.stringify(stage.$match) === '{"amountMinor":{"$gt":0}}'));

  t.mock.method(Invoice, 'aggregate', (pipeline: unknown[]) => {
    assert.deepEqual(pipeline[0], { $match: { workspaceId, 'financeEntries.withholdingMinor': { $gt: 0 } } });
    return { allowDiskUse: async () => [{ items: [], totals: [{ _id: 'INR', netMinor: 100000 }], count: [{ total: 3 }] }] };
  });
  assert.equal((await withholdingActivity(workspaceId, {})).total, 3);
});
