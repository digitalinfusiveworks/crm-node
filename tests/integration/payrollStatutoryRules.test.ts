/**
 * Managing PF / ESI / PT / LWF reference rules by hand: create, edit, delete, validate, refresh the seeded defaults.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import StatutoryRule from '../../src/models/StatutoryRule';

const FY = '2026-2027';
const BASE = '/api/payroll/statutory/rules';

async function ws() {
  const owner = await createOwner();
  const member = await createMember(owner, { name: 'Plain Member' });
  return { owner, t: as(owner.token), m: as(member.token) };
}
const listed = async (t: any) => (await t.get(BASE).query({ financialYear: FY })).body.rules as any[];
const find = (rules: any[], type: string, state?: string) => rules.find((r) => r.type === type && (r.state || undefined) === state);
const pt = (over: any = {}) => ({ type: 'PT', state: 'Tamil Nadu', financialYear: FY, effectiveFrom: '2026-04-01', slabs: [{ uptoAmount: 21000, amount: 0 }, { uptoAmount: null, amount: 208 }], ...over });

describe('Seeded defaults', () => {
  it('TC-STAT-001 [was wrong] Karnataka PT: nil below Rs 25,000, Rs 200 from Rs 25,000 (the Feb Rs 300 is in the note); Maharashtra keeps the men\'s slab with the women/Feb note', async () => {
    const { t } = await ws();
    expectStatus(await t.post(`${BASE}/seed`).send({ financialYear: FY }), 200);
    const rules = await listed(t);
    expect(rules).toHaveLength(5);
    expect(find(rules, 'PT', 'Karnataka').slabs).toEqual([{ uptoAmount: 24999, amount: 0 }, { uptoAmount: null, amount: 200 }]);
    expect(find(rules, 'PT', 'Karnataka').notes).toMatch(/300 in February/);
    expect(find(rules, 'PT', 'Maharashtra').slabs).toEqual([{ uptoAmount: 7500, amount: 0 }, { uptoAmount: 10000, amount: 175 }, { uptoAmount: null, amount: 200 }]);
    expect(find(rules, 'PT', 'Maharashtra').notes).toMatch(/Women/);
    expect(find(rules, 'PF')).toMatchObject({ employeeRatePercent: 12, employerRatePercent: 12, wageCeiling: 15000 });
    expect(find(rules, 'ESI')).toMatchObject({ employeeRatePercent: 0.75, employerRatePercent: 3.25, wageCeiling: 21000 });
    expect(rules.every((r) => r.isVerified === false)).toBe(true);
  });

  it('TC-STAT-002 seeding twice adds nothing; a refresh replaces UNVERIFIED rules but never touches a verified one', async () => {
    const { t } = await ws();
    await t.post(`${BASE}/seed`).send({ financialYear: FY });
    expect((await t.post(`${BASE}/seed`).send({ financialYear: FY })).body.statutoryRulesSeeded).toBe(0);

    let rules = await listed(t);
    const kar = find(rules, 'PT', 'Karnataka'); const pf = find(rules, 'PF');
    expectStatus(await t.patch(`${BASE}/${kar._id}`).send({ isVerified: true, notes: 'Checked by our CA' }), 200);
    expectStatus(await t.patch(`${BASE}/${pf._id}`).send({ employeeRatePercent: 9 }), 200);       // a wrong edit on an unverified rule

    const refresh = await t.post(`${BASE}/seed`).send({ financialYear: FY, refresh: true });
    expect(refresh.body).toMatchObject({ statutoryRulesRetired: 4, statutoryRulesSeeded: 4 });
    rules = await listed(t);
    expect(rules).toHaveLength(5);
    expect(find(rules, 'PF').employeeRatePercent).toBe(12);                                         // back to the default
    expect(find(rules, 'PT', 'Karnataka')).toMatchObject({ _id: kar._id, isVerified: true, notes: 'Checked by our CA' }); // untouched
  });
});

describe('Create', () => {
  it('TC-STAT-010 an admin can add a PT rule for another state, a PF/ESI rate and an LWF amount; numbers typed as text are stored as numbers', async () => {
    const { t } = await ws();
    const tn = await t.post(BASE).send(pt({ slabs: [{ uptoAmount: '21000', amount: '0' }, { uptoAmount: '', amount: '208' }] }));
    expectStatus(tn, 201);
    expect(tn.body.rule).toMatchObject({ type: 'PT', state: 'Tamil Nadu', isVerified: false, slabs: [{ uptoAmount: 21000, amount: 0 }, { uptoAmount: null, amount: 208 }] });

    expectStatus(await t.post(BASE).send({ type: 'PF', financialYear: FY, effectiveFrom: '2026-04-01', employeeRatePercent: '12', employerRatePercent: '12', wageCeiling: '15000' }), 201);
    expectStatus(await t.post(BASE).send({ type: 'ESI', financialYear: FY, effectiveFrom: '2026-04-01', employeeRatePercent: 0.75, employerRatePercent: 3.25, wageCeiling: 21000 }), 201);
    const lwf = await t.post(BASE).send({ type: 'LWF', financialYear: FY, effectiveFrom: '2026-04-01', fixedEmployeeAmount: 10, fixedEmployerAmount: 20 });
    expectStatus(lwf, 201);
    expect(lwf.body.rule).toMatchObject({ fixedEmployeeAmount: 10, fixedEmployerAmount: 20, state: null, slabs: [] });
    expect(await listed(t)).toHaveLength(4);
  });

  it('TC-STAT-011 invalid rules are refused with a plain message', async () => {
    const { t } = await ws();
    const bad = async (body: any, re: RegExp) => { const r = await t.post(BASE).send(body); expect(r.status).toBe(400); expect(r.body.message).toMatch(re); };
    await bad({ ...pt(), type: 'XX' }, /type must be/i);
    await bad({ ...pt(), financialYear: undefined }, /financialYear/);
    await bad({ ...pt(), effectiveFrom: 'not-a-date' }, /valid date/i);
    await bad({ ...pt(), state: '  ' }, /state is required/i);
    await bad({ ...pt(), slabs: [] }, /at least one slab/i);
    await bad({ ...pt(), slabs: [{ uptoAmount: 10000, amount: 0 }, { uptoAmount: 5000, amount: 100 }, { uptoAmount: null, amount: 200 }] }, /higher than the slab before/i);
    await bad({ ...pt(), slabs: [{ uptoAmount: 10000, amount: 0 }, { uptoAmount: 20000, amount: 100 }] }, /last slab must have no upper limit/i);
    await bad({ ...pt(), slabs: [{ uptoAmount: null, amount: 0 }, { uptoAmount: null, amount: 100 }] }, /enter the salary limit/i);
    await bad({ ...pt(), slabs: [{ uptoAmount: 10000, amount: -5 }, { uptoAmount: null, amount: 100 }] }, /amount must be 0 or more/i);
    await bad({ type: 'PF', financialYear: FY, effectiveFrom: '2026-04-01', employeeRatePercent: 120 }, /between 0 and 100/i);
    await bad({ type: 'PF', financialYear: FY, effectiveFrom: '2026-04-01' }, /rate for PF/i);
    await bad({ type: 'ESI', financialYear: FY, effectiveFrom: '2026-04-01', employeeRatePercent: 0.75, wageCeiling: -1 }, /0 or more/i);
    await bad({ type: 'LWF', financialYear: FY, effectiveFrom: '2026-04-01' }, /LWF amount/i);
    expect(await listed(t)).toHaveLength(0);
  });

  it('TC-STAT-012 a second live rule for the same type/state/year is refused (case-insensitive) — edit the existing one', async () => {
    const { t } = await ws();
    expectStatus(await t.post(BASE).send(pt()), 201);
    const dup = await t.post(BASE).send(pt({ state: 'tamil nadu' }));
    expect(dup.status).toBe(409);
    expect(dup.body.message).toMatch(/already exists/i);
    expectStatus(await t.post(BASE).send(pt({ state: 'Kerala' })), 201);                                // another state is fine
    expectStatus(await t.post(BASE).send(pt({ financialYear: '2027-2028' })), 201);                      // another year is fine
    expect((await t.post(BASE).send({ type: 'PF', financialYear: FY, effectiveFrom: '2026-04-01', employeeRatePercent: 12 })).status).toBe(201);
    expect((await t.post(BASE).send({ type: 'PF', financialYear: FY, effectiveFrom: '2026-04-01', employeeRatePercent: 12 })).status).toBe(409);
  });
});

describe('Edit and delete', () => {
  it('TC-STAT-020 editing slabs/rates/dates/notes works; an invalid edit is refused and leaves the rule unchanged; type and state cannot be changed', async () => {
    const { t } = await ws();
    const id = (await t.post(BASE).send(pt())).body.rule._id;

    const ok = await t.patch(`${BASE}/${id}`).send({ slabs: [{ uptoAmount: '20000', amount: '0' }, { uptoAmount: '30000', amount: '150' }, { uptoAmount: null, amount: '208' }], notes: 'Revised', effectiveFrom: '2026-07-01', type: 'PF', state: 'Goa' });
    expectStatus(ok, 200);
    expect(ok.body.rule).toMatchObject({ type: 'PT', state: 'Tamil Nadu', notes: 'Revised' });         // type/state ignored
    expect(ok.body.rule.slabs).toEqual([{ uptoAmount: 20000, amount: 0 }, { uptoAmount: 30000, amount: 150 }, { uptoAmount: null, amount: 208 }]);
    expect(ok.body.rule.effectiveFrom).toMatch(/^2026-07-01/);

    const bad = await t.patch(`${BASE}/${id}`).send({ slabs: [{ uptoAmount: 20000, amount: 0 }] });   // last slab has a limit
    expect(bad.status).toBe(400);
    expect((await StatutoryRule.findById(id).lean())!.slabs).toHaveLength(3);                          // unchanged
    expect((await t.patch(`${BASE}/${id}`).send({ effectiveFrom: 'nope' })).status).toBe(400);
    expect((await t.patch(`${BASE}/${id}`).send({ effectiveFrom: '' })).status).toBe(400);
    expectStatus(await t.patch(`${BASE}/${id}`).send({ effectiveTo: '2027-03-31', isActive: false }), 200);
    expect((await t.patch(`${BASE}/${id}`).send({ isVerified: true })).body.rule.isVerified).toBe(true);
    expect((await t.patch(`${BASE}/000000000000000000000000`).send({ notes: 'x' })).status).toBe(404);
  });

  it('TC-STAT-021 a PF rule edit validates against its own type (rate range) and keeps ceilings as numbers', async () => {
    const { t } = await ws();
    const id = (await t.post(BASE).send({ type: 'PF', financialYear: FY, effectiveFrom: '2026-04-01', employeeRatePercent: 12, employerRatePercent: 12, wageCeiling: 15000 })).body.rule._id;
    expect((await t.patch(`${BASE}/${id}`).send({ employeeRatePercent: 101 })).status).toBe(400);
    const ok = await t.patch(`${BASE}/${id}`).send({ wageCeiling: '', employeeRatePercent: '12.5' });
    expectStatus(ok, 200);
    expect(ok.body.rule).toMatchObject({ wageCeiling: null, employeeRatePercent: 12.5 });
  });

  it('TC-STAT-022 delete removes the rule from the list and frees the slot for a new one', async () => {
    const { t } = await ws();
    const id = (await t.post(BASE).send(pt())).body.rule._id;
    expectStatus(await t.delete(`${BASE}/${id}`), 200);
    expect(await listed(t)).toHaveLength(0);
    expect((await t.delete(`${BASE}/${id}`)).status).toBe(404);
    expectStatus(await t.post(BASE).send(pt()), 201);                                                   // same state/year can be re-added
  });
});

describe('Access', () => {
  it('TC-STAT-030 only the owner/Admin can create, edit, delete or seed rules; rules are private to a workspace', async () => {
    const a = await ws(); const b = await ws();
    const id = (await a.t.post(BASE).send(pt())).body.rule._id;
    expect((await a.m.post(BASE).send(pt({ state: 'Goa' }))).status).toBe(403);
    expect((await a.m.patch(`${BASE}/${id}`).send({ notes: 'x' })).status).toBe(403);
    expect((await a.m.delete(`${BASE}/${id}`)).status).toBe(403);
    expect((await a.m.post(`${BASE}/seed`).send({ financialYear: FY })).status).toBe(403);
    expect((await b.t.patch(`${BASE}/${id}`).send({ notes: 'hijack' })).status).toBe(404);              // another workspace can't see it
    expect((await b.t.delete(`${BASE}/${id}`)).status).toBe(404);
    expect(await listed(b.t)).toHaveLength(0);
  });
});
