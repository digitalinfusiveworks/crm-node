import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, closeDate, measure, validateAllocations, safeCsv } from '../src/utils/salesTargetCalculations';
import { dateRange, targetFields } from '../src/utils/salesTargetValidation';
import { wholeTarget, visiblePerson, management, resolvePerson, resolveAssignment } from '../src/services/salesTargetAccess';
import { SalesTarget } from '../src/models/SalesTargets';
import EmployeeTeam from '../src/models/EmployeeTeam';
import TeamMember from '../src/models/TeamMember';
const WS = '66f1aaaaaaaaaaaaaaaaaaaa', ME = '66f1bbbbbbbbbbbbbbbbbbbb', OTHER = '66f1cccccccccccccccccccc';
const context: any = { workspaceId: WS, actorId: ME, full: false, manager: false, visibleIds: [ME] };
const target: any = { targetValue: 100000, metric: 'revenue', currency: 'INR', status: 'Active', startDate: '2026-10-01T00:00:00Z', endDate: '2026-10-31T23:59:59.999Z', participants: [{ ownerId: ME, ownerModel: 'TeamMember' }] };
const deal = (over: any = {}) => ({ ownerId: ME, ownerModel: 'TeamMember', stage: 'won', value: '₹50K', probability: 100, createdAt: '2026-10-01T00:00:00Z', activity: [{ type: 'won', at: '2026-10-15T10:00:00Z' }], ...over });
const now = new Date('2026-10-30T12:00:00Z');
test('money: Indian and compact amounts parse with explicit currency, malformed amounts never become zero revenue', () => {
  assert.deepEqual(parseMoney('₹1,25,000', 'USD'), { amount: 125000, currency: 'INR' });
  assert.deepEqual(parseMoney('$54K', 'INR'), { amount: 54000, currency: 'USD' });
  assert.deepEqual(parseMoney('INR 1.2 CR', 'USD'), { amount: 12000000, currency: 'INR' });
  assert.deepEqual(parseMoney('2.5L', 'INR'), { amount: 250000, currency: 'INR' });
  for (const v of ['garbage', '-100', '2oops', '', 'NaN', 'Infinity']) assert.equal(parseMoney(v, 'INR'), null);
});
test('close date: notes cannot move a won deal between target periods', () => {
  assert.equal(closeDate(deal({ updatedAt: '2026-11-03', activity: [{ type: 'note', at: '2026-11-03' }, { type: 'won', at: '2026-10-15' }] }))!.toISOString().slice(0, 10), '2026-10-15');
  assert.equal(closeDate(deal({ activity: [{ type: 'updated', text: 'Updated stage → won, contact phone on 15 Oct 2026', at: '2026-10-15' }] }))!.toISOString().slice(0, 10), '2026-10-15');
  assert.equal(closeDate(deal({ activity: [], stageEnteredAt: '2026-09-01' })), null);
});
test('achievement: scope, period, currencies, counts and weighted forecast stay separate', () => {
  const rows = [deal(), deal({ ownerId: OTHER }), deal({ value: '$90K' }), deal({ value: 'bad' }), deal({ activity: [{ type: 'won', at: '2026-09-30' }] }), deal({ stage: 'prop', value: '₹100K', probability: 50, expectedClose: '2026-10-31' }), deal({ stage: 'neg', value: '₹200K', expectedClose: '2026-11-01' })];
  const m = measure(target, rows, 'INR', now);
  assert.equal(m.actual, 50000); assert.equal(m.achievement, 50); assert.equal(m.remaining, 50000);
  assert.equal(m.forecast, 100000); assert.equal(m.weightedPipeline, 50000);
  assert.equal(m.warnings.otherCurrency, 1); assert.equal(m.warnings.invalidAmounts, 1);
  const count = measure({ ...target, metric: 'deals_won', targetValue: 5 }, rows, 'INR', now);
  assert.equal(count.actual, 3);
  assert.equal(count.warnings.otherCurrency, 0);
  assert.equal(count.warnings.invalidAmounts, 0);
});
test('reopened, lost and future-won deals do not count as current won revenue', () => {
  assert.equal(measure(target, [deal({ stage: 'qual', expectedClose: null }), deal({ stage: 'lost' }), deal({ activity: [{ type: 'won', at: '2026-10-31' }] })], 'INR', now).actual, 0);
});
test('win rate uses closed outcomes, is zero with no closed deals, and has no additive forecast', () => {
  const t = { ...target, metric: 'win_rate', targetValue: 50 };
  assert.equal(measure(t, [deal(), deal({ stage: 'lost', activity: [{ type: 'lost', at: '2026-10-15' }] })], 'INR', now).actual, 50);
  assert.equal(measure(t, [], 'INR', now).actual, 0); assert.equal(measure(t, [], 'INR', now).forecast, null);
});
test('repeat outcomes keep the original closing date, but reopening starts a new outcome', () => {
  const a = { type: 'won', at: '2026-10-15' }, b = { type: 'won', at: '2026-11-15' };
  assert.equal(closeDate(deal({ activity: [b, a] }))?.toISOString().slice(0, 10), '2026-10-15');
  const reopened = { type: 'moved', text: 'Moved from won → neg on 19 Oct', at: '2026-10-19' };
  assert.equal(closeDate(deal({ activity: [b, reopened, a] }))?.toISOString().slice(0, 10), '2026-11-15');
});
test('incoming conversion counts open deals from the cohort and rate targets honor minimum deal counts', () => {
  const rows = [
    ...Array.from({ length: 6 }, () => deal({ createdAt: '2026-10-07' })),
    ...Array.from({ length: 4 }, () => deal({ stage: 'neg', expectedClose: null, createdAt: '2026-10-12' })),
  ];
  const t = { ...target, metric: 'incoming_conversion_rate', targetValue: 60, minimumDeals: 10 };
  assert.deepEqual(
    [measure(t, rows, 'INR', now).actual, measure(t, rows, 'INR', now).sampleSize, measure(t, rows, 'INR', now).state],
    [60, 10, 'Achieved'],
  );
  const small = measure({ ...t, metric: 'win_rate' }, rows.slice(0, 1), 'INR', now);
  assert.equal(small.actual, 100); assert.equal(small.state, 'Insufficient Deals');
  assert.equal(small.achievement, null); assert.equal(small.remaining, null);
});
test('allocations reject duplicates, non-positive amounts and totals beyond the parent', () => {
  assert.throws(() => validateAllocations([{ ownerId: ME, ownerModel: 'TeamMember', value: 70 }, { ownerId: ME, ownerModel: 'TeamMember', value: 20 }], 100), /once/);
  assert.throws(() => validateAllocations([{ ownerId: ME, ownerModel: 'TeamMember', value: 101 }], 100), /exceed/);
  assert.throws(() => validateAllocations([{ ownerId: ME, ownerModel: 'TeamMember', value: NaN }], 100), /positive/);
  validateAllocations([{ ownerId: ME, ownerModel: 'TeamMember', value: 100 }], 100);
});
test('timezone: India day boundaries and DST use exact inclusive local dates', () => {
  const india = dateRange({ startDate: '2026-10-01', endDate: '2026-10-31', timezone: 'Asia/Kolkata' });
  assert.equal(india.startDate.toISOString(), '2026-09-30T18:30:00.000Z');
  assert.equal(india.endDate!.toISOString(), '2026-10-31T18:29:59.999Z');
  const dst = dateRange({ startDate: '2026-03-08', endDate: '2026-03-08', timezone: 'America/New_York' });
  assert.equal(+dst.endDate! - +dst.startDate + 1, 23 * 3600000);
  assert.throws(() => dateRange({ startDate: '2026-02-30', endDate: '2026-03-01' }), /calendar/);
});
test('permissions: an executive never sees parent totals outside their scope and cannot manage targets', () => {
  assert.equal(wholeTarget(context, target), true);
  assert.equal(wholeTarget(context, { participants: [...target.participants, { ownerId: OTHER, ownerModel: 'TeamMember' }] }), false);
  assert.equal(visiblePerson(context, WS, 'User'), false);
  assert.throws(() => management(context), /manager/);
});
test('assignment: workspace owners cannot assign a target to a different tenant owner', async () => {
  await assert.rejects(() => resolvePerson({ ...context, full: true }, OTHER, 'User'), /another workspace/);
});
test('assignment: manager cannot assign a team containing employees outside their reporting scope', async t => {
  const chain = (value: any) => { const p: any = Promise.resolve(value); p.select = p.lean = () => p; return p; };
  t.mock.method(EmployeeTeam, 'findOne', () => chain({ _id: OTHER, name: 'Cross-scope team', members: [ME, OTHER] }));
  t.mock.method(TeamMember, 'find', () => chain([{ _id: ME, name: 'Me' }, { _id: OTHER, name: 'Other' }]));
  await assert.rejects(() => resolveAssignment({ ...context, manager: true }, { ownerType: 'Team', ownerId: OTHER }), /reporting scope/);
});
test('models: target allocations and history validate as one document', async () => {
  const t = new SalesTarget({ ...target, workspaceId: WS, createdBy: WS, name: 'October', ownerType: 'Individual', ownerId: ME, ownerModel: 'TeamMember', period: 'Monthly' });
  await t.validate();
});
test('validation: unsupported metrics are rejected', () => {
  assert.throws(() => targetFields({ period: 'Monthly', metric: 'recurring_revenue' }), /not supported/);
});
test('exports: spreadsheet formulas and quote characters are escaped', () => {
  assert.equal(safeCsv('=HYPERLINK("bad")'), '"\'=HYPERLINK(""bad"")"');
  assert.equal(safeCsv('hello,world'), '"hello,world"');
});

import router from '../src/routes/salesTargets';
import Deal from '../src/models/Deal';
import { finalizeEndedTargets } from '../src/services/salesTargetMetrics';
import User from '../src/models/User';
function chain(value: any) {
  const p: any = Promise.resolve(value);
  for (const m of ['select', 'lean', 'sort', 'limit', 'populate', 'skip']) p[m] = () => p;
  return p;
}
async function route(method: string, path: string, req: any) {
  const layer: any = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  assert.ok(layer);
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
  await layer.route.stack.at(-1).handle({ accountType: 'owner', workspaceId: WS, userId: WS, params: {}, body: {}, query: {}, ...req }, res);
  return res;
}
function targetRow(over: any = {}) {
  return { ...target, _id: OTHER, name: 'Group sales', workspaceId: WS, createdBy: WS, version: 2, ownerType: 'Team', ownerId: OTHER, ownerModel: 'EmployeeTeam', ownerName: 'North team', period: 'Monthly', timezone: 'Asia/Kolkata', startDate: new Date(target.startDate), endDate: new Date(target.endDate), history: [], allocations: [], ...over };
}
test('endpoint: stale deletion is rejected without a database write', async t => {
  t.mock.method(SalesTarget, 'findOne', () => chain(targetRow()));
  const write = t.mock.method(SalesTarget, 'findOneAndUpdate', () => chain(null));
  const res = await route('delete', '/targets/:id', { params: { id: OTHER }, body: { version: 1 } });
  assert.equal(res.statusCode, 409); assert.equal(write.mock.callCount(), 0);
});
test('endpoint: concurrent deletion checks version atomically and retains audit history', async t => {
  t.mock.method(SalesTarget, 'findOne', () => chain(targetRow()));
  const write = t.mock.method(SalesTarget, 'findOneAndUpdate', () => chain(null));
  const res = await route('delete', '/targets/:id', { params: { id: OTHER }, body: { version: 2 } });
  assert.equal(res.statusCode, 409);
  const [filter, update] = write.mock.calls[0].arguments as any[];
  assert.equal(filter.workspaceId, WS); assert.equal(filter.version, 2);
  assert.equal(update.$set.isDeleted, true); assert.equal(update.$push.history.action, 'deleted');
});
test('endpoint: saved team member sees team totals and own share without sibling allocations', async t => {
  t.mock.method(TeamMember, 'findOne', () => chain({ role: { accessLevel: 'Executive' } }));
  t.mock.method(TeamMember, 'find', () => chain([]));
  t.mock.method(User, 'findById', () => chain({ currency: 'INR' }));
  const parent = targetRow({ participants: [{ ownerId: ME, ownerModel: 'TeamMember' }, { ownerId: OTHER, ownerModel: 'TeamMember' }], allocations: [{ _id: 'own', ownerId: ME, ownerModel: 'TeamMember', ownerName: 'Me', value: 20000 }, { _id: 'other', ownerId: OTHER, ownerModel: 'TeamMember', value: 80000 }] });
  t.mock.method(SalesTarget, 'find', () => chain([parent]));
  t.mock.method(Deal, 'find', () => chain([]));
  const res = await route('get', '/targets', { accountType: 'member', userId: ME });
  assert.equal(res.statusCode, 200); assert.equal(res.body.targets.length, 2);
  const [team, row] = res.body.targets;
  assert.equal(team.teamSummary, true);
  assert.equal(team.targetValue, parent.targetValue);
  assert.deepEqual(team.participants, []);
  assert.deepEqual(team.allocations, []);
  assert.equal(row.targetValue, 20000); assert.equal(row.allocationView, true);
  assert.equal(row.allocations.length, 0); assert.equal(row.participants.length, 1);
  assert.equal(row.history, undefined); assert.equal(String(row.ownerId), ME);
});
test('endpoint: API rejects over-allocation before any write', async t => {
  t.mock.method(SalesTarget, 'findOne', () => chain(targetRow()));
  const write = t.mock.method(SalesTarget, 'findOneAndUpdate', () => chain(null));
  const res = await route('put', '/targets/:id/allocations', { params: { id: OTHER }, body: { version: 2, allocations: [{ ownerId: ME, ownerModel: 'TeamMember', value: 100001 }] } });
  assert.equal(res.statusCode, 400); assert.match(res.body.message, /exceed/); assert.equal(write.mock.callCount(), 0);
});
test('endpoint: invalid IDs fail before database access', async t => {
  const find = t.mock.method(SalesTarget, 'findOne', () => chain(null));
  const res = await route('get', '/targets/:id', { params: { id: 'bad' } });
  assert.equal(res.statusCode, 400); assert.equal(find.mock.callCount(), 0);
});
test('endpoint: target lookups always include authenticated workspace', async t => {
  const find = t.mock.method(SalesTarget, 'findOne', () => chain(null));
  const res = await route('get', '/targets/:id', { params: { id: OTHER } });
  assert.equal(res.statusCode, 404); assert.equal((find.mock.calls[0].arguments[0] as any).workspaceId, WS);
});

test('close date: created-won deals tolerate the controller/Mongoose timestamp difference', () => {
  const d = deal({ createdAt: '2026-10-01T00:00:00.010Z', stageEnteredAt: '2026-10-01T00:00:00.000Z', activity: [{ type: 'created', at: '2026-10-01T00:00:00.000Z' }] });
  assert.equal(closeDate(d)!.toISOString(), '2026-10-01T00:00:00.000Z');
});

test('incoming conversion excludes wins after the period', () => {
  const cohort = { ...target, metric: 'incoming_conversion_rate' };
  const wonLater = deal({ createdAt: '2026-10-05', activity: [{ type: 'won', at: '2026-11-02' }] });
  const result = measure(cohort, [wonLater], 'INR', new Date('2026-11-04'));
  assert.equal(result.sampleSize, 1);
  assert.equal(result.actual, 0);
});

test('endpoint: browses and filters more than 200 targets', async t => {
  t.mock.method(User, 'findById', () => chain({ currency: 'INR' }));
  t.mock.method(Deal, 'find', () => chain([]));
  t.mock.method(SalesTarget, 'find', () => chain(Array.from({ length: 220 }, (_, i) =>
    targetRow({ name: `Target ${i}`, description: 'Renewal revenue' }))));
  const res = await route('get', '/targets', { query: { q: '  RENEWAL  ', page: '9', limit: '25' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.total, 220);
  assert.equal(res.body.targets.length, 20);
  assert.equal(res.body.targets[0].name, 'Target 200');
});

test('endpoint: new legacy assignments and legacy duplication are rejected', async t => {
  for (const ownerType of ['Organization', 'Department']) {
    await assert.rejects(() => resolveAssignment({ ...context, full: true }, { ownerType, ownerId: WS }), /Individual or Team/);
  }
  t.mock.method(SalesTarget, 'findOne', () => chain(targetRow({ ownerType: 'Organization' })));
  const res = await route('post', '/targets/:id/duplicate', { params: { id: OTHER } });
  assert.equal(res.statusCode, 400);
});


test('endpoint: finalized targets use saved results without querying current deals', async t => {
  const capturedAt = new Date('2026-11-01');
  const completed = targetRow({ finalMetrics: {
    capturedAt, target: { actual: 50000, achievement: 50, sampleMet: true }, allocations: {},
  } });
  t.mock.method(SalesTarget, 'find', () => chain([completed]));
  t.mock.method(User, 'findById', () => chain({ currency: 'INR' }));
  const read = t.mock.method(Deal, 'find', () => chain([]));
  const res = await route('get', '/targets', {});
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.targets[0].metrics.actual, 50000);
  assert.equal(res.body.targets[0].metrics.state, 'Below Target');
  assert.equal(res.body.targets[0].finalizedAt, capturedAt);
  assert.equal(res.body.targets[0].finalMetrics, undefined);
  assert.equal(read.mock.callCount(), 0);
});

test('finalization stores the total and allocation at the period cutoff with a version guard', async t => {
  const end = new Date('2026-10-31T23:59:59.999Z');
  const capture = new Date('2026-11-01T00:00:20.000Z');
  const parent = targetRow({ endDate: end, allocations: [{ _id: 'own', ownerId: ME, ownerModel: 'TeamMember', value: 60000 }] });
  t.mock.method(SalesTarget, 'find', () => {
    const query = chain([parent]);
    query.cursor = () => (async function* () { yield parent; })();
    return query;
  });
  t.mock.method(User, 'findById', () => chain({ currency: 'INR' }));
  t.mock.method(Deal, 'find', () => chain([
    deal({ activity: [{ type: 'won', at: '2026-10-15' }] }),
    deal({ activity: [{ type: 'won', at: '2026-11-01T00:00:01Z' }] }),
  ]));
  const write = t.mock.method(SalesTarget, 'updateOne', async () => ({ modifiedCount: 1 }));
  await finalizeEndedTargets(capture);
  assert.equal(write.mock.callCount(), 1);
  const call = (write.mock.calls as Array<{ arguments: any[] }>)[0];
  const [filter, patch] = call.arguments;
  assert.equal(filter.version, parent.version);
  assert.equal(filter['finalMetrics.capturedAt'], null);
  assert.equal(patch.$set.finalMetrics.capturedAt, capture);
  assert.equal(patch.$set.finalMetrics.target.actual, 50000);
  assert.equal(patch.$set.finalMetrics.allocations.own.actual, 50000);
  assert.equal(patch.$set.finalMetrics.memberContributions[0].percentOfTarget, 50);
});

test('target details split achievement against the full team target and respect membership visibility', async t => {
  const participants = [
    { ownerId: ME, ownerModel: 'TeamMember', name: 'Me' },
    { ownerId: OTHER, ownerModel: 'TeamMember', name: 'Other' },
  ];
  const parent = targetRow({ participants });
  const read = t.mock.method(SalesTarget, 'findOne', () => chain(parent));
  t.mock.method(TeamMember, 'findOne', () => chain({ role: { accessLevel: 'Executive' } }));
  t.mock.method(TeamMember, 'find', () => chain([]));
  t.mock.method(User, 'findById', () => chain({ currency: 'INR' }));
  const deals = t.mock.method(Deal, 'find', () => chain([
    deal({ value: '₹4,000' }),
    deal({ ownerId: OTHER, value: '₹1,900' }),
  ]));
  const request = { params: { id: OTHER } };
  const owner = await route('get', '/targets/:id', request);
  const [team] = owner.body.targets;
  assert.equal(+team.metrics.achievement.toFixed(2), 5.9);
  assert.deepEqual(team.memberContributions.map((p: any) => [p.name, p.actual, +p.percentOfTarget.toFixed(2)]), [
    ['Me', 4000, 4], ['Other', 1900, 1.9],
  ]);
  const member = await route('get', '/targets/:id', { ...request, accountType: 'member', userId: ME });
  assert.deepEqual(member.body.targets[0].memberContributions.map((p: any) => p.name), ['Me']);

  const rateTarget = { ...parent, targetValue: 50, metric: 'win_rate' };
  read.mock.mockImplementation(() => chain(rateTarget));
  deals.mock.mockImplementation(() => chain([
    deal(), deal({ ownerId: OTHER }),
    deal({ ownerId: OTHER, stage: 'lost', activity: [{ type: 'lost', at: '2026-10-15' }] }),
    deal({ ownerId: OTHER, stage: 'lost', activity: [{ type: 'lost', at: '2026-10-15' }] }),
  ]));
  const rate = await route('get', '/targets/:id', request);
  assert.equal(rate.body.targets[0].metrics.achievement, 100);
  assert.deepEqual(rate.body.targets[0].memberContributions.map((p: any) => +p.percentOfTarget.toFixed(2)), [50, 50]);

  read.mock.mockImplementation(() => chain({ ...parent, finalMetrics: {
    capturedAt: new Date('2026-11-01'), target: team.metrics,
  } }));
  const legacy = await route('get', '/targets/:id', request);
  assert.equal(legacy.body.targets[0].memberContributions, null);
  assert.equal(deals.mock.callCount(), 3);
});
