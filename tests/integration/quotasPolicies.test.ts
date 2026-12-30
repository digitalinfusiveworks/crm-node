/**
 * Plan quotas when ENFORCE_PLAN_LIMITS is on (free workspace: 1 project,
 * 100 active tasks, 500 MB, no time tracking / export) and expense policies
 * list / detail / update / delete.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner } from '../helpers/factories';
import mongoose from 'mongoose';
import Project from '../../src/models/Project';
import { getPlanForWorkspace, assertProjectQuota, assertTaskQuota, assertStorageQuota, isTimeTrackingEnabled, isExportEnabled, QuotaExceededError, PLAN_LIMITS } from '../../src/utils/quotas';

describe('Plan quotas (utils/quotas)', () => {
  afterEach(() => { process.env.ENFORCE_PLAN_LIMITS = 'false'; });

  it('TC-QUOTA-001 @regression without enforcement every workspace gets the enterprise limits', async () => {
    const owner = await createOwner();
    expect(await getPlanForWorkspace(owner.id)).toEqual(PLAN_LIMITS.enterprise);
    await expect(assertTaskQuota(owner.id, 10_000)).resolves.toBeUndefined();
    await expect(assertStorageQuota(owner.id, 1e15, 1e15)).resolves.toBeUndefined();
  });

  it('TC-QUOTA-002 @smoke a free workspace is capped once enforcement is on', async () => {
    const owner = await createOwner();
    process.env.ENFORCE_PLAN_LIMITS = 'true';
    const plan = await getPlanForWorkspace(owner.id);
    expect(plan).toMatchObject({ maxProjects: 1, maxActiveTasks: 100 });
    await expect(assertProjectQuota(owner.id)).resolves.toBeUndefined();
    await Project.collection.insertOne({ workspaceId: new mongoose.Types.ObjectId(owner.id), name: 'P', key: 'PP', isDeleted: false });
    await Project.collection.insertOne({ workspaceId: new mongoose.Types.ObjectId(owner.id), name: 'P2', key: 'PQ', isDeleted: false });
    const err: any = await assertProjectQuota(owner.id).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaExceededError);
    expect(err).toMatchObject({ code: 'PROJECT_LIMIT_REACHED', details: { limit: 1 } });
    await expect(assertTaskQuota(owner.id, 99)).resolves.toBeUndefined();
    await expect(assertTaskQuota(owner.id, 100)).rejects.toMatchObject({ code: 'TASK_LIMIT_REACHED' });
    await expect(assertStorageQuota(owner.id, plan.storageBytes!, 1)).rejects.toMatchObject({ code: 'STORAGE_LIMIT_REACHED' });
    expect(await isTimeTrackingEnabled(owner.id)).toBe(plan.timeTracking);
    expect(await isExportEnabled(owner.id)).toBe(plan.exportEnabled);
  });
});

describe('Expense policies (/api/expense-policies)', () => {
  it('TC-EXPPOL-010 @regression list, fetch, update and delete a policy', async () => {
    const owner = await createOwner();
    const t = as(owner.token);
    const p = await t.post('/api/expense-policies').send({ name: 'Travel', maxAmount: 5000, receiptRequiredAboveAmount: 500, allowedPaymentModes: ['UPI'] });
    expectStatus(p, 201);
    const id = p.body.policy._id;
    await t.post('/api/expense-policies').send({ name: 'Meals', isActive: false });
    expect((await t.get('/api/expense-policies')).body.policies.map((x: any) => x.name)).toEqual(['Travel']);
    expect((await t.get('/api/expense-policies').query({ includeInactive: 'true' })).body.policies).toHaveLength(2);
    expectStatus(await t.get(`/api/expense-policies/${id}`), 200);
    expect((await t.get('/api/expense-policies/65f0a0a0a0a0a0a0a0a0a0a0')).status).toBe(404);
    expect((await t.post('/api/expense-policies').send({ name: '' })).status).toBe(400);
    expect((await t.post('/api/expense-policies').send({ name: 'X', categoryIds: ['65f0a0a0a0a0a0a0a0a0a0a0'] })).status).toBe(400);
    const upd = await t.patch(`/api/expense-policies/${id}`).send({ maxAmount: 8000, name: 'Travel (domestic)' });
    expectStatus(upd, 200);
    expect(upd.body.policy).toMatchObject({ maxAmount: 8000, name: 'Travel (domestic)' });
    const blank = await t.patch(`/api/expense-policies/${id}`).send({ name: '  ' });
    expect(blank.body.policy.name).toBe('Travel (domestic)'); // a blank name is ignored, not saved
    expect((await t.patch('/api/expense-policies/65f0a0a0a0a0a0a0a0a0a0a0').send({ maxAmount: 1 })).status).toBe(404);
    expectStatus(await t.delete(`/api/expense-policies/${id}`), 200);
    expect((await t.delete(`/api/expense-policies/${id}`)).status).toBe(404);
  });
});
