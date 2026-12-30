/**
 * Finance permission modules. Every Finance page / API is gated by one of these keys
 * (each carries Read / Write / Update / Delete), so an owner can grant exactly the
 * areas an employee needs from Team → member → Permissions → Finance.
 *
 * `catalog` and `expenses` pre-date this file and stay in config/modules.ts.
 * The frontend mirror is crm-front src/data/permissionGroups.js (Finance group).
 *
 * Owners and roles with accessLevel "Admin" always pass every check.
 */
export const FINANCE_MODULE_SEEDS = [
  { key: 'quotations',      label: 'Quotations',            description: 'Create, send, duplicate and cancel quotations; convert them to invoices' },
  { key: 'invoices',        label: 'Invoices',              description: 'Create, send and cancel invoices; record and void payments' },
  { key: 'financePayments', label: 'Payments & Collections', description: 'All transactions, collections, outstanding payments, payment reminders and receipts' },
  { key: 'financeRefunds',  label: 'Refunds',               description: 'View refunds (Read), request them (Write) and approve or reject them (Update)' },
  { key: 'expenseAll',      label: 'Expense Overview',      description: 'Expense dashboard and every employee\'s expenses (view across the workspace)' },
  { key: 'expenseApprovals', label: 'Expense Approvals',    description: 'Approve or reject claims (Update) and process reimbursements (Write)' },
  { key: 'expenseSetup',    label: 'Expense Setup',         description: 'Expense categories, vendors and expense policies' },
  { key: 'banking',         label: 'Banking & Reconciliation', description: 'Bank accounts, statements, bank transactions and reconciliation' },
  { key: 'financeTax',      label: 'Tax Management',        description: 'Tax rules, registrations, exemptions, categories and the tax simulator' },
  { key: 'financeReports',  label: 'Financial Reports',     description: 'Revenue, expense, P&L, cash flow, receivables, payables and summary reports, with exports' },
  { key: 'financeSettings', label: 'Finance Settings',      description: 'Finance, invoice, payment and currency settings' },
] as const;

export const FINANCE_MODULE_KEYS: string[] = FINANCE_MODULE_SEEDS.map(m => m.key);
