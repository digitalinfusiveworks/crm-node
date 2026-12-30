/** Eight sellable modules (Clients and Meetings are modules of their own) and seats that include the owner. Pure, no database. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODULE_KEYS, MODULE_DEFS, moduleForPath, normaliseModules } from '../src/config/billingModules';
import { modulesOf, applyPurchase } from '../src/services/entitlementService';
import { PLAN_SEEDS, FREE_OWNER_SEATS } from '../src/config/plans';
import { pickTrialModules } from '../src/services/payments/trialService';
import { validateSeats } from '../src/services/payments/catalogService';

test('every module in the top bar is a sellable module: eight in all, in the catalogue order', () => {
  assert.deepEqual([...MODULE_KEYS].sort(), ['clients', 'crm', 'finance', 'hrms', 'marketing', 'meetings', 'projects', 'support']);
  assert.equal(MODULE_DEFS.length, 8);
  assert.ok(MODULE_DEFS.every((m) => typeof m.sortOrder === 'number'));
  assert.deepEqual(normaliseModules(['meetings', 'clients', 'crm']).modules, ['crm', 'clients', 'meetings']);
});

test('Clients and Meetings have routes of their own, no longer inside CRM', () => {
  assert.equal(moduleForPath('/api/clients'), 'clients');
  assert.equal(moduleForPath('/api/clients/abc'), 'clients');
  assert.equal(moduleForPath('/api/brand-assets'), 'clients');
  assert.equal(moduleForPath('/api/v1/meetings/links'), 'meetings');
  assert.equal(moduleForPath('/api/leads'), 'crm');
});

test('a plan bought before the split keeps Clients (with CRM) and Meetings; a plan bought after only has what it bought', () => {
  assert.deepEqual(modulesOf({ modules: ['crm'], createdAt: new Date('2026-06-01') }, true).sort(), ['clients', 'crm', 'meetings']);
  assert.deepEqual(modulesOf({ modules: ['hrms'], createdAt: new Date('2026-06-01') }, true).sort(), ['hrms', 'meetings']);
  assert.deepEqual(modulesOf({ modules: ['projects', 'hrms'], createdAt: new Date('2026-12-11') }, true), ['projects', 'hrms']);
  assert.deepEqual(modulesOf({ modules: ['crm', 'clients'], createdAt: new Date('2026-12-11') }, true), ['crm', 'clients']);
});

test('10 seats bought = 10 seats in all: you (the owner) and 9 teammates, charged for 10', () => {
  assert.equal(FREE_OWNER_SEATS, 0);
  const limits = { ...PLAN_SEEDS.find((p) => p.code === 'base')!.limits, seats: 1 };
  assert.equal(applyPurchase(limits, { seats: 10, status: 'active' }, null, true).seats, 10);
  assert.equal(validateSeats(10, { minSeats: 1, maxSeats: 500 }), 10);
});

test('a free trial opens every module (all 8, priced or not) unless the admin ticked some; switched-off modules stay out', () => {
  assert.deepEqual(pickTrialModules(undefined, []), ['crm', 'marketing', 'support', 'projects', 'hrms', 'finance', 'clients', 'meetings']);
  assert.deepEqual(pickTrialModules(['crm', 'meetings'], []), ['crm', 'meetings']);
  assert.deepEqual(pickTrialModules(undefined, ['finance', 'support']).includes('finance'), false);
});
