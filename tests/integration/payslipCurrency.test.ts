/**
 * The payslip PDF is printed in the PAYROLL currency (Payroll -> Configuration), not the company/CRM currency.
 * Bug: a workspace whose company currency was AUD printed "AUD 48,000.00" on an INR payroll.
 */
import fs from 'fs';
import PDFDocument from 'pdfkit';
import { PERIOD, WEEKDAYS, setupWorkspace, attend, newRun, calculate, finish } from '../helpers/payrollPeriod';
import User from '../../src/models/User';
import PayrollConfiguration from '../../src/models/PayrollConfiguration';
import { payslipCurrency } from '../../src/controllers/payslips';

const W = WEEKDAYS();

/** Captures every string the PDF writes (pdfkit compresses the file itself, so the text is read as it is drawn). */
async function downloadText(ctx: Awaited<ReturnType<typeof setupWorkspace>>, payslipId: string) {
  const spy = jest.spyOn((PDFDocument as any).prototype, 'text');                    // records the calls, still draws the text
  let drawn = '';
  try {
    const res = await ctx.t.get(`/api/payslips/${payslipId}/download`).buffer(true).parse((r: any, cb: any) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); });
    expect(res.status).toBe(200);
    if (process.env.DUMP_PDF) fs.writeFileSync(process.env.DUMP_PDF, res.body as Buffer);
    drawn = spy.mock.calls.map((c: any[]) => String(c[0])).join('\n');   // read BEFORE restoring: restoring clears the recorded calls
  } finally { spy.mockRestore(); }
  return drawn;
}
async function lockedPayslip(ctx: Awaited<ReturnType<typeof setupWorkspace>>) {
  await attend(ctx, ctx.emps[0].id, W);
  const id = await newRun(ctx); await calculate(ctx, id); await finish(ctx, id);
  return (await ctx.t.get('/api/payslips').query({ period: PERIOD })).body.payslips[0]._id as string;
}

describe('Payslip PDF currency', () => {
  it('TC-PAY-300 [was a bug] a company currency of AUD does not leak onto an INR payroll: amounts print in rupees', async () => {
    const ctx = await setupWorkspace();
    await User.updateOne({ _id: ctx.owner.id }, { currency: 'AUD' });               // the company/CRM currency
    expect((await PayrollConfiguration.findOne({ workspaceId: ctx.owner.id }).lean())!.currency).toBe('INR');
    const text = await downloadText(ctx, await lockedPayslip(ctx));
    expect(text).toContain('Rs. 40,200.00');                                        // net pay (42,000 gross - 1,800 PF)
    expect(text).toContain('Rs. 42,000.00');                                        // gross
    expect(text).not.toMatch(/AUD/);
  });

  it('TC-PAY-301 the payroll configuration is what decides: change it to USD and the same company prints dollars', async () => {
    const ctx = await setupWorkspace();
    await User.updateOne({ _id: ctx.owner.id }, { currency: 'INR' });
    const id = await lockedPayslip(ctx);
    await PayrollConfiguration.updateOne({ workspaceId: ctx.owner.id }, { currency: 'USD' });
    const text = await downloadText(ctx, id);
    expect(text).toContain('$40,200.00');
    expect(text).not.toContain('Rs. ');
  });

  it('TC-PAY-302 the company currency is only a fallback, when the payroll configuration has none', () => {
    expect(payslipCurrency('INR', 'AUD')).toBe('INR');
    expect(payslipCurrency('', 'AUD')).toBe('AUD');
    expect(payslipCurrency(undefined, 'GBP')).toBe('GBP');
    expect(payslipCurrency(null, null)).toBe('INR');
    expect(payslipCurrency('  ', '  ')).toBe('INR');
    expect(payslipCurrency(' USD ', 'AUD')).toBe('USD');
  });
});
