import { ITaxSlab } from '../models/TaxSlab';
import { ITaxDeclaration } from '../models/TaxDeclaration';
import { sumMoney } from '../utils/payrollMath';

/**
 * Monthly TDS projection (spec §20 "Monthly tax projection", §9.1 tax
 * information on the payslip). Standard India employer-TDS method:
 * annualize the employee's salary, subtract exemptions/deductions for the
 * selected regime, walk the progressive slabs to get annual tax, add cess,
 * then divide the REMAINING annual tax over the REMAINING months in the
 * financial year — so as YTD-already-deducted TDS grows across the year,
 * the remaining monthly deduction self-corrects rather than over/under
 * collecting by year end.
 *
 * This is a standard-method approximation, not a certified tax-compliance
 * engine — spec §20 explicitly requires "reviewed by payroll/compliance
 * specialists" before production use.
 */

export interface TdsProjectionInput {
  slab: ITaxSlab;
  declaration: ITaxDeclaration | null;
  monthlyGross: number; // this month's gross earnings (taxable portion)
  monthsElapsedInFy: number; // months of this FY already paid (including this one)
  monthsRemainingInFy: number; // months left in the FY (including this one) — divisor for the remaining tax
  ytdTaxableGross: number; // gross earnings already paid this FY, NOT including this month
  ytdTdsDeducted: number; // TDS already deducted this FY, NOT including this month
}

function computeSlabTax(annualTaxableIncome: number, slab: ITaxSlab): number {
  let tax = 0;
  for (const row of slab.slabs) {
    if (annualTaxableIncome <= row.fromAmount) continue;
    const upper = row.toAmount != null ? Math.min(annualTaxableIncome, row.toAmount) : annualTaxableIncome;
    const taxableInSlab = Math.max(0, upper - row.fromAmount);
    tax += (taxableInSlab * row.ratePercent) / 100;
  }
  return tax;
}

/**
 * Tax on a given TAXABLE income after the Section 87A rebate and cess.
 *  - taxable <= rebateThreshold : slab tax is reduced by up to rebateMax (so it can reach zero)
 *  - just above the threshold, with marginalRelief: payable tax is capped at (taxable - threshold), so earning
 *    one rupee over the limit never costs more than that rupee in extra tax
 * A slab with no rebate configured (rebateThreshold/rebateMax = 0) behaves exactly as before.
 */
export function annualTaxOnTaxableIncome(taxableIncome: number, slab: ITaxSlab): number {
  const baseTax = computeSlabTax(taxableIncome, slab);
  const threshold = (slab as any).rebateThreshold || 0;
  const rebateMax = (slab as any).rebateMax || 0;
  let tax = baseTax;
  if (threshold > 0 && rebateMax > 0) {
    if (taxableIncome <= threshold) tax = Math.max(0, baseTax - rebateMax);
    else if ((slab as any).marginalRelief) tax = Math.min(baseTax, taxableIncome - threshold);
  }
  return tax + (tax * slab.cessPercent) / 100;
}

/** Annual tax for a projected GROSS annual salary, applying standard deduction, other/previous-employer income and (old regime) declared deductions. */
function annualTaxForGross(projectedAnnualGross: number, slab: ITaxSlab, declaration: ITaxDeclaration | null) {
  const otherIncome = declaration?.otherIncomeDeclared || 0;
  const previousEmployerIncome = declaration?.previousEmployerIncome || 0;
  const grossAnnualIncome = sumMoney([projectedAnnualGross, otherIncome, previousEmployerIncome]);
  const deductionsClaimed = declaration?.regime === 'old'
    ? sumMoney((declaration.declaredDeductions || []).map((d) => d.declaredAmount))
    : 0; // new regime doesn't allow most itemized deductions
  const taxableIncome = Math.max(0, grossAnnualIncome - slab.standardDeduction - deductionsClaimed);
  return { taxableIncome, annualTax: annualTaxOnTaxableIncome(taxableIncome, slab) };
}

export function projectMonthlyTds(input: TdsProjectionInput): { monthlyTds: number; annualTaxableIncome: number; annualTaxPayable: number } {
  const { slab, declaration, monthlyGross, monthsRemainingInFy, ytdTaxableGross } = input;

  // Annualize: what's already been paid this FY + this month's gross, projected flat across the remaining months.
  const projectedAnnualGross = ytdTaxableGross + monthlyGross * monthsRemainingInFy;
  const { taxableIncome, annualTax } = annualTaxForGross(projectedAnnualGross, slab, declaration);

  const remainingTax = Math.max(0, annualTax - input.ytdTdsDeducted);
  const monthlyTds = monthsRemainingInFy > 0 ? Math.round(remainingTax / monthsRemainingInFy) : Math.round(remainingTax);

  return { monthlyTds: Math.max(0, monthlyTds), annualTaxableIncome: taxableIncome, annualTaxPayable: annualTax };
}

/**
 * TDS on a ONE-OFF payment (an off-cycle bonus): the extra annual tax caused by the payment, deducted in full now.
 * `baseAnnualGross` is the employee's projected taxable salary for the year WITHOUT this payment.
 * Later regular runs self-correct because the amount is then part of YTD TDS already deducted.
 */
export function projectOneOffTds(input: { slab: ITaxSlab; declaration: ITaxDeclaration | null; baseAnnualGross: number; oneOffAmount: number }): number {
  if (!(input.oneOffAmount > 0)) return 0;
  const before = annualTaxForGross(input.baseAnnualGross, input.slab, input.declaration).annualTax;
  const after = annualTaxForGross(input.baseAnnualGross + input.oneOffAmount, input.slab, input.declaration).annualTax;
  return Math.max(0, Math.round(after - before));
}

/**
 * TDS true-up for a Full & Final settlement: the person leaves, so there are NO future months to spread tax over.
 * Tax on income actually earned this FY (YTD + this settlement) minus TDS already deducted, collected now.
 */
export function projectFinalSettlementTds(input: { slab: ITaxSlab; declaration: ITaxDeclaration | null; ytdTaxableGross: number; thisRunTaxableGross: number; ytdTdsDeducted: number }): number {
  const { annualTax } = annualTaxForGross(input.ytdTaxableGross + input.thisRunTaxableGross, input.slab, input.declaration);
  return Math.max(0, Math.round(annualTax - input.ytdTdsDeducted));
}
