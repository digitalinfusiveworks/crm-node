/**
 * Popup builder endpoints: meta, edit with optimistic locking, duplicate,
 * validate, preview (draft vs published), published versions + restore,
 * per-popup analytics and the pause / archive / unarchive actions.
 */
import { as, expectStatus } from '../helpers/api';
import { createOwner, createMember } from '../helpers/factories';
import { seedSystemPopupTemplates } from '../../src/services/popupFormService';

async function fromTemplate(type = 'newsletter') {
  await seedSystemPopupTemplates();
  const owner = await createOwner();
  const t = as(owner.token);
  const tpl = (await t.get('/api/popup-forms/templates')).body.templates.find((x: any) => x.key === type);
  const p = await t.post(`/api/popup-forms/templates/${tpl._id}/create`).send({ name: 'Spring sale' });
  expectStatus(p, 201);
  return { owner, t, id: p.body.popup._id as string };
}

describe('Popup builder — editing & versions', () => {
  it('TC-POPB-001 @smoke meta lists enums, limits, assignees, departments and campaigns', async () => {
    const owner = await createOwner();
    await createMember(owner, { name: 'Sam Sales' });
    await as(owner.token).post('/api/popup-forms/campaigns').send({ name: 'Diwali' });
    const meta = await as(owner.token).get('/api/popup-forms/meta');
    expectStatus(meta, 200);
    expect(meta.body.enums.triggerTypes).toContain('exit_intent');
    expect(meta.body.limits.maxDelaySeconds).toBeGreaterThan(0);
    expect(meta.body.assignees.map((a: any) => a.name)).toEqual(expect.arrayContaining([expect.stringMatching(/\(Owner\)$/), 'Sam Sales']));
    expect(meta.body.campaigns.map((c: any) => c.name)).toContain('Diwali');
    expect(meta.body.publicKey).toMatch(/^pk_/);
  });

  it('TC-POPB-002 @smoke edit a draft; stale writes are 409; status changes go through actions', async () => {
    const { t, id } = await fromTemplate();
    const before = (await t.get(`/api/popup-forms/${id}`)).body.popup;
    const camp = await t.post('/api/popup-forms/campaigns').send({ name: 'Spring' });
    const upd = await t.put(`/api/popup-forms/${id}`).send({
      name: 'Spring sale v2', description: 'Updated copy', expectedUpdatedAt: before.updatedAt, campaignId: camp.body.campaign?._id ?? camp.body._id,
      displayRules: { trigger: 'scroll_depth', triggerConfig: { percentage: 40 } }, tags: ['spring', 'sale'],
    });
    expectStatus(upd, 200);
    expect(upd.body.popup).toMatchObject({ name: 'Spring sale v2', description: 'Updated copy' });
    const stale = await t.put(`/api/popup-forms/${id}`).send({ name: 'x', expectedUpdatedAt: before.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_WRITE');
    expect((await t.put(`/api/popup-forms/${id}`).send({ status: 'published' })).status).toBe(400);
    expect((await t.put('/api/popup-forms/65f0a0a0a0a0a0a0a0a0a0a0').send({ name: 'x' })).status).toBe(404);
  });

  it('TC-POPB-003 @regression duplicate, validate and preview a popup', async () => {
    const { t, id } = await fromTemplate();
    const dup = await t.post(`/api/popup-forms/${id}/duplicate`).send({});
    expectStatus(dup, 201);
    expect(dup.body.popup.name).toMatch(/copy/i);
    expect(dup.body.popup.status).toBe('draft');
    const v = await t.get(`/api/popup-forms/${id}/validate`);
    expectStatus(v, 200);
    expect(Array.isArray(v.body.issues)).toBe(true);
    const prev = await t.get(`/api/popup-forms/${id}/preview`);
    expectStatus(prev, 200);
    expect(prev.body.source).toBe('draft');
    expect(JSON.stringify(prev.body.popup)).not.toMatch(/workspaceId/);
  });

  it('TC-POPB-004 @regression publishing records versions; an older version can be restored into the draft', async () => {
    const { t, id } = await fromTemplate();
    expectStatus(await t.post(`/api/popup-forms/${id}/publish`).send({}), 200);
    expectStatus(await t.put(`/api/popup-forms/${id}`).send({ name: 'Renamed after publish' }), 200);
    const p1 = (await t.get(`/api/popup-forms/${id}`)).body.popup;
    expect(p1.hasUnpublishedChanges).toBe(true);
    expectStatus(await t.post(`/api/popup-forms/${id}/publish`).send({}), 200);
    const versions = await t.get(`/api/popup-forms/${id}/versions`);
    expectStatus(versions, 200);
    expect(versions.body.versions.map((v: any) => v.version)).toEqual([2, 1]);
    const pubPrev = await t.get(`/api/popup-forms/${id}/preview`).query({ version: 'published' });
    expect(pubPrev.body.source).toBe('published');
    const restored = await t.post(`/api/popup-forms/${id}/versions/1/restore`).send({});
    expectStatus(restored, 200);
    expect(restored.body.message).toMatch(/Version 1 restored/);
    expect(restored.body.popup.name).toBe('Spring sale');
    expect((await t.post(`/api/popup-forms/${id}/versions/99/restore`).send({})).status).toBe(404);
    const analytics = await t.get(`/api/popup-forms/${id}/analytics`).query({ from: '2026-01-01', to: '2030-01-01', device: 'desktop' });
    expectStatus(analytics, 200);
  });

  it('TC-POPB-005 @regression pause, archive and unarchive', async () => {
    const { t, id } = await fromTemplate();
    expectStatus(await t.post(`/api/popup-forms/${id}/publish`).send({}), 200);
    for (const [action, status] of [['pause', 'paused'], ['archive', 'archived'], ['unarchive', 'draft']]) {
      const r = await t.post(`/api/popup-forms/${id}/${action}`).send({});
      expectStatus(r, 200);
      expect((await t.get(`/api/popup-forms/${id}`)).body.popup.status).toBe(status);
    }
    const list = await t.get('/api/popup-forms').query({ status: 'draft', q: 'spring', sort: 'name' });
    expectStatus(list, 200);
  });
});
