import test from 'node:test';
import assert from 'node:assert/strict';
import { withoutDisabled } from '../src/services/payments/moduleSwitch';
import { freeTrialOf, DEFAULT_TRIAL_SEATS } from '../src/services/payments/pricingSettings';
import { gateDecision } from '../src/middleware/planGate';
import { describePlan } from '../src/controllers/superadmin';

test('a module switched off for the platform is taken out of any list', () => {
  assert.deepEqual(withoutDisabled(['crm', 'hrms', 'finance'], ['hrms']), ['crm', 'finance']);
  assert.deepEqual(withoutDisabled(['crm'], []), ['crm']);
});

test('free trial settings: 5 seats and every module on sale until the admin sets them', () => {
  assert.deepEqual(freeTrialOf(null), { seats: DEFAULT_TRIAL_SEATS, modules: undefined, credits: undefined });
  assert.deepEqual(freeTrialOf({ freeTrial: { seats: 8, modules: ['crm', 'hrms'] } }), { seats: 8, modules: ['crm', 'hrms'], credits: undefined });
  assert.equal(freeTrialOf({ freeTrial: { seats: 1 } }).seats, DEFAULT_TRIAL_SEATS, 'a trial needs the owner seat plus at least one more');
  assert.equal(freeTrialOf({ freeTrial: { seats: 6, modules: [] } }).modules, undefined);
});

const ent = { features: [], modules: ['crm', 'hrms'] as any, paid: true, state: 'active' as any, tier: 'base' as any, planName: 'Base', strictModules: true };

test('a module switched off is closed for everyone, even when the plan includes it', () => {
  const blocked = gateDecision({ method: 'GET', path: '/api/employees' }, { ...ent, disabledModules: ['hrms'] }) as any;
  assert.equal(blocked.allow, false);
  assert.equal(blocked.body.code, 'MODULE_DISABLED');
  assert.equal(gateDecision({ method: 'GET', path: '/api/employees' }, ent).allow, true);
});

test('the workspace list describes each plan: premium, trial or free, with seats (owner included) and the end date', () => {
  const end = new Date(Date.now() + 10 * 86_400_000);
  const trial = describePlan({ planCode: 'base', modules: ['crm'], seats: 4, trialEnd: end, trialStart: new Date() }, 'trial');
  assert.equal(trial.planName, 'Free trial');
  assert.equal(trial.seats, 5);
  assert.deepEqual(trial.modules, ['crm']);
  assert.equal(trial.daysLeft, 10);
  const premium = describePlan({ planCode: 'base', modules: ['crm', 'hrms'], seats: 9, billingType: 'prepaid', termMonths: 12, currentPeriodEnd: end }, 'premium');
  assert.equal(premium.seats, 10);
  assert.equal(premium.termMonths, 12);
  assert.equal(describePlan(null, 'free').planName, 'Free');
});

import { globalModuleOfPermission, globalModuleForPath, GLOBAL_MODULES } from '../src/config/globalModules';
test('permission keys (lower case, as stored) map to the eight switchable modules', () => {
  assert.equal(globalModuleOfPermission('leads'), 'crm');
  assert.equal(globalModuleOfPermission('popupforms'), 'crm');
  assert.equal(globalModuleOfPermission('campaigns'), 'crm');
  assert.equal(globalModuleOfPermission('marketinginbox'), 'marketing');
  assert.equal(globalModuleOfPermission('performancereports'), 'hrms');
  assert.equal(globalModuleOfPermission('contractsproposals'), 'clients');
  assert.equal(globalModuleOfPermission('brandAssets'), 'clients');
  assert.equal(globalModuleOfPermission('expenses'), 'finance');
  assert.equal(globalModuleOfPermission('meetings.view_own'), 'meetings');
  assert.equal(globalModuleOfPermission('hireServices'), 'support');
  assert.equal(globalModuleOfPermission('settings'), null);
  assert.equal(globalModuleOfPermission('team'), null);
  assert.equal(GLOBAL_MODULES.length, 9);
});
test('clients, meetings and support are closed by their own routes', () => {
  assert.equal(globalModuleForPath('/api/clients/abc'), 'clients');
  assert.equal(globalModuleForPath('/api/v1/meetings'), 'meetings');
  assert.equal(globalModuleForPath('/api/support-tickets'), 'support');
  assert.equal(globalModuleForPath('/api/todos/summary'), 'utility');
  assert.equal(globalModuleForPath('/api/notes'), 'utility');
  assert.equal(globalModuleForPath('/api/timesheet/review'), 'utility');
  assert.equal(globalModuleForPath('/api/time-logs/timesheet'), null);
  assert.equal(globalModuleForPath('/api/leads'), null);
});
test('the gate closes a switched-off clients module on its own route', () => {
  const ent: any = { features: [], modules: ['crm'], paid: true, state: 'active', tier: 'x', planName: 'x', disabledModules: ['clients'] };
  const d: any = gateDecision({ path: '/api/clients', method: 'GET' } as any, ent);
  assert.equal(d.allow, false);
  assert.equal(d.body.code, 'MODULE_DISABLED');
  assert.equal(gateDecision({ path: '/api/leads', method: 'GET' } as any, ent).allow, true);
});

test('the gate closes a switched-off utility module (to-do, notes and timesheet, not project time logs)', () => {
  const ent: any = { features: [], modules: ['projects'], paid: true, state: 'active', tier: 'x', planName: 'x', disabledModules: ['utility'] };
  for (const path of ['/api/todos', '/api/notes/abc', '/api/timesheet']) assert.equal((gateDecision({ path, method: 'GET' } as any, ent) as any).body.code, 'MODULE_DISABLED');
  assert.equal(gateDecision({ path: '/api/time-logs/timesheet', method: 'GET' } as any, ent).allow, true);
});

test('a lapsed paid plan only opens the modules it had', () => {
  const ent: any = { features: [], modules: ['projects'], paid: false, state: 'expired', tier: 'free', planName: 'Free', lapsed: true };
  const blocked = gateDecision({ path: '/api/employees', method: 'GET' } as any, ent);
  assert.equal(blocked.allow, false);
  assert.equal((blocked as any).body.code, 'MODULE_NOT_IN_PLAN');
  assert.equal(gateDecision({ path: '/api/projects', method: 'GET' } as any, ent).allow, true);
  // a plain free workspace (never paid) is not locked by module
  assert.equal(gateDecision({ path: '/api/employees', method: 'GET' } as any, { ...ent, lapsed: false, modules: [] }).allow, true);
});

import User from '../src/models/User';
import { isWorkspaceSuspended, forgetSuspension } from '../src/services/workspaceAccess';
test('isWorkspaceSuspended follows the owner flag and can be forgotten', async () => {
  const orig = (User as any).findById;
  let flag: Date | null = new Date();
  (User as any).findById = () => ({ select: () => ({ lean: async () => ({ suspendedAt: flag }) }) });
  try {
    forgetSuspension();
    assert.equal(await isWorkspaceSuspended('64b000000000000000000001'), true);
    flag = null;
    assert.equal(await isWorkspaceSuspended('64b000000000000000000001'), true); // cached for a few seconds
    forgetSuspension('64b000000000000000000001');
    assert.equal(await isWorkspaceSuspended('64b000000000000000000001'), false);
    assert.equal(await isWorkspaceSuspended(undefined), false);
  } finally { (User as any).findById = orig; forgetSuspension(); }
});
