/**
 * HR modules added on Main — Employees (org structure + employee records),
 * Onboarding (self-service + identity documents), Holidays and Expenses.
 */
import TeamMember from '../../src/models/TeamMember';
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember, missingId, FULL, READ_ONLY } from '../helpers/factories';
import { putFakeObject } from '../mocks/s3Service';

describe('Employees — org structure (/api/employees/departments|designations|locations|teams)', () => {
  it.each(['departments', 'designations', 'locations'])('TC-EMP-001 owner manages %s: create → list → rename → duplicate 409 → delete', async (kind) => {
    const owner = await createOwner();
    const created = await as(owner.token).post(`/api/employees/${kind}`).send({ name: 'Engineering' });
    expectStatus(created, 201);
    const id = created.body.entry._id;
    expect((await as(owner.token).post(`/api/employees/${kind}`).send({ name: 'Engineering' })).status).toBe(409);
    expect((await as(owner.token).post(`/api/employees/${kind}`).send({ name: ' ' })).status).toBe(400);
    expect((await as(owner.token).get(`/api/employees/${kind}`)).status).toBe(200);
    expect((await as(owner.token).put(`/api/employees/${kind}/${id}`).send({ name: 'Platform Eng' })).status).toBe(200);
    expect((await as(owner.token).delete(`/api/employees/${kind}/${id}`)).status).toBe(200);
  });

  it('TC-EMP-002 only owner/Admin can change the org structure; employees:read can view', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { employees: READ_ONLY } });
    const none = await createMember(owner, { permissions: {} });
    expect((await as(reader.token).post('/api/employees/departments').send({ name: 'X' })).status).toBe(403);
    expect((await as(reader.token).get('/api/employees/departments')).status).toBe(200);
    expect((await as(none.token).get('/api/employees/departments')).status).toBe(403);
  });
});

describe('Employees — records (/api/employees)', () => {
  it('TC-EMP-010 @smoke a CRM user is added as an employee with an auto employee code; cannot be added twice', async () => {
    const owner = await createOwner();
    const m = await createMember(owner, { name: 'Ira Iyer' });
    const res = await as(owner.token).post('/api/employees').send({ memberId: m.id });
    expectStatus(res, 201);
    expect(res.body.employee).toMatchObject({ name: 'Ira Iyer', isEmployee: true, employeeCode: expect.any(String) });
    expect((await as(owner.token).post('/api/employees').send({ memberId: m.id })).status).toBe(409);
    expect((await as(owner.token).get('/api/employees')).status).toBe(200);
    expect((await as(owner.token).get(`/api/employees/${m.id}/audit`)).status).toBe(200);
  });

  it('TC-EMP-011 validation: memberId required, must be in this workspace, not archived', async () => {
    const owner = await createOwner();
    const archived = await createMember(owner, { status: 'archived' });
    const foreign = await createMember(await createOwner());
    expect((await as(owner.token).post('/api/employees').send({})).status).toBe(400);
    expect((await as(owner.token).post('/api/employees').send({ memberId: foreign.id })).status).toBe(404);
    expect((await as(owner.token).post('/api/employees').send({ memberId: archived.id })).status).toBe(400);
  });

  it('TC-EMP-012 RBAC: employees:write to add, employees:read to list', async () => {
    const owner = await createOwner();
    const reader = await createMember(owner, { permissions: { employees: READ_ONLY } });
    const target = await createMember(owner);
    expect((await as(reader.token).post('/api/employees').send({ memberId: target.id })).status).toBe(403);
    expect((await as(reader.token).get('/api/employees')).status).toBe(200);
  });
});

describe('Employees — editable Employee ID (PATCH /api/employees/:id)', () => {
  async function setup() {
    const owner = await createOwner();
    const m = await createMember(owner, { name: 'Ira Iyer' });
    const other = await createMember(owner, { name: 'Omar Other' });
    await as(owner.token).post('/api/employees').send({ memberId: m.id }).expect(201);
    await as(owner.token).post('/api/employees').send({ memberId: other.id }).expect(201);
    return { owner, m, other };
  }

  it('TC-EMP-013 @regression owner sets a custom Employee ID; it is saved, shown and written to the audit log', async () => {
    const { owner, m } = await setup();
    const res = await as(owner.token).patch(`/api/employees/${m.id}`).send({ employeeCode: '  KF-1001 ', reason: 'Matches HR sheet' });
    expectStatus(res, 200);
    expect(res.body.employee.employeeCode).toBe('KF-1001');
    const profile = await as(owner.token).get(`/api/employees/${m.id}`);
    expect(profile.body.employee.employeeCode).toBe('KF-1001');
    const audit = await as(owner.token).get(`/api/employees/${m.id}/audit`);
    expect(JSON.stringify(audit.body)).toContain('employeeCode');
    expect(JSON.stringify(audit.body)).toContain('KF-1001');
  });

  it('TC-EMP-014 @regression rejects an empty, badly formatted or duplicate (any letter case) ID', async () => {
    const { owner, m, other } = await setup();
    await as(owner.token).patch(`/api/employees/${other.id}`).send({ employeeCode: 'KF-2002' }).expect(200);
    expect((await as(owner.token).patch(`/api/employees/${m.id}`).send({ employeeCode: '   ' })).status).toBe(400);
    expect((await as(owner.token).patch(`/api/employees/${m.id}`).send({ employeeCode: 'has space' })).status).toBe(400);
    expect((await as(owner.token).patch(`/api/employees/${m.id}`).send({ employeeCode: 'x' })).status).toBe(400);
    expect((await as(owner.token).patch(`/api/employees/${m.id}`).send({ employeeCode: 'A'.repeat(31) })).status).toBe(400);
    expect((await as(owner.token).patch(`/api/employees/${m.id}`).send({ employeeCode: 123 })).status).toBe(400);
    const dup = await as(owner.token).patch(`/api/employees/${m.id}`).send({ employeeCode: 'kf-2002' });
    expect(dup.status).toBe(409);
    // Saving someone's own ID again is not a clash.
    expect((await as(owner.token).patch(`/api/employees/${other.id}`).send({ employeeCode: 'KF-2002' })).status).toBe(200);
  });

  it('TC-EMP-015 @regression only owner/Admin may change the ID; other editors can still save org fields', async () => {
    const { owner, m } = await setup();
    const manager = await createMember(owner, { accessLevel: 'Manager', permissions: { employees: FULL } });
    const admin = await createMember(owner, { accessLevel: 'Admin' });

    const denied = await as(manager.token).patch(`/api/employees/${m.id}`).send({ employeeCode: 'KF-3003' });
    expect(denied.status).toBe(403);
    // Re-sending the unchanged ID with other fields (what the edit form does) must not need special rights.
    const current = (await as(owner.token).get(`/api/employees/${m.id}`)).body.employee.employeeCode;
    expect((await as(manager.token).patch(`/api/employees/${m.id}`).send({ employeeCode: current, employmentType: 'Contract' })).status).toBe(200);

    expect((await as(admin.token).patch(`/api/employees/${m.id}`).send({ employeeCode: 'KF-3003' })).status).toBe(200);
    expect((await as(owner.token).get(`/api/employees/${m.id}`)).body.employee.employeeCode).toBe('KF-3003');
  });

  it('TC-EMP-016 @regression the ID can be chosen when adding an employee, otherwise it is auto-generated; same rules apply', async () => {
    const owner = await createOwner();
    const a = await createMember(owner, { name: 'Asha A' });
    const b = await createMember(owner, { name: 'Bala B' });
    const c = await createMember(owner, { name: 'Chen C' });
    const withCode = await as(owner.token).post('/api/employees').send({ memberId: a.id, employeeCode: 'KF-0001' });
    expectStatus(withCode, 201);
    expect(withCode.body.employee.employeeCode).toBe('KF-0001');
    expect((await as(owner.token).post('/api/employees').send({ memberId: b.id, employeeCode: 'kf-0001' })).status).toBe(409);
    const auto = await as(owner.token).post('/api/employees').send({ memberId: c.id });
    expectStatus(auto, 201);
    expect(auto.body.employee.employeeCode).toMatch(/^EMP-\d{6}/);
  });
});

describe('Onboarding (/api/onboarding)', () => {
  async function employee() {
    const owner = await createOwner();
    const m = await createMember(owner, { name: 'Neel New' });
    await as(owner.token).post('/api/employees').send({ memberId: m.id }).expect(201);
    return { owner, m };
  }

  async function uploadIdScan(token: string) {
    const up = await as(token).post('/api/files/upload-url').send({ module: 'identityDocument', fileName: 'pan.jpg', mimeType: 'image/jpeg', sizeBytes: 2000 });
    expectStatus(up, 201);
    putFakeObject(up.body.key, 2000, 'image/jpeg');
    await as(token).post(`/api/files/${up.body.fileId}/confirm`).expect(200);
    return up.body.fileId as string;
  }

  it('TC-ONB-001 users who are not employees are exempt (403 NOT_AN_EMPLOYEE)', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await as(m.token).get('/api/onboarding/me');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NOT_AN_EMPLOYEE');
  });

  it('TC-ONB-002 @smoke an employee saves a draft and uploads a PAN (number is validated and masked)', async () => {
    const { m } = await employee();
    expectStatus(await as(m.token).get('/api/onboarding/me'), 200);
    const draft = await as(m.token).patch('/api/onboarding/me').send({ personalDetails: { dateOfBirth: '1995-05-05' } });
    expectStatus(draft, 200);
    const fileId = await uploadIdScan(m.token);
    const bad = await as(m.token).post('/api/onboarding/me/documents').send({ documentType: 'PAN', documentNumber: '1234', fileId });
    expect(bad.status).toBe(400);
    const ok = await as(m.token).post('/api/onboarding/me/documents').send({ documentType: 'PAN', documentNumber: 'ABCDE1234F', fileId });
    expect([200, 201]).toContain(ok.status);
    expect(JSON.stringify(ok.body)).not.toContain('ABCDE1234F');
  });

  it.each([
    [{ documentType: 'VOTER_ID', documentNumber: 'x', fileId: 'x' }, /documentType must be one of/],
    [{ documentType: 'PAN', fileId: 'x' }, /documentNumber is required/],
    [{ documentType: 'PAN', documentNumber: 'ABCDE1234F' }, /fileId is required/],
    [{ documentType: 'AADHAAR', documentNumber: '123412341234', fileId: 'x' }, /fileIdBack is required for Aadhaar/],
  ])('TC-ONB-003 document validation %j', async (body, message) => {
    const { m } = await employee();
    const res = await as(m.token).post('/api/onboarding/me/documents').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
  });

  it('TC-ONB-004 submission requires the declaration; review endpoints need onboarding permission', async () => {
    const { owner, m } = await employee();
    expect((await as(m.token).post('/api/onboarding/me/submit').send({})).body.message).toBe('You must confirm the declaration before submitting');
    expect((await as(m.token).get('/api/onboarding/review-queue')).status).toBe(403);
    expectStatus(await as(owner.token).get('/api/onboarding/review-queue'), 200);
    expect([400, 404]).toContain((await as(owner.token).post(`/api/onboarding/${m.id}/approve`).send({})).status); // not submitted yet
  });

  // KNOWN BUG — ID-proof scans are generic FileAssets (module "identityDocument"),
  // and GET /api/files lists — and /api/files/:id/url signs — any confirmed file
  // in the workspace. Any colleague can therefore enumerate and download other
  // employees' PAN / Aadhaar / passport scans.
  it("TC-ONB-005 @regression a colleague cannot download another employee's identity document (fixed in #94)", async () => {
    const { owner, m } = await employee();
    const colleague = await createMember(owner);
    const fileId = await uploadIdScan(m.token);
    expect((await as(colleague.token).get(`/api/files/${fileId}/url`)).status).toBe(403);
    expectStatus(await as(m.token).get(`/api/files/${fileId}/url`), 200);
    expectStatus(await as(owner.token).get(`/api/files/${fileId}/url`), 200);
  });

  it("TC-ONB-005b @regression a colleague cannot list another employee's identity document", async () => {
    const { owner, m } = await employee();
    const colleague = await createMember(owner);
    const fileId = await uploadIdScan(m.token);
    const list = await as(colleague.token).get('/api/files?module=identityDocument');
    expect(list.body.files.map((f: any) => String(f._id))).not.toContain(fileId);
  });
});

describe('Holidays (/api/holidays)', () => {
  it('TC-HOL-001 @smoke owner adds a holiday; everyone can list; one per date', async () => {
    const owner = await createOwner();
    const m = await createMember(owner);
    const res = await as(owner.token).post('/api/holidays').send({ date: '2026-08-15', name: 'Independence Day' });
    expectStatus(res, 201);
    expect((await as(owner.token).post('/api/holidays').send({ date: '2026-08-15', name: 'Dup' })).status).toBe(409);
    expect((await as(m.token).get('/api/holidays')).body.holidays).toHaveLength(1);
    expect((await as(m.token).post('/api/holidays').send({ date: '2026-10-02', name: 'Gandhi Jayanti' })).status).toBe(403);
  });

  it.each([
    [{ date: '15-08-2026', name: 'X' }, 'date is required as a valid YYYY-MM-DD'],
    [{ date: '2026-02-30', name: 'X' }, 'date is required as a valid YYYY-MM-DD'],
    [{ date: '2026-08-15', name: '  ' }, 'name is required'],
  ])('TC-HOL-002 validation %j', async (body, message) => {
    const owner = await createOwner();
    const res = await as(owner.token).post('/api/holidays').send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(message);
  });
});

describe('Expenses (/api/expenses)', () => {
  async function setup() {
    const owner = await createOwner();
    const claimant = await createMember(owner, { name: 'Clara Claimant', permissions: { expenses: FULL } });
    const cat = await as(owner.token).post('/api/expense-categories').send({ name: 'Travel' });
    expectStatus(cat, 201);
    return { owner, claimant, cat: cat.body.category };
  }
  const claim = (o: Record<string, any> = {}) => ({ expenseType: 'EMPLOYEE_CLAIM', description: 'Client visit cab', amount: 1200, expenseDate: '2026-06-10', paymentMode: 'UPI', ...o });

  it('TC-EXP-001 @smoke employee claim: create → submit → owner approves', async () => {
    const { owner, claimant, cat } = await setup();
    const created = await as(claimant.token).post('/api/expenses').send(claim({ categoryId: cat._id, employeeId: claimant.id }));
    expectStatus(created, 201);
    const id = created.body.expense._id;
    expect(created.body.expense.status).toBe('DRAFT');
    const sub = await as(claimant.token).post(`/api/expenses/${id}/submit`).send({});
    expectStatus(sub, 200);
    expect((await as(claimant.token).post(`/api/expenses/${id}/approve`).send({})).status).toBe(403); // not admin
    const ok = await as(owner.token).post(`/api/expenses/${id}/approve`).send({ approvedAmount: 1000 });
    expectStatus(ok, 200);
    expect(ok.body.expense.status).toBe('APPROVED');
  });

  it.each([
    [{ expenseType: 'PERSONAL' }, /expenseType must be one of/],
    [{ description: '' }, 'description is required'],
    [{ amount: -5 }, 'amount must be a positive number'],
    [{ expenseDate: undefined }, 'expenseDate is required'],
  ])('TC-EXP-002 validation %j', async (o, message) => {
    const { owner, cat } = await setup();
    const res = await as(owner.token).post('/api/expenses').send(claim({ categoryId: cat._id, ...o }));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(message);
  });

  it('TC-EXP-003 categories: subcategories one level deep; duplicate names 409', async () => {
    const { owner, cat } = await setup();
    const sub = await as(owner.token).post('/api/expense-categories').send({ name: 'Cabs', parentId: cat._id });
    expectStatus(sub, 201);
    expect((await as(owner.token).post('/api/expense-categories').send({ name: 'Too deep', parentId: sub.body.category._id })).status).toBe(400);
    expect((await as(owner.token).post('/api/expense-categories').send({ name: 'Travel' })).status).toBe(409);
    expect((await as(owner.token).post('/api/expense-categories').send({ name: 'X', parentId: missingId() })).status).toBe(400);
  });

  it('TC-EXP-004 RBAC & isolation: no expenses permission → 403; another workspace → 404; policies admin-only', async () => {
    const { owner, claimant, cat } = await setup();
    const none = await createMember(owner, { permissions: {} });
    expect((await as(none.token).get('/api/expenses')).status).toBe(403);
    expect((await as(claimant.token).get('/api/expense-policies')).status).toBe(403);
    expect((await as(claimant.token).get('/api/expenses/dashboard')).status).toBe(403);
    const e = (await as(owner.token).post('/api/expenses').send(claim({ expenseType: 'COMPANY', categoryId: cat._id }))).body.expense;
    expect((await as((await createOwner()).token).get(`/api/expenses/${e._id}`)).status).toBe(404);
  });

  it('TC-EXP-005 the person who raised an expense cannot approve it, even as Admin', async () => {
    const owner = await createOwner();
    const admin = await createMember(owner, { accessLevel: 'Admin' });
    const cat = (await as(owner.token).post('/api/expense-categories').send({ name: 'Meals' })).body.category;
    const e = (await as(admin.token).post('/api/expenses').send(claim({ categoryId: cat._id, employeeId: admin.id }))).body.expense;
    await as(admin.token).post(`/api/expenses/${e._id}/submit`).send({}).expect(200);
    const res = await as(admin.token).post(`/api/expenses/${e._id}/approve`).send({});
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('You cannot approve your own expense');
  });
});

describe('Permission keys vs. stored module keys', () => {
  // Module.key is stored lower-cased ("fieldsales") while routes ask for "fieldSales": utils/permissionKey.ts compares
  // them ignoring case. These modules used to be locked for every non-Admin member.
  it.each([
    ['fieldSales', '/api/field-sales/visits'],
    ['salesTargets', '/api/sales-targets/targets'],
  ])('TC-PERMKEY-002 a member with stored lowercase %s permission can read the module', async (moduleKey, url) => {
    const owner = await createOwner();
    const member = await createMember(owner, { permissions: { [moduleKey.toLowerCase()]: FULL } });
    const stored = (await TeamMember.findById(member.id))!.permissions.map(p => p.module);
    expect(stored).toContain(moduleKey.toLowerCase());
    expect((await as(member.token).get(url)).status).toBe(200);
  });

  it.each([
    ['popupForms', 'get', '/api/popup-forms'],
    ['hireServices', 'get', '/api/hire-services'],
    ['contractsProposals', 'get', '/api/client-documents'],
    ['recruitmentSettings', 'get', '/api/recruitment/settings'],
    ['recruitmentReports', 'get', '/api/recruitment/reports'],
    ['recruitmentExport', 'get', '/api/recruitment/export/candidates'],
    ['recruitmentAudit', 'get', '/api/recruitment/audit'],
  ])('TC-PERMKEY-001 @regression a member granted full "%s" access can use it', async (moduleKey, method, url) => {
    const owner = await createOwner();
    const extra: Record<string, typeof FULL> = moduleKey.startsWith('recruitment') ? { recruitment: FULL } : {};
    const m = await createMember(owner, { permissions: { ...extra, [moduleKey]: FULL, [moduleKey.toLowerCase()]: FULL } });
    const stored = (await TeamMember.findById(m.id))!.permissions.map((p) => p.module);
    expect(stored).toContain(moduleKey.toLowerCase());
    const res = await (as(m.token) as any)[method](url);
    expect(res.status).not.toBe(403);
  });
});
