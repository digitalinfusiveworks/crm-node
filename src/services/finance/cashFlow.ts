import { Types } from 'mongoose';
import { BankAccount, BankDecision, BankStatement } from '../../models/Banking';
import { CURRENCIES } from '../../models/User';
import { FinanceError } from './ledger';

type Period = { start: string; end: string; openingMinor: number; closingMinor: number; periodVersion: number; _id: Types.ObjectId };
type BankRow = { _id: Types.ObjectId; bookingDate: string; signedMinor: number };
type CashLine = { category: string; activity: string; inflowMinor: number; outflowMinor: number; amountMinor: number };

function activityFor(category: string) {
  if (['Bank fee', 'Expense', 'Payroll', 'Customer payment', 'Customer refund', 'Operating'].includes(category)) return 'Operating';
  if (['Investing', 'Financing', 'Transfer'].includes(category)) return category;
  return 'Unclassified';
}

function nextDay(day: string) {
  return new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
}

export function coversCashPeriod(periods: Period[], from: string, to: string) {
  return periods.length > 0 && periods[0].start <= from && periods[periods.length - 1].end >= to &&
    periods.every((period, index) => !index || (
      nextDay(periods[index - 1].end) === period.start && periods[index - 1].closingMinor === period.openingMinor
    ));
}

export function bankCashMovement(rows: BankRow[], opening: number, from: string, to: string, category: (row: BankRow) => string) {
  const lines = new Map<string, CashLine>();
  let openingMinor = opening;
  for (const row of rows) {
    if (row.bookingDate < from) { openingMinor += row.signedMinor; continue; }
    if (row.bookingDate > to) continue;
    const key = category(row);
    const line = lines.get(key) ?? { category: key, activity: activityFor(key), inflowMinor: 0, outflowMinor: 0, amountMinor: 0 };
    line.inflowMinor += Math.max(0, row.signedMinor);
    line.outflowMinor += Math.max(0, -row.signedMinor);
    line.amountMinor += row.signedMinor;
    lines.set(key, line);
  }
  const items = [...lines.values()].sort((a, b) => a.activity.localeCompare(b.activity) || a.category.localeCompare(b.category));
  const inflowMinor = items.reduce((n, line) => n + line.inflowMinor, 0);
  const outflowMinor = items.reduce((n, line) => n + line.outflowMinor, 0);
  return { openingMinor, inflowMinor, outflowMinor, closingMinor: openingMinor + inflowMinor - outflowMinor, items };
}

export async function cashFlowReport(workspaceId: Types.ObjectId, from: string, to: string, currency?: string) {
  const bankCurrency = CURRENCIES.find(code => code === currency);
  const accounts = await BankAccount.find({ workspaceId, ...(currency ? { currency: bankCurrency ?? { $in: [] } } : {}) })
    .select('label currency lastFour archivedAt').sort({ label: 1, _id: 1 }).lean();
  const result = [];
  const missing = [];
  for (const account of accounts) {
    const periods = await BankStatement.find({
      workspaceId, accountId: account._id, currency: account.currency, status: 'committed',
      periodStatus: 'finalized', start: { $lte: to }, end: { $gte: from },
    }).select('start end openingMinor closingMinor periodVersion').sort({ start: 1 }).lean();
    const display = { accountId: account._id, label: account.label, lastFour: account.lastFour, currency: account.currency };
    if (!coversCashPeriod(periods, from, to)) {
      if (periods.length || !account.archivedAt || account.archivedAt.toISOString().slice(0, 10) >= from) missing.push(display);
      continue;
    }
    const rows: BankRow[] = [];
    const categories = new Map<string, string>();
    for (const period of periods) {
      const [statement, decisions] = await Promise.all([
        BankStatement.findOne({
          _id: period._id, workspaceId, status: 'committed', periodStatus: 'finalized', periodVersion: period.periodVersion,
        }).select('+rows').lean(),
        BankDecision.find({ workspaceId, statementId: period._id, active: true }).select('rowId kind sourceKind category').lean(),
      ]);
      if (!statement) throw new FinanceError(409, 'CASH_PERIOD_CHANGED', 'Bank reconciliation changed. Reload the report.');
      rows.push(...statement.rows);
      for (const decision of decisions) {
        categories.set(String(decision.rowId), decision.kind === 'match'
          ? decision.sourceKind === 'refund' ? 'Customer refund' : 'Customer payment'
          : decision.category || 'Unclassified');
      }
    }
    const stillFinalized = await BankStatement.countDocuments({
      workspaceId, status: 'committed', periodStatus: 'finalized',
      $or: periods.map(period => ({ _id: period._id, periodVersion: period.periodVersion })),
    });
    if (stillFinalized !== periods.length) throw new FinanceError(409, 'CASH_PERIOD_CHANGED', 'Bank reconciliation changed. Reload the report.');
    result.push({ ...display, ...bankCashMovement(rows, periods[0].openingMinor, from, to,
      row => categories.get(String(row._id)) ?? 'Unclassified') });
  }
  return { accounts: result, missing };
}
