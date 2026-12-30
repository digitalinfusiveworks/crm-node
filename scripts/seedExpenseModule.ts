/**
 * Demo data seeder for the Expense Management module.
 *
 * Populates one workspace with: a demo employee + department, an expense
 * category tree, vendors, two policies (a workspace-wide default and a
 * stricter Travel-only cap), and ~10 expenses spanning every status /
 * payment-state combination — so the whole module can be clicked through
 * end-to-end (dashboard, all expenses, my expenses, approvals, detail,
 * categories/vendors/policies admin) without manually creating records.
 *
 * Usage (run from the backend project root):
 *   npx ts-node src/scripts/seedExpenseModule.ts --email=you@yourcompany.com
 *
 * Flags:
 *   --email=<email>   Required. Must be an ALREADY REGISTERED workspace
 *                      owner account (the one you log into the CRM with).
 *                      The script seeds data into that owner's workspace.
 *   --reset            Optional. Deletes any previously seeded expenses /
 *                      categories / vendors / policies for this workspace
 *                      first, so you can re-run cleanly.
 *
 * Idempotency: without --reset, re-running is safe — categories, vendors,
 * policies, the department, and the demo employee are found-or-created by
 * name/email, so you won't get duplicates. Expenses themselves are NOT
 * upserted (there's no natural unique key to match on), so re-running
 * without --reset will add another batch of ~10 expenses each time.
 *
 * After seeding, log in as the demo employee to test "My Expenses" /
 * self-submit / self-approval-block flows:
 *   email:    demo.employee@keywordsfly.test
 *   password: Demo@1234
 * (same login screen/endpoint as the owner — the backend tells them apart
 * by account type automatically).
 */

import dotenv from 'dotenv';
dotenv.config();

import mongoose from 'mongoose';
import { connectDB } from '../src/config/db';

import User from '../src/models/User';
import Department from '../src/models/Department';
import Role from '../src/models/Role';
import TeamMember from '../src/models/TeamMember';
import ExpenseCategory from '../src/models/ExpenseCategory';
import ExpenseVendor from '../src/models/ExpenseVendor';
import ExpensePolicy from '../src/models/ExpensePolicy';
import Expense from '../src/models/Expense';
// ─── CLI args ────────────────────────────────────────────────────────────
function getArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}
const OWNER_EMAIL = getArg('email') || process.env.SEED_OWNER_EMAIL;
const RESET = process.argv.includes('--reset');

// ─── helpers ─────────────────────────────────────────────────────────────
function computeTax(amount: number, taxApplicable: boolean, taxRatePercent: number) {
  const taxAmount = taxApplicable ? Math.round(((amount * taxRatePercent) / 100) * 100) / 100 : 0;
  const totalAmount = Math.round((amount + taxAmount) * 100) / 100;
  return { taxAmount, totalAmount };
}

function daysAgo(n: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

async function main() {
  if (!OWNER_EMAIL) {
    console.error(
      '\nUsage: npx ts-node src/scripts/seedExpenseModule.ts --email=you@yourcompany.com [--reset]\n' +
        '  --email   Required. Must be an already-registered workspace owner account.\n' +
        '  --reset   Optional. Wipes previously seeded expense-module data for this workspace first.\n',
    );
    process.exit(1);
  }

  await connectDB();

  const owner = await User.findOne({ email: OWNER_EMAIL.toLowerCase().trim() });
  if (!owner) {
    console.error(
      `\nNo registered user found with email "${OWNER_EMAIL}".\n` +
        `Register / log in to the app with this email first (this script seeds INTO an existing workspace, it does not create one), then re-run.\n`,
    );
    await mongoose.disconnect();
    process.exit(1);
  }

  const workspaceId = owner._id;
  console.log(`\nSeeding workspace: ${owner.name} <${owner.email}> (${workspaceId})`);

  if (RESET) {
    console.log('--reset passed: clearing previously seeded expense-module data for this workspace...');
    await Promise.all([
      Expense.deleteMany({ workspaceId }),
      ExpenseCategory.deleteMany({ workspaceId }),
      ExpenseVendor.deleteMany({ workspaceId }),
      ExpensePolicy.deleteMany({ workspaceId }),
    ]);
  }

  // ─── Department ──────────────────────────────────────────────────────
  let department = await Department.findOne({ workspaceId, name: 'Operations', isDeleted: false });
  if (!department) {
    department = await Department.create({
      workspaceId,
      name: 'Operations',
      description: 'Seeded by seedExpenseModule.ts',
    });
    console.log('  + Department: Operations');
  } else {
    console.log('  = Department: Operations (already existed)');
  }

  // ─── Role + demo TeamMember (the "employee" who files claims) ───────
  let role = await Role.findOne({ workspaceId, name: 'Employee (Demo)', isDeleted: false });
  if (!role) {
    role = await Role.create({
      workspaceId,
      name: 'Employee (Demo)',
      description: 'Seeded demo role — read/write on Expenses only',
      accessLevel: 'Executive',
      isDefault: false,
      permissions: [{ module: 'expenses', permission: { read: true, write: true, update: true, delete: false } }],
    });
    console.log('  + Role: Employee (Demo)');
  } else {
    console.log('  = Role: Employee (Demo) (already existed)');
  }

  const DEMO_EMPLOYEE_EMAIL = 'demo.employee@keywordsfly.test';
  let employee = await TeamMember.findOne({ invitedBy: workspaceId, email: DEMO_EMPLOYEE_EMAIL, isDeleted: false });
  if (!employee) {
    employee = await TeamMember.create({
      invitedBy: workspaceId,
      name: 'Aditi Sharma',
      email: DEMO_EMPLOYEE_EMAIL,
      role: role._id,
      accessType: 'role',
      permissions: role.permissions,
      status: 'active',
      credentialType: 'password',
      tempPassword: 'Demo@1234', // hashed by TeamMember's pre-save hook
      firstLogin: false,
      department: department._id,
      employmentType: 'Full-Time',
      joiningDate: new Date('2024-01-15'),
    });
    console.log(`  + TeamMember: Aditi Sharma <${DEMO_EMPLOYEE_EMAIL}> (login password: Demo@1234)`);
  } else {
    console.log(`  = TeamMember: Aditi Sharma (already existed)`);
  }

  // ─── Categories ───────────────────────────────────────────────────────
  async function upsertCategory(name: string, parentId: mongoose.Types.ObjectId | null = null) {
    let cat = await ExpenseCategory.findOne({ workspaceId, name, parentId, isDeleted: false });
    if (!cat) {
      cat = await ExpenseCategory.create({ workspaceId, name, parentId, isActive: true });
      console.log(`  + Category: ${parentId ? '  └─ ' : ''}${name}`);
    }
    return cat;
  }

  const travel = await upsertCategory('Travel');
  const flights = await upsertCategory('Flights', travel._id as mongoose.Types.ObjectId);
  const hotels = await upsertCategory('Hotels', travel._id as mongoose.Types.ObjectId);
  const meals = await upsertCategory('Meals & Entertainment');
  const supplies = await upsertCategory('Office Supplies');
  const software = await upsertCategory('Software & Subscriptions');
  const facilities = await upsertCategory('Facilities & Rent');

  // ─── Vendors ──────────────────────────────────────────────────────────
  async function nextVendorCodeSeed(): Promise<string> {
    const count = await ExpenseVendor.countDocuments({ workspaceId });
    return `VEN-${String(count + 1).padStart(6, '0')}`;
  }
  async function upsertVendor(name: string, extra: Record<string, any> = {}) {
    let vendor = await ExpenseVendor.findOne({ workspaceId, name, isDeleted: false });
    if (!vendor) {
      vendor = await ExpenseVendor.create({
        workspaceId,
        name,
        vendorCode: await nextVendorCodeSeed(),
        status: 'Active',
        ...extra,
      });
      console.log(`  + Vendor: ${name} (${vendor.vendorCode})`);
    }
    return vendor;
  }

  const uber = await upsertVendor('Uber for Business', {
    category: 'Travel',
    contactName: 'Support Team',
    email: 'billing@uber.example',
    phone: '+91-9900000001',
  });
  const wework = await upsertVendor('WeWork India', {
    category: 'Facilities',
    email: 'accounts@wework.example',
    phone: '+91-9900000002',
  });
  const amazonBiz = await upsertVendor('Amazon Business', {
    category: 'Supplies',
    gstin: '29AAAAA0000A1Z5',
    email: 'billing@amazonbusiness.example',
  });

  // ─── Policies ─────────────────────────────────────────────────────────
  let defaultPolicy = await ExpensePolicy.findOne({ workspaceId, name: 'Default Company Policy', isDeleted: false });
  if (!defaultPolicy) {
    defaultPolicy = await ExpensePolicy.create({
      workspaceId,
      name: 'Default Company Policy',
      description: 'Applies workspace-wide unless a more specific policy overrides it',
      isActive: true,
      categoryIds: [],
      departmentIds: [],
      maxAmount: 50000,
      dailyLimit: 20000,
      categoryLimits: [],
      receiptRequiredAboveAmount: 1000,
      approvalRequiredAboveAmount: 5000,
      advanceRequiredAboveAmount: null,
      restrictedCategoryIds: [],
      allowedPaymentModes: [],
      reimbursementEligible: true,
    });
    console.log('  + Policy: Default Company Policy');
  }

  let travelPolicy = await ExpensePolicy.findOne({ workspaceId, name: 'Travel Category Cap', isDeleted: false });
  if (!travelPolicy) {
    travelPolicy = await ExpensePolicy.create({
      workspaceId,
      name: 'Travel Category Cap',
      description: 'Stricter per-expense cap for Travel category claims',
      isActive: true,
      categoryIds: [travel._id],
      departmentIds: [],
      maxAmount: 15000,
      dailyLimit: null,
      categoryLimits: [{ categoryId: travel._id, maxAmount: 15000 }],
      receiptRequiredAboveAmount: 500,
      approvalRequiredAboveAmount: null,
      advanceRequiredAboveAmount: null,
      restrictedCategoryIds: [],
      allowedPaymentModes: [],
      reimbursementEligible: true,
    });
    console.log('  + Policy: Travel Category Cap');
  }

  // ─── Expenses ─────────────────────────────────────────────────────────
  let seq = (await Expense.countDocuments({ workspaceId })) + 1;
  const year = new Date().getFullYear();
  const nextNum = () => `EXP-${year}-${String(seq++).padStart(6, '0')}`;

  const ownerActor = { id: owner._id, model: 'User' as const, name: owner.name };
  const employeeActor = { id: employee._id, model: 'TeamMember' as const, name: employee.name };

  type Draft = Record<string, any>;
  const rows: Draft[] = [];

  // 1. DRAFT employee claim — untouched, for testing edit/submit from scratch.
  {
    const { taxAmount, totalAmount } = computeTax(4200, false, 0);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'EMPLOYEE_CLAIM',
      expenseDate: daysAgo(1),
      categoryId: flights._id,
      subCategoryId: null,
      description: 'Flight to Mumbai for client kickoff meeting',
      vendorId: uber._id,
      amount: 4200,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'COMPANY_CARD',
      paidBy: 'EMPLOYEE',
      employeeId: employee._id,
      claimAmount: totalAmount,
      reimbursementRequired: true,
      status: 'DRAFT',
      paymentStatus: 'NOT_APPLICABLE',
      createdBy: employee._id,
      createdByModel: 'TeamMember',
      tags: ['client-visit'],
    });
  }

  // 2. UNDER_REVIEW employee claim with a WARNING policy violation (over the
  //    daily limit) — sits in the Approvals queue flagged, not blocked.
  {
    const { taxAmount, totalAmount } = computeTax(22000, false, 0);
    const submittedAt = daysAgo(2);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'EMPLOYEE_CLAIM',
      expenseDate: daysAgo(2),
      submittedAt,
      categoryId: meals._id,
      description: 'Team dinner with visiting client delegation',
      amount: 22000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'CASH',
      paidBy: 'EMPLOYEE',
      employeeId: employee._id,
      claimAmount: totalAmount,
      reimbursementRequired: true,
      status: 'UNDER_REVIEW',
      paymentStatus: 'NOT_APPLICABLE',
      policyViolations: [
        {
          policyId: defaultPolicy._id,
          policyName: defaultPolicy.name,
          rule: 'dailyLimit',
          message: `Total claimed for this day (₹22,000) exceeds the daily limit of ₹20,000`,
          severity: 'warning',
        },
      ],
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: employeeActor.id, actorModel: 'TeamMember', actorName: employeeActor.name },
      ],
      createdBy: employee._id,
      createdByModel: 'TeamMember',
      tags: ['client-visit'],
    });
  }

  // 3. UNDER_REVIEW company expense, clean (no violations).
  {
    const { taxAmount, totalAmount } = computeTax(12000, true, 18);
    const submittedAt = daysAgo(1);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'COMPANY',
      expenseDate: daysAgo(1),
      submittedAt,
      categoryId: software._id,
      description: 'Annual Figma team subscription renewal',
      vendorId: null,
      invoiceNumber: 'INV-FGM-88213',
      taxApplicable: true,
      taxRatePercent: 18,
      taxType: 'GST',
      amount: 12000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'BANK_TRANSFER',
      paidBy: 'COMPANY',
      reimbursementRequired: false,
      status: 'UNDER_REVIEW',
      paymentStatus: 'NOT_APPLICABLE',
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: ownerActor.id, actorModel: 'User', actorName: ownerActor.name },
      ],
      createdBy: owner._id,
      createdByModel: 'User',
      tags: ['software', 'renewal'],
    });
  }

  // 4. APPROVED employee claim, paymentStatus PENDING — ready for
  //    "Process reimbursement" / "Mark paid" testing.
  {
    const { taxAmount, totalAmount } = computeTax(8000, false, 0);
    const submittedAt = daysAgo(5);
    const approvedAt = daysAgo(4);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'EMPLOYEE_CLAIM',
      expenseDate: daysAgo(6),
      submittedAt,
      categoryId: hotels._id,
      description: 'Hotel stay — Bangalore client onsite, 2 nights',
      amount: 8000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'UPI',
      paidBy: 'EMPLOYEE',
      employeeId: employee._id,
      claimAmount: totalAmount,
      approvedAmount: totalAmount,
      reimbursementRequired: true,
      status: 'APPROVED',
      paymentStatus: 'PENDING',
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: employeeActor.id, actorModel: 'TeamMember', actorName: employeeActor.name },
        { action: 'APPROVED', at: approvedAt, actorId: ownerActor.id, actorModel: 'User', actorName: ownerActor.name, note: 'Approved as claimed', approvedAmount: totalAmount },
      ],
      comments: [
        { text: 'Please share the hotel folio when you get a chance.', authorId: owner._id, authorModel: 'User', authorName: owner.name, createdAt: daysAgo(4) },
        { text: 'Uploading it right after this — thanks!', authorId: employee._id, authorModel: 'TeamMember', authorName: employee.name, createdAt: daysAgo(4) },
      ],
      createdBy: employee._id,
      createdByModel: 'TeamMember',
      tags: ['client-visit'],
    });
  }

  // 5. APPROVED employee claim, fully PAID — closed-loop record, approver
  //    trimmed the amount so approvedAmount != claimAmount.
  {
    const { taxAmount, totalAmount } = computeTax(15000, false, 0);
    const submittedAt = daysAgo(12);
    const approvedAt = daysAgo(11);
    const approvedAmount = 14000;
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'EMPLOYEE_CLAIM',
      expenseDate: daysAgo(13),
      submittedAt,
      categoryId: flights._id,
      subCategoryId: null,
      description: 'Return flight — Delhi vendor negotiation trip',
      vendorId: uber._id,
      amount: 15000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'CREDIT_CARD',
      paidBy: 'EMPLOYEE',
      employeeId: employee._id,
      claimAmount: totalAmount,
      approvedAmount,
      reimbursementRequired: true,
      status: 'APPROVED',
      paymentStatus: 'PAID',
      paymentDate: daysAgo(9),
      paymentReference: 'NEFT-REF-000482',
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: employeeActor.id, actorModel: 'TeamMember', actorName: employeeActor.name },
        { action: 'APPROVED', at: approvedAt, actorId: ownerActor.id, actorModel: 'User', actorName: ownerActor.name, note: 'Capped to policy limit for this route', approvedAmount },
      ],
      createdBy: employee._id,
      createdByModel: 'TeamMember',
      tags: ['vendor-negotiation'],
    });
  }

  // 6. REJECTED employee claim — missing receipt.
  {
    const { taxAmount, totalAmount } = computeTax(3000, false, 0);
    const submittedAt = daysAgo(7);
    const rejectedAt = daysAgo(6);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'EMPLOYEE_CLAIM',
      expenseDate: daysAgo(8),
      submittedAt,
      categoryId: supplies._id,
      description: 'Replacement laptop charger and mouse',
      vendorId: amazonBiz._id,
      amount: 3000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'CASH',
      paidBy: 'EMPLOYEE',
      employeeId: employee._id,
      claimAmount: totalAmount,
      reimbursementRequired: true,
      status: 'REJECTED',
      paymentStatus: 'NOT_APPLICABLE',
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: employeeActor.id, actorModel: 'TeamMember', actorName: employeeActor.name },
        { action: 'REJECTED', at: rejectedAt, actorId: ownerActor.id, actorModel: 'User', actorName: ownerActor.name, note: 'Please attach the Amazon invoice and resubmit' },
      ],
      createdBy: employee._id,
      createdByModel: 'TeamMember',
      tags: [],
    });
  }

  // 7. Same claim, reworked and RESUBMITTED — now back in UNDER_REVIEW with
  //    a 3-entry approval history (submit -> reject -> resubmit).
  {
    const { taxAmount, totalAmount } = computeTax(3000, false, 0);
    const submittedAt = daysAgo(7);
    const rejectedAt = daysAgo(6);
    const resubmittedAt = daysAgo(5);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'EMPLOYEE_CLAIM',
      expenseDate: daysAgo(8),
      submittedAt: resubmittedAt,
      categoryId: supplies._id,
      description: 'Replacement laptop charger and mouse (resubmitted with invoice)',
      vendorId: amazonBiz._id,
      invoiceNumber: 'AMZ-INV-771203',
      amount: 3000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'CASH',
      paidBy: 'EMPLOYEE',
      employeeId: employee._id,
      claimAmount: totalAmount,
      reimbursementRequired: true,
      status: 'UNDER_REVIEW',
      paymentStatus: 'NOT_APPLICABLE',
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: employeeActor.id, actorModel: 'TeamMember', actorName: employeeActor.name },
        { action: 'REJECTED', at: rejectedAt, actorId: ownerActor.id, actorModel: 'User', actorName: ownerActor.name, note: 'Please attach the Amazon invoice and resubmit' },
        { action: 'RESUBMITTED', at: resubmittedAt, actorId: employeeActor.id, actorModel: 'TeamMember', actorName: employeeActor.name, note: 'Invoice attached' },
      ],
      createdBy: employee._id,
      createdByModel: 'TeamMember',
      tags: [],
    });
  }

  // 8. COMPANY expense, DRAFT.
  {
    const { taxAmount, totalAmount } = computeTax(6000, false, 0);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'COMPANY',
      expenseDate: daysAgo(0),
      categoryId: meals._id,
      description: 'Team lunch — sprint completion celebration',
      amount: 6000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'COMPANY_CARD',
      paidBy: 'COMPANY',
      reimbursementRequired: false,
      status: 'DRAFT',
      paymentStatus: 'NOT_APPLICABLE',
      createdBy: owner._id,
      createdByModel: 'User',
      tags: ['team-event'],
    });
  }

  // 9. COMPANY expense, APPROVED and already paid at entry (e.g. rent
  //    auto-debited) — accountingStatus RECORDED.
  {
    const { taxAmount, totalAmount } = computeTax(85000, true, 18);
    const submittedAt = daysAgo(20);
    const approvedAt = daysAgo(20);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'COMPANY',
      expenseDate: daysAgo(20),
      submittedAt,
      categoryId: facilities._id,
      description: 'WeWork monthly office rent — September',
      vendorId: wework._id,
      invoiceNumber: 'WW-SEP-2026-441',
      taxApplicable: true,
      taxRatePercent: 18,
      taxType: 'GST',
      amount: 85000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'BANK_TRANSFER',
      paidBy: 'COMPANY',
      reimbursementRequired: false,
      status: 'APPROVED',
      paymentStatus: 'NOT_APPLICABLE',
      accountingStatus: 'RECORDED',
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: ownerActor.id, actorModel: 'User', actorName: ownerActor.name },
        { action: 'APPROVED', at: approvedAt, actorId: ownerActor.id, actorModel: 'User', actorName: ownerActor.name, note: 'Recurring — auto-approved', approvedAmount: totalAmount },
      ],
      createdBy: owner._id,
      createdByModel: 'User',
      tags: ['rent', 'recurring'],
    });
  }

  // 10. UNDER_REVIEW with a BLOCKING violation already attached — inserted
  //     directly (bypassing the real submit-time block) purely so you can
  //     see how the Approvals queue and Detail page render a "Blocked"
  //     item. In real use, submitExpense() would refuse this one outright
  //     until a receipt is attached.
  {
    const { taxAmount, totalAmount } = computeTax(25000, false, 0);
    const submittedAt = daysAgo(1);
    rows.push({
      expenseNumber: nextNum(),
      expenseType: 'EMPLOYEE_CLAIM',
      expenseDate: daysAgo(1),
      submittedAt,
      categoryId: flights._id,
      description: 'Emergency same-day flight — client escalation onsite',
      amount: 25000,
      taxAmount,
      totalAmount,
      currency: 'INR',
      departmentId: department._id,
      paymentMode: 'CREDIT_CARD',
      paidBy: 'EMPLOYEE',
      employeeId: employee._id,
      claimAmount: totalAmount,
      reimbursementRequired: true,
      status: 'UNDER_REVIEW',
      paymentStatus: 'NOT_APPLICABLE',
      policyViolations: [
        {
          policyId: defaultPolicy._id,
          policyName: defaultPolicy.name,
          rule: 'receiptRequiredAboveAmount',
          message: 'Receipt required for amounts above ₹1,000 but none was attached.',
          severity: 'blocking',
        },
        {
          policyId: travelPolicy._id,
          policyName: travelPolicy.name,
          rule: 'maxAmount',
          message: 'Amount (₹25,000) exceeds the Travel category cap of ₹15,000.',
          severity: 'warning',
        },
      ],
      approvalHistory: [
        { action: 'SUBMITTED', at: submittedAt, actorId: employeeActor.id, actorModel: 'TeamMember', actorName: employeeActor.name },
      ],
      createdBy: employee._id,
      createdByModel: 'TeamMember',
      tags: ['urgent'],
    });
  }

  for (const row of rows) {
    row.workspaceId = workspaceId;
    if (row.taxApplicable === undefined) row.taxApplicable = false;
    if (row.taxRatePercent === undefined) row.taxRatePercent = 0;
  }
  await Expense.insertMany(rows);

  console.log(`  + Expenses: ${rows.length} created (numbers ${rows[0].expenseNumber} .. ${rows[rows.length - 1].expenseNumber})`);

  console.log('\nDone. Summary:');
  console.log(`  Categories : Travel (> Flights, Hotels), Meals & Entertainment, Office Supplies, Software & Subscriptions, Facilities & Rent`);
  console.log(`  Vendors    : Uber for Business, WeWork India, Amazon Business`);
  console.log(`  Policies   : Default Company Policy, Travel Category Cap`);
  console.log(`  Expenses   : 1 draft claim, 1 warning-flagged claim, 1 clean company expense, 1 approved/pending-payment claim,`);
  console.log(`               1 approved/paid claim, 1 rejected claim, 1 resubmitted claim, 1 draft company expense,`);
  console.log(`               1 approved/paid-at-entry company expense, 1 blocked-violation claim`);
  console.log(`\nLog in as the demo employee to test "My Expenses" / submit / self-approval-block:`);
  console.log(`  email:    ${DEMO_EMPLOYEE_EMAIL}`);
  console.log(`  password: Demo@1234`);
  console.log(`\nLog in as ${owner.email} (your existing password) to test the Approvals queue, Categories/Vendors/Policies admin, and the Dashboard.\n`);

  await mongoose.disconnect();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('\nSeed failed:', err);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
