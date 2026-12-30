import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitiseCalculatorPage, pageForVisitors, DEFAULT_CALCULATOR_PAGE, MAX_BUNDLES } from '../src/services/payments/calculatorPage';

const L = { minSeats: 1, maxSeats: 500 };
const ok = (over: any = {}) => ({ defaultSeats: 10, bundles: [{ id: 'ops', name: 'Operations', description: 'CRM + Finance', seats: 10, modules: ['crm', 'finance'], popular: true }], ...over });

test('a valid page is accepted and normalised', () => {
  const r = sanitiseCalculatorPage(ok({ bundles: [{ id: ' Ops ', name: ' <b>Ops</b> ', seats: 5, modules: ['CRM', 'crm', 'hrms'] }] }), L);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.page.bundles[0].id, 'ops');
    assert.equal(r.page.bundles[0].name, 'bOps/b');
    assert.deepEqual(r.page.bundles[0].modules, ['crm', 'hrms']);
  }
});

test('the page opens on 5 seats with CRM unless the admin chose otherwise', () => {
  assert.equal(DEFAULT_CALCULATOR_PAGE.defaultSeats, 5);
  assert.deepEqual(DEFAULT_CALCULATOR_PAGE.defaultModules, ['crm']);
  const served = pageForVisitors(null, new Set(['crm', 'hrms']), L);
  assert.deepEqual(served.defaultModules, ['crm']);
  // a module that is not on sale in this currency is not preselected
  assert.deepEqual(pageForVisitors(null, new Set(['hrms']), L).defaultModules, []);
  const mine = sanitiseCalculatorPage(ok({ defaultModules: ['CRM', 'hrms', 'crm'] }), L);
  assert.ok(mine.ok && JSON.stringify(mine.page.defaultModules) === JSON.stringify(['crm', 'hrms']));
  assert.ok(!sanitiseCalculatorPage(ok({ defaultModules: ['nope'] }), L).ok);
});

test('seats outside the self-serve range are refused with the field', () => {
  const r = sanitiseCalculatorPage(ok({ defaultSeats: 501 }), L);
  assert.ok(!r.ok && r.field === 'defaultSeats');
  const b = sanitiseCalculatorPage(ok({ bundles: [{ id: 'a', name: 'Ab', seats: 0, modules: ['crm'] }] }), L);
  assert.ok(!b.ok && b.field === 'bundles.0.seats');
});

test('unknown modules, empty modules, duplicate ids and a badge that does not exist are refused', () => {
  assert.ok(!sanitiseCalculatorPage(ok({ bundles: [{ id: 'a', name: 'Ab', seats: 1, modules: ['ai'] }] }), L).ok);
  assert.ok(!sanitiseCalculatorPage(ok({ bundles: [{ id: 'a', name: 'Ab', seats: 1, modules: [] }] }), L).ok);
  const dup = { id: 'a', name: 'Ab', seats: 1, modules: ['crm'] };
  assert.ok(!sanitiseCalculatorPage(ok({ bundles: [dup, dup] }), L).ok);
  const withBadge = (id: string, badge: string) => ({ id, name: 'Ab', seats: 1, modules: ['crm'], badge });
  assert.ok(!sanitiseCalculatorPage(ok({ bundles: [withBadge('a', 'Hot deal')] }), L).ok);
});

test('too many plans, bad ids and non-lists are refused', () => {
  const many = Array.from({ length: MAX_BUNDLES + 1 }, (_, i) => ({ id: `p${i}`, name: 'Ab', seats: 1, modules: ['crm'] }));
  assert.ok(!sanitiseCalculatorPage(ok({ bundles: many }), L).ok);
  assert.ok(!sanitiseCalculatorPage(ok({ bundles: [{ id: '!!', name: 'Ab', seats: 1, modules: ['crm'] }] }), L).ok);
  assert.ok(!sanitiseCalculatorPage({ defaultSeats: 5, bundles: 'x' }, L).ok);
  assert.ok(!sanitiseCalculatorPage(null, L).ok);
});

test('visitors only see modules on sale; empty bundles vanish; seats are clamped', () => {
  const page = pageForVisitors({ ...DEFAULT_CALCULATOR_PAGE, defaultSeats: 12 }, new Set(['crm', 'marketing']), { minSeats: 1, maxSeats: 8 });
  assert.deepEqual(page.bundles.map((b) => b.id), ['starter', 'operations', 'full']);
  assert.deepEqual(page.bundles.find((b) => b.id === 'operations')!.modules, ['crm']);
  assert.ok(page.bundles.every((b) => b.seats <= 8));
  assert.equal(page.defaultSeats, 8);
});

test('nothing saved falls back to the defaults', () => {
  assert.equal(pageForVisitors(undefined, new Set(['crm']), L).bundles.length > 0, true);
});

import { badgeOf, badgesOf } from '../src/services/payments/calculatorPage';

test('the admin can create badges and give each plan one of them', () => {
  const r = sanitiseCalculatorPage(ok({
    badges: ['Most popular', 'Best value', 'Hot deal'],
    bundles: [
      { id: 'a', name: 'Ab', seats: 1, modules: ['crm'], badge: 'most popular' },
      { id: 'b', name: 'Bc', seats: 1, modules: ['crm'], badge: 'Hot deal' },
      { id: 'c', name: 'Cd', seats: 1, modules: ['crm'] },
    ],
  }), L);
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.page.badges, ['Most popular', 'Best value', 'Hot deal']);
    assert.deepEqual(r.page.bundles.map((b) => b.badge), ['Most popular', 'Hot deal', '']);
  }
});

test('a repeated badge and too many badges are refused; the old popular flag still works', () => {
  assert.ok(!sanitiseCalculatorPage(ok({ badges: ['New', 'new'] }), L).ok);
  assert.ok(!sanitiseCalculatorPage(ok({ badges: Array.from({ length: 9 }, (_, i) => `B${i}`) }), L).ok);
  assert.equal(badgeOf({ popular: true }), 'Most popular');
  assert.equal(badgeOf({ badge: 'Best value', popular: true }), 'Best value');
  assert.deepEqual(badgesOf({ bundles: [{ id: 'x', name: 'x', description: '', seats: 1, modules: [], badge: 'Hot' }] } as any), ['Most popular', 'Best value', 'Hot']);
});

test('a saved plan keeps its name, description and badge when served (database sub-documents lose them when spread)', () => {
  // Mimics a Mongoose sub-document: the values live under _doc, and toObject() gives the plain data.
  const plain = { id: 'a', name: 'Sales starter', description: 'CRM + Marketing', seats: 5, modules: ['crm', 'marketing'], badge: 'Hot deal' };
  const doc: any = { _doc: plain, $__: {}, toObject: () => plain };
  const page = pageForVisitors({ defaultSeats: 5, badges: ['Hot deal'], bundles: [doc] } as any, new Set(['crm', 'marketing']), { minSeats: 1, maxSeats: 50 });
  assert.equal(page.bundles[0].name, 'Sales starter');
  assert.equal(page.bundles[0].description, 'CRM + Marketing');
  assert.equal(page.bundles[0].badge, 'Hot deal');
  assert.equal(page.bundles[0].id, 'a');
});
