import { test, expect, authed, Acct } from '../support/marketingFixtures';

const M = '/api/v1/marketing';
const READ = { read: true, write: false, update: false, delete: false };
const when = (min = 30) => new Date(Date.now() + min * 60_000).toISOString();
let n = 0; const key = (p: string) => `${p}-${Date.now()}-${++n}-key`;
const idem = (k: string) => ({ 'Idempotency-Key': k });

async function connectSandbox(owner: Acct) {
  const r = await authed(owner, 'post', `${M}/connections/sandbox/oauth/start`, { data: {} });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()).data.connections[0].id as string;
}

test.describe('Marketing', () => {
  test('TC-MKT-E2E-001 @smoke owner journey: connect, draft, check, approval, schedule (idempotent), queue, calendar, cancel, audit', async ({ owner }) => {
    const cid = await connectSandbox(owner);
    const created = await authed(owner, 'post', `${M}/posts`, { data: { title: 'Launch', contentType: 'text', targets: [{ connectionId: cid, caption: 'We have launched!' }] } });
    expect(created.status(), await created.text()).toBe(201);
    const post = (await created.json()).data; expect(post.status).toBe('draft'); expect(post.sandbox).toBe(true);
    expect((await (await authed(owner, 'post', `${M}/posts/${post.id}/validate`)).json()).data.valid).toBe(true);
    // approval is required by default: scheduling is refused until it is approved
    const early = await authed(owner, 'post', `${M}/posts/${post.id}/schedule`, { data: { scheduledAt: when() }, headers: idem(key('early')) });
    expect((await early.json()).error.code).toBe('APPROVAL_REQUIRED');
    expect((await (await authed(owner, 'post', `${M}/posts/${post.id}/approval-request`)).json()).data.status).toBe('pending_approval');
    expect((await (await authed(owner, 'post', `${M}/posts/${post.id}/approve`)).json()).data.status).toBe('approved');
    expect((await authed(owner, 'post', `${M}/posts/${post.id}/schedule`, { data: { scheduledAt: when() } })).status(), 'an Idempotency-Key is mandatory').toBe(400);
    const k = key('sched'); const body = { scheduledAt: when(), timezone: 'Asia/Kolkata' };
    const s1 = await authed(owner, 'post', `${M}/posts/${post.id}/schedule`, { data: body, headers: idem(k) }); expect(s1.status()).toBe(202);
    const s2 = await authed(owner, 'post', `${M}/posts/${post.id}/schedule`, { data: body, headers: idem(k) });
    expect(s2.headers()['idempotent-replay']).toBe('true'); expect((await s2.json()).data.version).toBe((await s1.json()).data.version);
    const queue = await (await authed(owner, 'get', `${M}/publishing-queue?status=scheduled`)).json(); expect(queue.data.map((p: any) => p.id)).toContain(post.id); expect(queue.meta.counts.scheduled).toBe(1);
    const cal = await (await authed(owner, 'get', `${M}/calendar?from=${new Date(Date.now() - 864e5).toISOString()}&to=${when(60 * 24 * 30)}`)).json(); expect(cal.data.map((p: any) => p.id)).toContain(post.id);
    expect((await (await authed(owner, 'post', `${M}/posts/${post.id}/cancel`)).json()).data.status).toBe('cancelled');
    const audit = (await (await authed(owner, 'get', `${M}/audit-events`)).json()).data.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['post.approved', 'post.scheduled', 'post.cancelled']));
    expect(JSON.stringify(await (await authed(owner, 'get', `${M}/connections`)).json())).not.toMatch(/cipher|accessToken|refreshToken/i);
  });

  test('TC-MKT-E2E-002 @smoke role-based access: a read-only member reads, cannot write, and has no access to other Marketing areas', async ({ owner }) => {
    const m = await owner.addMember({ name: 'Marketing viewer', permissions: { marketing: READ } });
    expect((await authed(m, 'get', `${M}/posts`)).status()).toBe(200);
    expect((await authed(m, 'post', `${M}/posts`, { data: { title: 'x', targets: [] } })).status()).toBe(403);
    for (const p of ['/conversations', '/whatsapp/templates', '/automations', '/ai/usage', '/audit-events']) expect((await authed(m, 'get', `${M}${p}`)).status(), p).toBe(403);
    expect((await authed(m, 'post', `${M}/connections/sandbox/oauth/start`, { data: {} })).status(), 'connecting accounts is a settings permission').toBe(403);
    expect((await authed(owner, 'get', `${M}/conversations`)).status()).toBe(200);
  });

  test('TC-MKT-E2E-003 @regression tenant isolation: another workspace gets 404 for your content and sees none of it', async ({ owner, other }) => {
    const cid = await connectSandbox(owner);
    const post = (await (await authed(owner, 'post', `${M}/posts`, { data: { title: 'Private plan', contentType: 'text', targets: [{ connectionId: cid, caption: 'secret' }] } })).json()).data;
    for (const [method, url] of [['get', `${M}/posts/${post.id}`], ['patch', `${M}/posts/${post.id}`], ['delete', `${M}/posts/${post.id}`], ['post', `${M}/posts/${post.id}/cancel`], ['get', `${M}/posts/${post.id}/attempts`], ['delete', `${M}/connections/${cid}?confirm=true`]] as const) {
      const r = await authed(other, method, url, { data: method === 'get' || method === 'delete' ? undefined : {} }); expect(r.status(), `${method} ${url}`).toBe(404);
    }
    expect((await (await authed(other, 'get', `${M}/posts`)).json()).data).toHaveLength(0); expect((await (await authed(other, 'get', `${M}/connections`)).json()).data).toHaveLength(0);
    expect((await authed(owner, 'get', `${M}/posts/${post.id}`)).status()).toBe(200);
  });

  test('TC-MKT-E2E-004 @regression inbox: a simulated customer message becomes a conversation, can be answered once, and notes stay internal', async ({ owner }) => {
    const cid = await connectSandbox(owner);
    expect((await authed(owner, 'post', `${M}/sandbox/simulate-inbound`, { data: { connectionId: cid, text: 'Do you ship to Pune?', name: 'Ananya' } })).status()).toBe(201);
    const list = (await (await authed(owner, 'get', `${M}/conversations`)).json()); expect(list.data).toHaveLength(1);
    const convo = list.data[0]; expect(convo.participant.name).toBe('Ananya'); expect(convo.unreadCount).toBe(1); expect(list.meta.stats.awaitingReply).toBe(1);
    const detail = (await (await authed(owner, 'get', `${M}/conversations/${convo.id}`)).json()).data; expect(detail.reply).toMatchObject({ supported: true, windowOpen: true });
    expect((await authed(owner, 'post', `${M}/conversations/${convo.id}/replies`, { data: { text: 'Yes!' } })).status(), 'replies need an Idempotency-Key').toBe(400);
    const k = key('reply'); const first = await authed(owner, 'post', `${M}/conversations/${convo.id}/replies`, { data: { text: 'Yes, we ship to Pune.' }, headers: idem(k) }); expect(first.status()).toBe(201);
    const again = await authed(owner, 'post', `${M}/conversations/${convo.id}/replies`, { data: { text: 'Yes, we ship to Pune.' }, headers: idem(k) }); expect(again.headers()['idempotent-replay']).toBe('true');
    const msgs = (await (await authed(owner, 'get', `${M}/conversations/${convo.id}/messages`)).json()).data; expect(msgs.filter((x: any) => x.direction === 'out')).toHaveLength(1);
    expect((await authed(owner, 'post', `${M}/conversations/${convo.id}/notes`, { data: { text: 'Called back' } })).status()).toBe(201);
    expect(JSON.stringify((await (await authed(owner, 'get', `${M}/conversations/${convo.id}/messages`)).json()).data)).not.toContain('Called back');
    expect((await (await authed(owner, 'get', `${M}/conversations`)).json()).meta.stats.awaitingReply).toBe(0);
  });

  test('TC-MKT-E2E-005 @regression consent and a person\'s data: opt-in needs evidence, export lists it, erasure needs explicit confirmation and anonymises', async ({ owner }) => {
    const c = (await (await authed(owner, 'post', `${M}/contacts`, { data: { name: 'Ananya', email: 'ananya@example.com', phone: '+919800000001', source: 'manual' } })).json()).data;
    const noEvidence = await authed(owner, 'post', `${M}/contacts/${c.id}/consent`, { data: { status: 'opted_in', scope: 'marketing' } }); expect(noEvidence.status(), 'a consent rule refusal, not a malformed request').toBe(422); expect((await noEvidence.json()).error.message).toMatch(/evidence|proof|where|when/i);
    expect((await authed(owner, 'post', `${M}/contacts/${c.id}/consent`, { data: { status: 'opted_in', scope: 'marketing', evidenceRef: 'Website form, Oct 2026' } })).status()).toBe(200);
    const exp = (await (await authed(owner, 'get', `${M}/contacts/${c.id}/data-export`)).json()).data; expect(exp.contact.email).toBe('ananya@example.com'); expect(exp.consent[0].evidence).toBe('Website form, Oct 2026');
    expect((await authed(owner, 'post', `${M}/contacts/${c.id}/erase`, { data: {} })).status(), 'erasure is never implicit').toBe(400);
    const done = await (await authed(owner, 'post', `${M}/contacts/${c.id}/erase`, { data: { confirm: true } })).json(); expect(done.data).toMatchObject({ erased: true, suppressionRetained: false });
    const after = (await (await authed(owner, 'get', `${M}/contacts?q=ananya`)).json()).data; expect(after).toHaveLength(0);
    const log = (await (await authed(owner, 'get', `${M}/audit-events`)).json()).data; expect(log.map((e: any) => e.action)).toEqual(expect.arrayContaining(['contact.data_exported', 'contact.erased']));
    expect(JSON.stringify(log)).not.toMatch(/ananya|example\.com/i);
  });

  test('TC-MKT-E2E-006 @regression settings and webhooks: stale edits are refused, locked safeguards cannot be switched off, unsigned webhooks are rejected', async ({ owner, request }) => {
    const s = (await (await authed(owner, 'get', `${M}/settings`)).json()).data;
    expect(s.locked).toEqual(expect.arrayContaining(['messaging.respectOptOut', 'ai.requireHumanReview']));
    expect((await authed(owner, 'patch', `${M}/settings`, { data: { messaging: { respectOptOut: false } }, headers: { 'If-Match': String(s.version) } })).status()).toBe(400);
    expect((await authed(owner, 'patch', `${M}/settings`, { data: { duplicateWarning: false }, headers: { 'If-Match': String(s.version) } })).status()).toBe(200);
    const stale = await authed(owner, 'patch', `${M}/settings`, { data: { duplicateWarning: true }, headers: { 'If-Match': String(s.version) } }); expect(stale.status()).toBe(409); expect((await stale.json()).error.code).toBe('VERSION_CONFLICT');
    const hook = await request.post('/api/v1/webhooks/meta', { headers: { 'content-type': 'application/json' }, data: '{"object":"page","entry":[]}' }); expect(hook.status()).toBe(401);
    expect((await request.get(`${M}/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status()).toBe(403);
    expect((await request.get(`${M}/overview`)).status(), 'no token, no data').toBe(401);
  });

  test('TC-MKT-E2E-007 @regression an unavailable provider says why, and nothing about it can be connected', async ({ owner }) => {
    const dir = (await (await authed(owner, 'get', `${M}/integrations`)).json()).data.directory;
    for (const f of ['linkedin', 'x', 'youtube', 'tiktok', 'google_analytics']) { const d = dir.find((x: any) => x.family === f); expect(d.available, f).toBe(false); expect(d.reason).toMatch(/Switched off on this server/); expect(d.prerequisites.length).toBeGreaterThan(0); }
    const start = await authed(owner, 'post', `${M}/connections/linkedin/oauth/start`, { data: {} }); expect(start.status()).toBe(409); expect((await start.json()).error.code).toBe('PROVIDER_NOT_ENABLED');
  });
});
