/**
 * Small pure modules: startup env validation, sales-target maths, lexorank
 * ordering for boards, and plan-change proration.
 */
import { validateEnv, weakSecretReason, assertEnv, MIN_SECRET_LENGTH } from '../../../src/config/envCheck';
import { parseMoney, closeDate, measure, validateAllocations, safeCsv, METRICS } from '../../../src/utils/salesTargetCalculations';
import { between, before, after, sequence } from '../../../src/utils/lexoRank';
import { addInterval, remainingFraction, classifyChange, quoteChange, roundToMajor } from '../../../src/services/payments/proration';

const STRONG = 'k'.repeat(10) + 'Zx9!Qw2#Er4$Ty6%Ui8^Op0&Asdfgh';

describe('config/envCheck', () => {
  it('TC-UNIT-ENV-001 weak secrets are explained', () => {
    expect(weakSecretReason('short')).toMatch(`use at least ${MIN_SECRET_LENGTH}`);
    expect(weakSecretReason('a'.repeat(40))).toBe('is a single repeated character');
    expect(weakSecretReason(STRONG)).toBeNull();
  });

  it('TC-UNIT-ENV-002 missing Mongo URI / JWT secret are errors', () => {
    expect(validateEnv({} as any).errors).toEqual(['MONGO_URI is not set.', expect.stringMatching(/JWT_SECRET is not set/)]);
    expect(validateEnv({ MONGO_URI: 'mongodb://x', JWT_SECRET: '   ' } as any).errors).toHaveLength(1);
  });

  it('TC-UNIT-ENV-003 a weak JWT secret is fatal in production unless explicitly allowed, a warning elsewhere', () => {
    const base = { MONGO_URI: 'mongodb://x', JWT_SECRET: 'changeme' } as any;
    expect(validateEnv(base)).toMatchObject({ errors: [], warnings: [expect.stringMatching(/JWT_SECRET/)] });
    expect(validateEnv({ ...base, NODE_ENV: 'production' }).errors[0]).toMatch(/JWT_SECRET/);
    expect(validateEnv({ ...base, NODE_ENV: 'production', ALLOW_WEAK_JWT_SECRET: 'true' }).errors).toEqual([]);
  });

  it('TC-UNIT-ENV-004 production warnings: document key and dev OTP', () => {
    const prod = { NODE_ENV: 'production', MONGO_URI: 'mongodb://x', JWT_SECRET: STRONG, ALLOW_DEV_OTP: 'true' } as any;
    const w = validateEnv(prod).warnings.join('\n');
    expect(w).toMatch(/DOCUMENT_ENCRYPTION_KEY is not set/);
    expect(w).toMatch(/ALLOW_DEV_OTP/);
    expect(validateEnv({ ...prod, ALLOW_DEV_OTP: undefined, DOCUMENT_ENCRYPTION_KEY: 'weak' }).warnings).toEqual([expect.stringMatching(/DOCUMENT_ENCRYPTION_KEY is only/)]);
  });

  it('TC-UNIT-ENV-005 assertEnv prints warnings and exits(1) on errors', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    assertEnv({ MONGO_URI: 'mongodb://x', JWT_SECRET: 'changeme' } as any);
    expect(warn).toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    assertEnv({} as any);
    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/Refusing to start/));
    warn.mockRestore(); error.mockRestore(); exit.mockRestore();
  });
});

describe('utils/salesTargetCalculations', () => {
  it.each([
    ['₹1,50,000', 'USD', { amount: 150000, currency: 'INR' }],
    ['USD 2.5K', 'INR', { amount: 2500, currency: 'USD' }],
    ['3 lakh', 'INR', { amount: 300000, currency: 'INR' }],
    ['1.2cr', 'INR', { amount: 12000000, currency: 'INR' }],
    ['€10M', 'INR', { amount: 10000000, currency: 'EUR' }],
    ['£1B', 'INR', { amount: 1e9, currency: 'GBP' }],
    ['5000', 'INR', { amount: 5000, currency: 'INR' }],
    ['lots', 'INR', null],
    [null, 'INR', null],
  ])('TC-UNIT-STGTCALC-001 parseMoney(%j) → %j', (raw, cur, expected) => expect(parseMoney(raw, cur)).toEqual(expected));

  it('TC-UNIT-STGTCALC-002 closeDate prefers stage evidence, then creation, then createdAt', () => {
    const at = '2026-03-10T10:00:00Z';
    expect(closeDate({ stage: 'won', activity: [{ type: 'won', at }] })).toEqual(new Date(at));
    expect(closeDate({ stage: 'won', activity: [{ type: 'note', text: 'Updated stage → won on 10 Mar 2026, 10:00 am', at }] })).toEqual(new Date(at));
    expect(closeDate({ stage: 'won', stageEnteredAt: at, activity: [{ type: 'created', at }] })).toEqual(new Date(at));
    expect(closeDate({ stage: 'won', stageEnteredAt: at, createdAt: at, activity: [] })).toEqual(new Date(at));
    expect(closeDate({ stage: 'won', stageEnteredAt: at, createdAt: '2026-01-01', activity: [] })).toBeNull();
  });

  it('TC-UNIT-STGTCALC-003 measure computes revenue, pipeline, win rate and state', () => {
    const owner = { ownerModel: 'User', ownerId: 'u1' };
    const target = { metric: 'revenue', targetValue: 100000, currency: 'INR', status: 'Active', startDate: '2026-01-01', endDate: '2026-12-31', participants: [owner] };
    const now = new Date('2026-06-30T00:00:00Z');
    const deals = [
      { ...owner, stage: 'won', value: '₹60,000', activity: [{ type: 'won', at: '2026-03-01' }] },
      { ...owner, stage: 'lost', value: '₹10,000', activity: [{ type: 'lost', at: '2026-04-01' }] },
      { ...owner, stage: 'prop', value: '50000', probability: 50, expectedClose: '2026-09-01', createdAt: '2026-02-01' },
      { ...owner, stage: 'neg', value: 'TBD', expectedClose: '2026-08-01', createdAt: '2026-02-01' },
      { ...owner, stage: 'qual', value: 'USD 100', expectedClose: '2026-08-01', createdAt: '2026-02-01' },
      { ...owner, stage: 'won', value: '₹1', activity: [] },
      { ownerModel: 'User', ownerId: 'someone-else', stage: 'won', value: '₹999999', activity: [{ type: 'won', at: '2026-03-01' }] },
    ];
    const r = measure(target, deals, 'INR', now);
    expect(r).toMatchObject({ actual: 60000, won: 1, lost: 1, pipeline: 50000, weightedPipeline: 25000, forecast: 85000, remaining: 40000, coverage: 0.5 });
    expect(r.warnings).toEqual({ invalidAmounts: 1, otherCurrency: 1, missingCloseDate: 1 });
    expect(r.state).toBe('On Track');
    expect(measure({ ...target, metric: 'win_rate' }, deals, 'INR', now).actual).toBe(50);
    expect(measure({ ...target, metric: 'qualified_opportunities' }, deals, 'INR', now).actual).toBe(3);
    expect(measure({ ...target, metric: 'deals_won', targetValue: 1 }, deals, 'INR', now).state).toBe('Achieved');
    expect(measure({ ...target, status: 'Paused' }, deals, 'INR', now).state).toBe('Paused');
    expect(measure(target, [], 'INR', new Date('2027-02-01')).state).toBe('Below Target');
    expect(measure(target, [], 'INR', new Date('2025-06-01')).state).toBe('Upcoming');
    expect(measure(target, [], 'INR', new Date('2026-11-01')).state).toBe('At Risk');
    expect(measure({ ...target, metric: 'deals_won' }, [], 'INR', now)).toMatchObject({ forecast: null, forecastGap: null, coverage: null });
    expect(METRICS.map((m) => m.key)).toContain('win_rate');
  });

  it('TC-UNIT-STGTCALC-004 validateAllocations enforces owners, uniqueness, positive values and the parent total', () => {
    const row = (id: string, value: number) => ({ ownerId: id, ownerModel: 'TeamMember', value });
    expect(() => validateAllocations([row('a', 40), row('b', 60)], 100)).not.toThrow();
    expect(() => validateAllocations('x' as any, 100)).toThrow('up to 200');
    expect(() => validateAllocations([{ value: 1 }], 100)).toThrow('Invalid allocation owner');
    expect(() => validateAllocations([row('a', 1), row('a', 2)], 100)).toThrow('only appear once');
    expect(() => validateAllocations([row('a', 0)], 100)).toThrow('positive');
    expect(() => validateAllocations([row('a', 70), row('b', 40)], 100)).toThrow('cannot exceed');
  });

  it('TC-UNIT-STGTCALC-005 safeCsv quotes values and neutralises formula injection', () => {
    expect(safeCsv('Acme "Ltd"')).toBe('"Acme ""Ltd"""');
    expect(safeCsv('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(safeCsv(null)).toBe('""');
  });
});

describe('utils/lexoRank', () => {
  it('TC-UNIT-LEXO-001 between() always sorts strictly between its neighbours', () => {
    expect(between(null, null)).toBe('n');
    const pairs: Array<[string | null, string | null]> = [['a', 'b'], ['a', 'a1'], ['n', null], [null, 'n'], ['az', 'b'], ['0001', '0002']];
    for (const [a, b] of pairs) {
      const r = between(a, b);
      if (a) expect(r > a).toBe(true);
      if (b) expect(r < b).toBe(true);
    }
    expect(between('b', 'a') > 'b').toBe(true); // wrong order → still after prev
  });

  it('TC-UNIT-LEXO-002 before / after / sequence produce ordered, distinct ranks', () => {
    expect(before('n') < 'n').toBe(true);
    expect(before('0001') < '0001').toBe(true);
    expect(after('n') > 'n').toBe(true);
    expect(after('zzzz') > 'zzzz').toBe(true);
    const seq = sequence(25);
    expect(new Set(seq).size).toBe(25);
    expect([...seq].sort()).toEqual(seq);
    const tail = sequence(3, 'm');
    expect(tail[0] > 'm').toBe(true);
    let lo = 'a', hi = 'b';
    for (let i = 0; i < 30; i++) { const mid = between(lo, hi); expect(mid > lo && mid < hi).toBe(true); hi = mid; }
  });
});

describe('services/payments/proration', () => {
  const start = new Date('2026-01-01T00:00:00Z'), end = new Date('2026-01-31T00:00:00Z'), mid = new Date('2026-01-16T00:00:00Z');

  it('TC-UNIT-PRORATE-001 addInterval clamps month ends; remainingFraction is bounded', () => {
    expect(addInterval(new Date('2026-01-31T00:00:00Z'), 'month' as any).toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(addInterval(new Date('2024-02-29T00:00:00Z'), 'year' as any).toISOString()).toBe('2025-02-28T00:00:00.000Z');
    expect(remainingFraction(start, end, mid)).toBeCloseTo(0.5);
    expect(remainingFraction(start, end, new Date('2027-01-01'))).toBe(0);
    expect(remainingFraction(start, end, new Date('2025-01-01'))).toBe(1);
    expect(remainingFraction(end, start, mid)).toBe(0);
  });

  it('TC-UNIT-PRORATE-002 classifyChange: same, upgrade, downgrade', () => {
    expect(classifyChange({ tierRank: 1, interval: 'month' } as any, { tierRank: 1, interval: 'month' } as any)).toBe('same');
    expect(classifyChange({ tierRank: 1, interval: 'month' } as any, { tierRank: 2, interval: 'month' } as any)).toBe('upgrade');
    expect(classifyChange({ tierRank: 1, interval: 'month' } as any, { tierRank: 1, interval: 'year' } as any)).toBe('upgrade');
    expect(classifyChange({ tierRank: 1, interval: 'year' } as any, { tierRank: 2, interval: 'month' } as any)).toBe('downgrade');
    expect(classifyChange({ tierRank: 2, interval: 'month' } as any, { tierRank: 1, interval: 'month' } as any)).toBe('downgrade');
  });

  it('TC-UNIT-PRORATE-003 quoteChange charges the prorated difference or credits the unused period', () => {
    const cur = { tierRank: 1, interval: 'month', priceMinor: 10000, periodStart: start, periodEnd: end } as any;
    expect(quoteChange(cur, { tierRank: 1, interval: 'month', priceMinor: 10000 } as any, mid)).toMatchObject({ kind: 'same', chargeMinor: 0 });
    expect(quoteChange(cur, { tierRank: 0, interval: 'month', priceMinor: 5000 } as any, mid)).toMatchObject({ kind: 'downgrade', effective: 'period_end' });
    expect(quoteChange({ ...cur, trialing: true }, { tierRank: 2, interval: 'month', priceMinor: 20000 } as any, mid)).toMatchObject({ kind: 'upgrade', chargeMinor: 0 });
    expect(quoteChange(cur, { tierRank: 2, interval: 'month', priceMinor: 20000 } as any, mid)).toMatchObject({ kind: 'upgrade', effective: 'now', chargeMinor: 5000 });
    const annual = quoteChange(cur, { tierRank: 1, interval: 'year', priceMinor: 100000 } as any, mid);
    expect(annual).toMatchObject({ kind: 'upgrade', creditMinor: 5000, chargeMinor: 95000 });
    expect(annual.newPeriodEnd!.toISOString()).toBe('2027-01-16T00:00:00.000Z');
    expect(roundToMajor(12349)).toBe(12300);
    expect(roundToMajor(12350)).toBe(12400);
  });
});
