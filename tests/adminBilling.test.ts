import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ExtraPurchase from '../src/models/ExtraPurchase';
import { adminGrantExtra, adminEndExtra } from '../src/services/payments/adminBillingService';
import * as sub from '../src/services/payments/subscriptionCommon';

const WS = new mongoose.Types.ObjectId().toString();
const created: any[] = [];
beforeEach(() => {
  created.length = 0;
  (ExtraPurchase as any).create = async (d: any) => { const doc = { ...d, _id: new mongoose.Types.ObjectId() }; created.push(doc); return doc; };
});

test('grant validates: needs something, a known module, a term and a note', async () => {
  await assert.rejects(adminGrantExtra(WS, 'a', { seats: 0, modules: [], termMonths: 12, note: 'x' }), /at least one/);
  await assert.rejects(adminGrantExtra(WS, 'a', { seats: 5, modules: ['nope'], termMonths: 12, note: 'x' }), /Unknown module/);
  await assert.rejects(adminGrantExtra(WS, 'a', { seats: 5, termMonths: 40, note: 'x' }), /1–36/);
  await assert.rejects(adminGrantExtra(WS, 'a', { seats: 5, termMonths: 6, note: '' }), /note is required/);
  assert.equal(created.length, 0);
});

test('end needs a reason and refuses an unknown purchase', async () => {
  await assert.rejects(adminEndExtra(WS, 'a', 'zzz', 'why'), /not found/);
  await assert.rejects(adminEndExtra(WS, 'a', new mongoose.Types.ObjectId().toString(), ''), /reason is required/i);
});
