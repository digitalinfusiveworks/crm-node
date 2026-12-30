/** Release-readiness checks: demo data is safe and removable (145); the main screens' queries stay fast at realistic volumes (144). */
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app';
import MarketingCampaign from '../../src/models/MarketingCampaign';
import MarketingConnection from '../../src/models/MarketingConnection';
import MarketingConsent from '../../src/models/MarketingConsent';
import MarketingContact from '../../src/models/MarketingContact';
import MarketingConversation from '../../src/models/MarketingConversation';
import MarketingComment from '../../src/models/MarketingComment';
import MarketingPost from '../../src/models/MarketingPost';
import MarketingSegment from '../../src/models/MarketingSegment';
import { upsertContact } from '../../src/services/marketing/audienceService';
import { saveCampaign } from '../../src/services/marketing/campaignService';
import { DEMO_TAG, removeDemo, seedDemo } from '../../src/services/marketing/demoSeed';
import { createOwner } from '../helpers/factories';

Object.assign(process.env, { TOKEN_ENCRYPTION_KEY: 't'.repeat(40) });
jest.setTimeout(120_000);
const ctxOf = (ws: string) => ({ workspaceId: ws, actor: { id: ws, model: 'User' as const, isOwner: true }, requestId: 'req_rel' });

it('DEMO DATA: clearly labelled, no real personal data, no consent invented, safe to repeat, and removal touches only demo records', async () => {
  const o = await createOwner(); const ws = o.id; const ctx = ctxOf(ws);
  await upsertContact(ctx, { name: 'Real Person', email: 'real@company.test', phone: '+919800000009' }); await saveCampaign(ctx, null, { name: 'Real campaign' });
  const first = await seedDemo(ctx); const second = await seedDemo(ctx);
  assert.deepEqual(second, first, 'running it again replaces, never duplicates');
  const demoContacts: any[] = await MarketingContact.find({ workspaceId: ws, source: 'demo' }).lean();
  assert.equal(demoContacts.length, 6);
  for (const c of demoContacts) { assert.match(c.email, /^demo\.contact\d+@example\.com$/); assert.ok(!c.phoneKey, 'no phone number, so nothing here can be messaged'); assert.ok(c.tags.includes(DEMO_TAG)); assert.match(c.name, /^Demo Contact \d+$/); }
  assert.equal(await MarketingConsent.countDocuments({ workspaceId: ws, contactId: { $in: demoContacts.map((c) => c._id) } }), 0, 'no consent is ever invented');
  const posts: any[] = await MarketingPost.find({ workspaceId: ws }).lean(); assert.ok(posts.length === 2 && posts.every((p) => p.title.startsWith('[DEMO] ')));
  assert.equal(posts.filter((p) => p.status === 'scheduled').length, 1);
  const conn: any = await MarketingConnection.findOne({ workspaceId: ws }).lean(); assert.equal(conn.sandbox, true); assert.equal(conn.displayName, 'Demo sandbox account');
  assert.equal(await MarketingConversation.countDocuments({ workspaceId: ws }), 2); assert.equal(await MarketingComment.countDocuments({ workspaceId: ws }), 1);
  assert.equal(await MarketingSegment.countDocuments({ workspaceId: ws, isDeleted: false, name: /^DEMO — / }), 2); assert.equal(await MarketingCampaign.countDocuments({ workspaceId: ws, name: /^DEMO — / }), 1);
  // the seeded workspace works through the real app
  const ov = await request(app).get('/api/v1/marketing/overview').set('Authorization', `Bearer ${o.token}`); assert.equal(ov.status, 200);
  assert.ok(ov.body.data.upcoming.some((p: any) => p.title === '[DEMO] Scheduled offer'));
  // removal deletes exactly the demo records
  const removed = await removeDemo(ws);
  assert.deepEqual([removed.contacts, removed.posts, removed.conversations, removed.comments, removed.segments, removed.campaigns, removed.accounts], [6, 2, 2, 1, 2, 1, 1]);
  assert.equal(await MarketingContact.countDocuments({ workspaceId: ws }), 1, 'the real contact is untouched'); assert.equal(await MarketingCampaign.countDocuments({ workspaceId: ws }), 1);
  assert.equal(await MarketingPost.countDocuments({ workspaceId: ws }), 0); assert.equal(await MarketingConnection.countDocuments({ workspaceId: ws }), 0);
  assert.deepEqual(Object.values(await removeDemo(ws)).reduce((a, b) => a + b, 0), 0, 'removing twice is harmless');
});

it('PERFORMANCE: the main screens answer within budget at realistic volumes, and list sizes are bounded', async () => {
  const o = await createOwner(); const ws = new mongoose.Types.ObjectId(o.id); const now = Date.now();
  const connId = new mongoose.Types.ObjectId();
  await MarketingConnection.collection.insertOne({ _id: connId, workspaceId: ws, provider: 'sandbox', oauthFamily: null, providerAccountId: 'perf', displayName: 'Perf', accountType: 'channel', scopes: [], grantedCapabilities: ['publish_text', 'read_insights'], status: 'connected', sandbox: true, metadata: {}, createdAt: new Date(), updatedAt: new Date() });
  const N = { posts: 3000, contacts: 5000, convos: 2000 };
  await MarketingPost.collection.insertMany(Array.from({ length: N.posts }, (_, i) => ({ workspaceId: ws, title: `Post ${i}`, contentType: 'text', status: i % 3 ? 'scheduled' : 'published', scheduledAt: new Date(now + (i - 1500) * 3_600_000), timezone: 'UTC', approval: { required: false }, history: [], isDeleted: false, version: 1, aiAssisted: false, utm: { enabled: false }, createdBy: ws, createdAt: new Date(now - i * 60_000), updatedAt: new Date(now - i * 60_000), targets: [{ _id: new mongoose.Types.ObjectId(), connectionId: connId, provider: 'sandbox', caption: `caption ${i}`, hashtags: [], mediaIds: [], altTexts: [], providerOptions: {}, status: i % 3 ? 'scheduled' : 'published' }] })));
  await MarketingContact.collection.insertMany(Array.from({ length: N.contacts }, (_, i) => ({ workspaceId: ws, name: `Person ${i}`, email: `p${i}@example.com`, emailKey: `p${i}@example.com`, tags: i % 10 === 0 ? ['vip'] : [], source: 'import', lifecycle: 'lead', customFields: {}, status: 'active', createdAt: new Date(now - i * 1000), updatedAt: new Date() })));
  await MarketingConversation.collection.insertMany(Array.from({ length: N.convos }, (_, i) => ({ workspaceId: ws, connectionId: connId, provider: 'sandbox', providerConversationId: `c${i}`, participant: { providerUserId: `u${i}`, name: `Customer ${i}` }, internalStatus: i % 4 ? 'open' : 'resolved', labels: [], notes: [], unreadCount: i % 5 ? 0 : 1, lastMessageAt: new Date(now - i * 60_000), lastInboundAt: new Date(now - i * 60_000), lastMessagePreview: `message ${i}`, lastMessageDirection: 'in', createdAt: new Date(now - i * 60_000), updatedAt: new Date() })));
  const budget = (label: string, ms: number, path: string, check?: (b: any) => void) => async () => {
    const t = Date.now(); const r = await request(app).get(`/api/v1/marketing${path}`).set('Authorization', `Bearer ${o.token}`); const took = Date.now() - t;
    assert.equal(r.status, 200, `${label}: ${r.status} ${JSON.stringify(r.body).slice(0, 150)}`); assert.ok(took <= ms, `${label} took ${took} ms (budget ${ms} ms)`); check?.(r.body); return took;
  };
  const from = new Date(now - 15 * 86_400_000).toISOString(); const to = new Date(now + 15 * 86_400_000).toISOString();
  const timings = {
    posts: await budget('post list', 2000, '/posts?limit=25', (b) => assert.ok(b.data.length <= 26))(),
    queue: await budget('queue', 2000, '/publishing-queue?limit=25', (b) => { assert.ok(b.data.length <= 26); assert.equal(Object.values(b.meta.counts).reduce((a: any, c: any) => a + c, 0), N.posts); })(),
    calendar: await budget('calendar month', 2500, `/calendar?from=${from}&to=${to}`, (b) => assert.ok(b.data.length <= 500))(),
    inbox: await budget('inbox list + stats', 2000, '/conversations?limit=25', (b) => { assert.ok(b.data.length <= 26); assert.ok(b.meta.stats.open > 0); })(),
    contacts: await budget('contact search', 2000, '/contacts?q=person&limit=25', (b) => assert.ok(b.data.length <= 26))(),
    audience: await budget('audience stats', 2000, '/audiences/stats', (b) => assert.equal(b.data.contacts, N.contacts))(),
    overview: await budget('overview', 4000, `/overview?from=${from}&to=${to}`)(),
  };
  // a dynamic segment over 5,000 contacts is counted, bounded, within budget
  const t = Date.now(); const seg = await request(app).post('/api/v1/marketing/audiences').set('Authorization', `Bearer ${o.token}`).send({ name: 'VIPs', type: 'dynamic', filter: { match: 'all', rules: [{ field: 'tags', op: 'has', value: 'vip' }] } });
  assert.equal(seg.status, 201); assert.equal(seg.body.data.count, N.contacts / 10); assert.ok(Date.now() - t <= 3000, `segment count took ${Date.now() - t} ms`);
  process.stdout.write(`PERF ${JSON.stringify(timings)}\n`);
});
