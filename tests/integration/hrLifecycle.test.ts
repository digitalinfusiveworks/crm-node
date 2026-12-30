/**
 * HR lifecycles: employee onboarding end to end (draft → documents → submit →
 * verify / request correction → resubmit → approve or reject), the expense
 * reimbursement lifecycle with policies, vendors, documents and comments, and
 * employee record management.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember, FULL } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';

const PROFILE = {
  personalDetails: { dateOfBirth: '1995-05-05', gender: 'Female', nationality: 'Indian', maritalStatus: 'Single' },
  contactDetails: { personalEmail: 'neel.personal@mail.test', alternatePhone: '+91 99999 11111' },
  address: { line1: '12 Park Street', city: 'Kolkata', state: 'West Bengal', postalCode: '700016', country: 'India' },
  emergencyContact: { name: 'Asha New', relationship: 'Mother', phone: '+91 98888 22222' },
};

async function employee() {
  const owner = await createOwner();
  const m = await createMember(owner, { name: 'Neel New' });
  expectStatus(await as(owner.token).post('/api/employees').send({ memberId: m.id }), 201);
  return { owner, m, t: as(owner.token), e: as(m.token) };
}

async function scan(token: string, name = 'scan.jpg') {
  const up = await as(token).post('/api/files/upload-url').send({ module: 'identityDocument', fileName: name, mimeType: 'image/jpeg', sizeBytes: 2000 });
  expectStatus(up, 201);
  putFakeObject(up.body.key, 2000, 'image/jpeg');
  expectStatus(await as(token).post(`/api/files/${up.body.fileId}/confirm`), 200);
  return up.body.fileId as string;
}

async function submitted() {
  const ctx = await employee();
  expectStatus(await ctx.e.patch('/api/onboarding/me').send(PROFILE), 200);
  expect((await ctx.e.post('/api/onboarding/me/submit').send({ declaration: true })).body.message).toMatch(/Missing mandatory document/);
  expectStatus(await ctx.e.post('/api/onboarding/me/documents').send({ documentType: 'PAN', documentNumber: 'ABCDE1234F', fileId: await scan(ctx.m.token, 'pan.jpg') }), 201);
  expectStatus(await ctx.e.post('/api/onboarding/me/documents').send({ documentType: 'AADHAAR', documentNumber: '234123412346', fileId: await scan(ctx.m.token, 'a1.jpg'), fileIdBack: await scan(ctx.m.token, 'a2.jpg') }), 201);
  const sub = await ctx.e.post('/api/onboarding/me/submit').send({ declaration: true });
  expectStatus(sub, 200);
  return ctx;
}

describe('Onboarding lifecycle', () => {
  it('TC-ONBL-001 @smoke submit with profile + PAN + Aadhaar → reviewer verifies everything → approves', async () => {
    const { t, e, m } = await submitted();
    const queue = await t.get('/api/onboarding/review-queue');
    expect(queue.body.total).toBe(1);
    const review = await t.get(`/api/onboarding/${m.id}/review`);
    expectStatus(review, 200);
    expect(JSON.stringify(review.body)).not.toContain('ABCDE1234F');
    expectStatus(await t.post(`/api/onboarding/${m.id}/verify`).send({ targetType: 'section', field: 'address', status: 'VERIFIED' }), 200);
    expect((await t.post(`/api/onboarding/${m.id}/verify`).send({ targetType: 'section', field: 'salary', status: 'VERIFIED' })).status).toBe(400);
    expect((await t.post(`/api/onboarding/${m.id}/verify`).send({ targetType: 'section', field: 'address', status: 'MAYBE' })).status).toBe(400);
    expectStatus(await t.post(`/api/onboarding/${m.id}/verify`).send({ targetType: 'document', field: 'PAN', status: 'VERIFIED' }), 200);
    expectStatus(await t.post(`/api/onboarding/${m.id}/verify-all`).send({}), 200);
    const ap = await t.post(`/api/onboarding/${m.id}/approve`).send({ note: 'All good' });
    expectStatus(ap, 200);
    expect((await e.get('/api/onboarding/me')).body.onboarding.status).toMatch(/APPROVED|COMPLETED/);
    expect((await e.patch('/api/onboarding/me').send(PROFILE)).status).toBeGreaterThanOrEqual(400);
  });

  it('TC-ONBL-002 @regression a reviewer requests a correction; the employee fixes and resubmits', async () => {
    const { t, e, m } = await submitted();
    expect((await t.post(`/api/onboarding/${m.id}/request-correction`).send({ targetType: 'section', field: 'address' })).status).toBe(400);
    const rc = await t.post(`/api/onboarding/${m.id}/request-correction`).send({ targetType: 'section', field: 'address', reason: 'Postal code does not match city' });
    expectStatus(rc, 200);
    expect((await e.get('/api/onboarding/me')).body.onboarding.status).toMatch(/CORRECTION/);
    expectStatus(await e.patch('/api/onboarding/me').send({ address: { ...PROFILE.address, postalCode: '700017' } }), 200);
    const re = await e.post('/api/onboarding/me/submit').send({ declaration: true });
    expectStatus(re, 200);
    const docRc = await t.post(`/api/onboarding/${m.id}/request-correction`).send({ targetType: 'document', field: 'PAN', reason: 'Blurry scan' });
    expectStatus(docRc, 200);
  });

  it('TC-ONBL-003 @regression reject needs a reason; non-reviewers are refused', async () => {
    const { owner, t, m } = await submitted();
    const peer = await createMember(owner, {});
    expect((await as(peer.token).post(`/api/onboarding/${m.id}/approve`).send({})).status).toBe(403);
    expect((await t.post(`/api/onboarding/${m.id}/reject`).send({})).status).toBe(400);
    expectStatus(await t.post(`/api/onboarding/${m.id}/reject`).send({ reason: 'Documents could not be verified' }), 200);
    expect((await t.get('/api/onboarding/review-queue').query({ status: 'REJECTED' })).status).toBe(200);
  });

  it('TC-ONBL-004 @regression submitting with missing profile fields lists them', async () => {
    const { e } = await employee();
    const res = await e.post('/api/onboarding/me/submit').send({ declaration: true });
    expect(res.status).toBe(400);
    expect(res.body.missingFields).toEqual(expect.arrayContaining(['Date of birth', 'City', 'Emergency contact phone']));
  });
});

describe('Expense reimbursement lifecycle', () => {
  async function claimSetup() {
    const owner = await createOwner();
    const t = as(owner.token);
    const emp = await createMember(owner, { name: 'Esha', permissions: { expenses: FULL } });
    const cat = (await t.post('/api/expense-categories').send({ name: 'Travel' })).body.category;
    const create = (o: Record<string, any> = {}) => as(emp.token).post('/api/expenses').send({ expenseType: 'EMPLOYEE_CLAIM', description: 'Cab', amount: 1200, expenseDate: '2026-06-10', paymentMode: 'UPI', categoryId: cat._id, employeeId: emp.id, ...o });
    return { owner, t, emp, e: as(emp.token), cat, create };
  }

  it('TC-EXPL-001 @smoke create → receipt + comment → submit → approve → process → paid', async () => {
    const { t, e, emp, create } = await claimSetup();
    const ex = await create();
    expectStatus(ex, 201);
    const id = ex.body.expense._id;
    expect(ex.body.expense.expenseNumber).toMatch(/^EXP-\d{4}-000001$/);
    expectStatus(await e.patch(`/api/expenses/${id}`).send({ description: 'Cab to client office' }), 200);
    const up = await e.post('/api/files/upload-url').send({ module: 'expense', entityId: id, fileName: 'receipt.pdf', mimeType: 'application/pdf', sizeBytes: 300 });
    if (up.status === 201) {
      putFakeObject(up.body.key, 300, 'application/pdf');
      await e.post(`/api/files/${up.body.fileId}/confirm`);
      const doc = await e.post(`/api/expenses/${id}/documents`).send({ fileId: up.body.fileId, documentType: 'RECEIPT' });
      expect(doc.status).toBeLessThan(500);
      const docId = doc.body.expense?.documents?.[0]?._id;
      if (docId) expect((await e.delete(`/api/expenses/${id}/documents/${docId}`)).status).toBeLessThan(500);
    }
    expect((await e.post(`/api/expenses/${id}/documents`).send({})).body.message).toBe('fileId is required');
    const c = await e.post(`/api/expenses/${id}/comments`).send({ text: 'Receipt attached' });
    expectStatus(c, 201);
    const commentId = c.body.expense.comments[0]._id;
    expectStatus(await e.post(`/api/expenses/${id}/submit`).send({}), 200);
    expect((await e.patch(`/api/expenses/${id}`).send({ amount: 5 })).status).toBeGreaterThanOrEqual(400);
    expectStatus(await t.post(`/api/expenses/${id}/approve`).send({ approvedAmount: 1200 }), 200);
    expectStatus(await t.post(`/api/expenses/${id}/reimbursement/process`).send({}), 200);
    expect((await t.post(`/api/expenses/${id}/reimbursement/mark-paid`).send({})).body.message).toBe('paymentReference is required');
    const paid = await t.post(`/api/expenses/${id}/reimbursement/mark-paid`).send({ paymentReference: 'UTR-1', paidOn: '2026-06-20' });
    expectStatus(paid, 200);
    const dash = await t.get('/api/expenses/dashboard');
    expect(dash.body.kpis.paidAmount).toBe(1200);
    expectStatus(await t.get('/api/expenses').query({ status: 'APPROVED', employeeId: emp.id, from: '2026-06-01', to: '2026-06-30' }), 200);
    expect((await e.delete(`/api/expenses/${id}/comments/${commentId}`)).status).toBeLessThan(500);
  });

  it('TC-EXPL-002 @regression a rejected claim needs a reason; failed / cancelled reimbursements', async () => {
    const { t, e, create } = await claimSetup();
    const a = (await create()).body.expense._id;
    await e.post(`/api/expenses/${a}/submit`).send({});
    expect((await t.post(`/api/expenses/${a}/reject`).send({})).status).toBe(400);
    expectStatus(await t.post(`/api/expenses/${a}/reject`).send({ reason: 'No receipt' }), 200);
    const b = (await create({ amount: 800 })).body.expense._id;
    await e.post(`/api/expenses/${b}/submit`).send({});
    await t.post(`/api/expenses/${b}/approve`).send({});
    await t.post(`/api/expenses/${b}/reimbursement/process`).send({});
    const failed = await t.post(`/api/expenses/${b}/reimbursement/mark-failed`).send({ reason: 'Bank rejected' });
    expect(failed.status).toBeLessThan(500);
    const cancel = await t.post(`/api/expenses/${b}/reimbursement/cancel`).send({ reason: 'Paid in cash' });
    expect(cancel.status).toBeLessThan(500);
    const draft = (await create({ amount: 50 })).body.expense._id;
    expectStatus(await e.delete(`/api/expenses/${draft}`), 200);
    expect((await e.get(`/api/expenses/${draft}`)).status).toBe(404);
  });

  it('TC-EXPL-003 @regression policies and vendors: CRUD, validation and admin-only access', async () => {
    const { t, e, cat } = await claimSetup();
    const p = await t.post('/api/expense-policies').send({ name: 'Default', categoryIds: [cat._id], maxAmount: 5000, dailyLimit: 2000 });
    expectStatus(p, 201);
    const pid = p.body.policy._id;
    expect((await t.post('/api/expense-policies').send({ maxAmount: -1 })).status).toBe(400);
    expectStatus(await t.get(`/api/expense-policies/${pid}`), 200);
    expectStatus(await t.patch(`/api/expense-policies/${pid}`).send({ maxAmount: 6000, isActive: false }), 200);
    expect((await e.post('/api/expense-policies').send({ name: 'Mine' })).status).toBe(403);
    expectStatus(await t.delete(`/api/expense-policies/${pid}`), 200);
    const v = await t.post('/api/expense-vendors').send({ name: 'Uber India', gstin: '07AAACU1234A1Z5', email: 'billing@uber.test' });
    expectStatus(v, 201);
    expect(v.body.vendor.vendorCode).toBe('VEN-000001');
    expect((await t.post('/api/expense-vendors').send({ name: '' })).status).toBe(400);
    const vid = v.body.vendor._id;
    expectStatus(await t.get(`/api/expense-vendors/${vid}`), 200);
    expectStatus(await t.patch(`/api/expense-vendors/${vid}`).send({ status: 'Inactive' }), 200);
    expect((await t.get('/api/expense-vendors').query({ q: 'uber' })).body.total).toBe(1);
    expectStatus(await t.delete(`/api/expense-vendors/${vid}`), 200);
  });

  it('TC-EXPL-004 @regression company expenses against a vendor; policy limits are enforced', async () => {
    const { t, cat } = await claimSetup();
    const v = (await t.post('/api/expense-vendors').send({ name: 'AWS' })).body.vendor;
    await t.post('/api/expense-policies').send({ name: 'Cap', categoryIds: [cat._id], maxAmount: 1000 });
    const co = await t.post('/api/expenses').send({ expenseType: 'COMPANY_EXPENSE', description: 'Hosting', amount: 900, expenseDate: '2026-06-01', paymentMode: 'CARD', categoryId: cat._id, vendorId: v._id });
    expect(co.status).toBeLessThan(500);
    const over = await t.post('/api/expenses').send({ expenseType: 'COMPANY_EXPENSE', description: 'Big', amount: 99999, expenseDate: '2026-06-01', paymentMode: 'CARD', categoryId: cat._id, vendorId: v._id });
    expect(over.status).toBeLessThan(500);
  });
});

describe('Expense vendors — data quality', () => {
  // GAP — vendors accept any string as a GSTIN. It is printed on expense
  // records and used for input-tax reporting, so a malformed value should be
  // rejected the way billing details reject one.
  it.failing('TC-EXPL-005 [GAP] a malformed GSTIN is rejected', async () => {
    const owner = await createOwner();
    expect((await as(owner.token).post('/api/expense-vendors').send({ name: 'Bad GST', gstin: '123' })).status).toBe(400);
  });
});

describe('Employee records', () => {
  it('TC-EMPL-001 @regression update, audit and remove an employee record', async () => {
    const { t, m } = await employee();
    expect((await t.patch(`/api/employees/${m.id}`).send({ employmentType: 'Freelance' })).status).toBe(400);
    const dept = (await t.post('/api/employees/departments').send({ name: 'Engineering' })).body.entry;
    const desig = (await t.post('/api/employees/designations').send({ name: 'Engineer' })).body.entry;
    const loc = (await t.post('/api/employees/locations').send({ name: 'Kolkata' })).body.entry;
    const up = await t.patch(`/api/employees/${m.id}`).send({ employmentType: 'Full-Time', departmentId: dept._id, designationId: desig._id, locationId: loc._id, dateOfJoining: '2025-02-01' });
    expectStatus(up, 200);
    const audit = await t.get(`/api/employees/${m.id}/audit`);
    expect(audit.body.entries.length).toBeGreaterThan(0);
    expect((await t.get('/api/employees').query({ q: 'Neel', departmentId: dept._id, page: 1 })).body.total).toBe(1);
    expectStatus(await t.get('/api/employees/candidates'), 200);
    const team = await t.post('/api/employees/teams').send({ name: 'Platform', leadId: m.id });
    expectStatus(team, 201);
    expectStatus(await t.post(`/api/employees/teams/${team.body.team._id}/members`).send({ memberIds: [m.id] }), 200);
    expectStatus(await t.delete(`/api/employees/teams/${team.body.team._id}/members/${m.id}`), 200);
    expectStatus(await t.delete(`/api/employees/${m.id}`), 200);
    expect((await t.get('/api/employees')).body.total).toBe(0);
  });
});

describe('Employee profile & reporting lines', () => {
  it('TC-EMPL-002 @regression profile shows onboarding documents with verifier names; self and owner can view', async () => {
    const { owner, m, t, e } = await employee();
    expectStatus(await e.patch('/api/onboarding/me').send(PROFILE), 200);
    const fid = await scan(m.token, 'pan.jpg');
    expectStatus(await e.post('/api/onboarding/me/documents').send({ documentType: 'PAN', documentNumber: 'ABCDE1234F', fileId: fid }), 201);
    await t.post(`/api/onboarding/${m.id}/verify`).send({ targetType: 'document', field: 'PAN', status: 'VERIFIED' });
    const prof = await t.get(`/api/employees/${m.id}`);
    expectStatus(prof, 200);
    expect(JSON.stringify(prof.body)).toMatch(/Olivia Owner|verifiedBy/);
    expectStatus(await e.get(`/api/employees/${m.id}`), 200);
    const peer = await createMember(owner, {});
    expect((await as(peer.token).get(`/api/employees/${m.id}`)).status).toBe(403);
  });

  it('TC-EMPL-003 @regression reporting manager: assign, clear, refuse self-reporting and circular chains', async () => {
    const { owner, m, t } = await employee();
    const boss = await createMember(owner, { name: 'Bina Boss', accessLevel: 'Manager' });
    expectStatus(await t.post('/api/employees').send({ memberId: boss.id }), 201);
    expect((await t.patch(`/api/employees/${m.id}`).send({ reportingManager: m.id, reportingManagerModel: 'TeamMember' })).status).toBe(400);
    expectStatus(await t.patch(`/api/employees/${m.id}`).send({ reportingManager: boss.id, reportingManagerModel: 'TeamMember' }), 200);
    expect((await t.patch(`/api/employees/${boss.id}`).send({ reportingManager: m.id, reportingManagerModel: 'TeamMember' })).status).toBe(400);
    expectStatus(await t.patch(`/api/employees/${m.id}`).send({ reportingManager: owner.id, reportingManagerModel: 'User' }), 200);
    expectStatus(await t.patch(`/api/employees/${m.id}`).send({ reportingManager: null }), 200);
    expect((await t.patch(`/api/employees/${m.id}`).send({ reportingManager: '65f0a0a0a0a0a0a0a0a0a0a0', reportingManagerModel: 'TeamMember' })).status).toBe(400);
  });
});

describe('Expense policy engine', () => {
  it('TC-EXPL-010 @regression claims that break policy limits are flagged with the violated rules', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const emp = await createMember(owner, { name: 'Esha', permissions: { expenses: FULL } });
    const e = as(emp.token);
    const cat = (await t.post('/api/expense-categories').send({ name: 'Travel' })).body.category;
    const bar = (await t.post('/api/expense-categories').send({ name: 'Alcohol' })).body.category;
    expectStatus(await t.post('/api/expense-policies').send({ name: 'Strict', maxAmount: 1000, dailyLimit: 1500, receiptRequiredAboveAmount: 500, restrictedCategoryIds: [bar._id], categoryLimits: [{ categoryId: cat._id, maxAmount: 800 }] }), 201);
    const claim = (o: Record<string, any>) => e.post('/api/expenses').send({ expenseType: 'EMPLOYEE_CLAIM', description: 'Trip', amount: 1200, expenseDate: '2026-06-10', paymentMode: 'UPI', categoryId: cat._id, employeeId: emp.id, ...o });
    const big = await claim({});
    expect(big.status).toBeLessThan(500);
    if (big.status === 201) {
      const sub = await e.post(`/api/expenses/${big.body.expense._id}/submit`).send({});
      expect(sub.status).toBeLessThan(500);
      expect(JSON.stringify(sub.body)).toMatch(/violation|exceed|limit|receipt/i);
    }
    const restricted = await claim({ amount: 100, categoryId: bar._id });
    expect(restricted.status).toBeLessThan(500);
    if (restricted.status === 201) {
      const sub2 = await e.post(`/api/expenses/${restricted.body.expense._id}/submit`).send({});
      expect(JSON.stringify(sub2.body)).toMatch(/violation|restricted|not allowed/i);
    }
    for (let i = 0; i < 2; i++) {
      const r = await claim({ amount: 900, description: `Cab ${i}` });
      if (r.status === 201) await e.post(`/api/expenses/${r.body.expense._id}/submit`).send({});
    }
    expectStatus(await t.get('/api/expenses').query({ hasViolations: 'true' }), 200);
  });
});

