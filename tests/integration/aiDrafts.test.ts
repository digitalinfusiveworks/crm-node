/**
 * AI draft generation for the blog and glossary (super admin): provider
 * listing, request validation, parallel providers where one fails, the
 * streaming NDJSON endpoint, and draft normalisation (sanitised HTML,
 * slug, category mapping). The AI providers are faked at `fetch`.
 */
import { api, as, expectStatus } from '../helpers/api';
import { createSuperAdmin, createOwner } from '../helpers/factories';

const draft = {
  title: 'How CRMs help small teams', subtitle: 'A practical guide', slug: '', excerpt: 'Why a CRM matters.',
  contentHtml: '<h2>Intro</h2><p>Teams need one place for leads.</p><script>alert(1)</script>',
  tags: ['CRM', 'crm', 'Sales'], category: 'Sales', focusKeyword: 'crm for small teams', seoTitle: '', seoDescription: '', coverImageAlt: 'Team at work',
  term: 'CRM', definition: 'Customer relationship management.',
};

let fetchMock: jest.SpyInstance;
beforeEach(() => {
  process.env.OPENAI_API_KEY = 'sk-test';
  process.env.GEMINI_API_KEY = 'g-test';
  delete process.env.ANTHROPIC_API_KEY;
  fetchMock = jest.spyOn(global, 'fetch' as any).mockImplementation((async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    if (String(url).includes('openai')) {
      if (body.stream) {
        const text = JSON.stringify(draft);
        const events = [{ choices: [{ delta: { content: text.slice(0, 40) } }] }, { choices: [{ delta: { content: text.slice(40) }, finish_reason: 'stop' }] }];
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(draft) } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }), { status: 200 });
    }
    return new Response('{"error":"quota"}', { status: 429 }); // Gemini fails
  }) as any);
});
afterEach(() => { fetchMock.mockRestore(); delete process.env.OPENAI_API_KEY; delete process.env.GEMINI_API_KEY; });

describe('AI drafts (/api/blog/admin/ai, /api/glossary/admin/ai)', () => {
  it('TC-AIDRAFT-001 @smoke providers list shows which are configured', async () => {
    const sa = await createSuperAdmin();
    const r = await as(sa.token).get('/api/blog/admin/ai/providers');
    expectStatus(r, 200);
    const byId = Object.fromEntries(r.body.providers.map((p: any) => [p.id, p]));
    expect(byId.openai).toMatchObject({ configured: true, model: expect.any(String) });
    expect(byId.claude).toMatchObject({ configured: false, model: null });
  });

  it.each([
    ['a too-short prompt', { prompt: 'hi', providers: ['openai'] }],
    ['a too-long prompt', { prompt: 'x'.repeat(4001), providers: ['openai'] }],
    ['no valid provider', { prompt: 'Write about CRM onboarding for founders', providers: ['bard'] }],
  ])('TC-AIDRAFT-002 @regression %s is a 400 before any AI call', async (_l, body) => {
    const sa = await createSuperAdmin();
    expect((await as(sa.token).post('/api/blog/admin/ai/generate').send(body)).status).toBe(400);
    expect((await as(sa.token).post('/api/blog/admin/ai/generate-stream').send(body)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('TC-AIDRAFT-003 @smoke providers run in parallel; one failing does not block the other; drafts are sanitised', async () => {
    const sa = await createSuperAdmin();
    const r = await as(sa.token).post('/api/blog/admin/ai/generate').send({ prompt: 'Write about CRM onboarding for founders', providers: ['openai', 'gemini', 'claude', 'openai'], tone: 'friendly', length: 'short', audience: 'founders', language: 'English', focusKeyword: 'crm' });
    expectStatus(r, 200);
    const [gpt, gem, claude] = r.body.results;
    expect(r.body.results).toHaveLength(3);
    expect(gpt).toMatchObject({ provider: 'openai', ok: true });
    expect(gpt.draft.contentHtml).not.toContain('<script>');
    expect(gpt.draft).toMatchObject({ slug: 'how-crms-help-small-teams', tags: ['crm', 'sales'], seo: { title: 'How CRMs help small teams' } });
    expect(gpt.draft.readingTime).toBeGreaterThanOrEqual(1);
    expect(gem).toMatchObject({ provider: 'gemini', ok: false, error: 'Gemini request failed (HTTP 429)' });
    expect(claude).toMatchObject({ provider: 'claude', ok: false, error: expect.stringMatching(/not configured/) });
  });

  it('TC-AIDRAFT-004 @regression the stream endpoint emits start → progress → result → complete as NDJSON', async () => {
    const sa = await createSuperAdmin();
    const r = await as(sa.token).post('/api/blog/admin/ai/generate-stream').buffer(true).parse((res, cb) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c: string) => { data += c; }); res.on('end', () => cb(null, data));
    }).send({ prompt: 'Write about CRM onboarding for founders', providers: ['openai', 'gemini'] });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/ndjson/);
    const events = String(r.body).trim().split('\n').map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ type: 'start', providers: ['openai', 'gemini'] });
    expect(events.some((e) => e.type === 'progress' && e.stage === 'done')).toBe(true);
    expect(events.some((e) => e.type === 'progress' && e.stage === 'failed')).toBe(true);
    expect(events.filter((e) => e.type === 'result')).toHaveLength(2);
    const last = events[events.length - 1];
    expect(last.type).toBe('complete');
    expect(last.results.find((x: any) => x.provider === 'openai').ok).toBe(true);
  });

  it('TC-AIDRAFT-005 @regression a model reply without a title or body is reported as unusable', async () => {
    fetchMock.mockImplementation((async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ title: '', contentHtml: '' }) } }] }), { status: 200 })) as any);
    const sa = await createSuperAdmin();
    const r = await as(sa.token).post('/api/blog/admin/ai/generate').send({ prompt: 'Write about CRM onboarding for founders', providers: ['openai'] });
    expect(r.body.results[0]).toMatchObject({ ok: false, error: 'The draft could not be processed. Try again.' });
  });

  it('TC-AIDRAFT-006 @regression glossary AI uses the same flow; workspace users and anonymous callers are refused', async () => {
    const sa = await createSuperAdmin();
    expectStatus(await as(sa.token).get('/api/glossary/admin/ai/providers'), 200);
    const g = await as(sa.token).post('/api/glossary/admin/ai/generate').send({ prompt: 'Define customer churn for SaaS founders', providers: ['openai'] });
    expectStatus(g, 200);
    expect(g.body.results).toHaveLength(1);
    const owner = await createOwner();
    expect((await as(owner.token).get('/api/blog/admin/ai/providers')).status).toBe(403);
    expect((await api().get('/api/blog/admin/ai/providers')).status).toBe(401);
  });
});
