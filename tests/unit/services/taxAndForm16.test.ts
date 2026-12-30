/**
 * Monthly TDS projection (old vs new regime, YTD self-correction) and the
 * Form 16 PDF renderer.
 */
import { PassThrough } from 'stream';
import { projectMonthlyTds } from '../../../src/services/taxProjectionService';
import { streamForm16Pdf } from '../../../src/utils/form16Pdf';

const slab: any = {
  standardDeduction: 75000, cessPercent: 4,
  slabs: [{ fromAmount: 0, toAmount: 400000, ratePercent: 0 }, { fromAmount: 400000, toAmount: 800000, ratePercent: 5 }, { fromAmount: 800000, toAmount: null, ratePercent: 10 }],
};

describe('services/taxProjectionService', () => {
  it('TC-UNIT-TDS-001 new regime: annualises salary, walks slabs, adds cess and spreads over remaining months', () => {
    const r = projectMonthlyTds({ slab, declaration: null, monthlyGross: 100000, monthsElapsedInFy: 1, monthsRemainingInFy: 12, ytdTaxableGross: 0, ytdTdsDeducted: 0 });
    expect(r.annualTaxableIncome).toBe(1125000);
    expect(r.annualTaxPayable).toBeCloseTo((20000 + 32500) * 1.04);
    expect(r.monthlyTds).toBe(Math.round(r.annualTaxPayable / 12));
  });

  it('TC-UNIT-TDS-002 old regime deductions, other income and YTD TDS self-correct the monthly figure', () => {
    const declaration: any = { regime: 'old', declaredDeductions: [{ declaredAmount: 150000 }, { declaredAmount: 50000 }], otherIncomeDeclared: 20000, previousEmployerIncome: 0 };
    const r = projectMonthlyTds({ slab, declaration, monthlyGross: 100000, monthsElapsedInFy: 6, monthsRemainingInFy: 6, ytdTaxableGross: 600000, ytdTdsDeducted: 100000 });
    expect(r.annualTaxableIncome).toBe(1200000 + 20000 - 75000 - 200000);
    expect(r.monthlyTds).toBe(0); // already over-deducted → never negative
    const last = projectMonthlyTds({ slab, declaration: null, monthlyGross: 50000, monthsElapsedInFy: 12, monthsRemainingInFy: 0, ytdTaxableGross: 1000000, ytdTdsDeducted: 0 });
    expect(last.monthlyTds).toBe(Math.round(last.annualTaxPayable));
    expect(projectMonthlyTds({ slab, declaration: { regime: 'new' } as any, monthlyGross: 10000, monthsElapsedInFy: 1, monthsRemainingInFy: 12, ytdTaxableGross: 0, ytdTdsDeducted: 0 }).annualTaxPayable).toBe(0);
  });
});

describe('utils/form16Pdf', () => {
  it('TC-UNIT-FORM16-001 streams a PDF with download headers', async () => {
    const sink: any = new PassThrough();
    const headers: Record<string, string> = {};
    sink.setHeader = (k: string, v: string) => { headers[k] = v; };
    const chunks: Buffer[] = [];
    sink.on('data', (c: Buffer) => chunks.push(c));
    await streamForm16Pdf(sink, {
      companyName: 'Acme Pvt Ltd', employeeName: 'Esha Employee', employeeCode: 'EMP-7', financialYear: '2025-26',
      grossSalary: 1200000, standardDeduction: 75000, totalDeductionsClaimed: 150000, taxableIncome: 975000, totalTaxDeducted: 61620, regime: 'old', version: 2,
    });
    expect(headers['Content-Type']).toBe('application/pdf');
    expect(headers['Content-Disposition']).toContain('Form16-2025-26-EMP-7.pdf');
    expect(Buffer.concat(chunks).subarray(0, 5).toString()).toBe('%PDF-');
    const noCode: any = new PassThrough();
    const h2: Record<string, string> = {};
    noCode.setHeader = (k: string, v: string) => { h2[k] = v; };
    noCode.resume();
    await streamForm16Pdf(noCode, { companyName: 'A', employeeName: 'Zed', financialYear: '2025-26', grossSalary: 0, standardDeduction: 0, totalDeductionsClaimed: 0, taxableIncome: 0, totalTaxDeducted: 0, regime: 'new', version: 1 });
    expect(h2['Content-Disposition']).toContain('Form16-2025-26-Zed.pdf');
  });
});
