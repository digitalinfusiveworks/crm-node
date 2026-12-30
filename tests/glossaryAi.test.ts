import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { BLOG_DRAFT_SCHEMA, GLOSSARY_DRAFT_SCHEMA, GLOSSARY_LENGTH_WORDS, LENGTH_WORDS } from '../src/services/blogAi/schema';
import { BLOG_KIND, GLOSSARY_KIND } from '../src/services/blogAi/kinds';
import { buildJsonContractText } from '../src/services/blogAi/prompt';
import { generateWithProvider, normalizeDraft } from '../src/services/blogAi';
import { makeAiGenerate } from '../src/controllers/aiDraft';

const ENV_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'] as const;
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => { for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

/** Request bodies are JSON on the wire, so compare by value, not by reference. */
const over = (o: unknown) => JSON.parse(JSON.stringify(o));

const RAW_TERM = {
  title: 'Lead Scoring',
  subtitle: 'Ranking leads by how likely they are to buy.',
  slug: 'Lead Scoring!',
  excerpt: 'Lead scoring ranks prospects by buying intent so sales can focus on the best ones.',
  contentHtml: '<p>Lead scoring is a method.</p><h1>Big</h1><script>alert(1)</script><h2>How it works</h2><p><a href="x">Points</a> are added.</p>',
  tags: ['Sales', 'sales', ' Leads ', ''],
  category: 'sales',
  seoTitle: 'Lead Scoring: What It Is',
  seoDescription: 'Lead scoring explained.',
  focusKeyword: 'lead scoring',
  coverImageAlt: 'A funnel with scored leads',
};
const CATEGORIES = [{ _id: 'c1', name: 'Sales' }, { _id: 'c2', name: 'Marketing' }];

function fakeRes() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
}

describe('glossary AI: schema', () => {
  test('has exactly the same wire contract as the blog draft, so one normalizer fits both', () => {
    assert.deepEqual(GLOSSARY_DRAFT_SCHEMA.required, BLOG_DRAFT_SCHEMA.required);
    assert.deepEqual(Object.keys(GLOSSARY_DRAFT_SCHEMA.properties), Object.keys(BLOG_DRAFT_SCHEMA.properties));
    assert.equal(GLOSSARY_DRAFT_SCHEMA.additionalProperties, false);
  });

  test('guidance is glossary-specific, and the blog schema is untouched', () => {
    assert.match(GLOSSARY_DRAFT_SCHEMA.properties.title.description, /term being defined/i);
    assert.match(BLOG_DRAFT_SCHEMA.properties.title.description, /Post headline/);
  });

  test('glossary entries are shorter than posts at every length', () => {
    for (const k of ['short', 'medium', 'long'] as const) {
      assert.ok(GLOSSARY_LENGTH_WORDS[k].maxTokens < LENGTH_WORDS[k].maxTokens);
    }
  });

  test('the Gemini contract embeds whichever schema it is given', () => {
    assert.match(buildJsonContractText(GLOSSARY_DRAFT_SCHEMA), /term being defined/);
    assert.match(buildJsonContractText(), /Post headline/); // default stays the blog schema
  });
});

describe('glossary AI: prompts', () => {
  test('system prompt demands a definition-first body and the same allowed tags', () => {
    const sys = GLOSSARY_KIND.buildSystemPrompt();
    assert.match(sys, /glossary entries/i);
    assert.match(sys, /direct, self-contained definition/);
    assert.match(sys, /ONLY: <h2>, <h3>, <p>/);
    assert.match(sys, /Never use <h1>/);
    assert.doesNotMatch(sys, /blog post/i);
  });

  test('user prompt carries the brief, length target, audience, language and categories', () => {
    const p = GLOSSARY_KIND.buildUserPrompt(
      { prompt: 'Lead scoring', length: 'short', audience: 'agency owners', language: 'Hindi' },
      ['Sales', 'Marketing'],
    );
    assert.match(p, /Lead scoring/);
    assert.match(p, /300-450 words/);
    assert.match(p, /Audience: agency owners/);
    assert.match(p, /Language: Hindi/);
    assert.match(p, /Focus keyword: use the term being defined/);
    assert.match(p, /"Sales", "Marketing"/);
  });

  test('a forced focus keyword wins, and an empty category list is stated', () => {
    const p = GLOSSARY_KIND.buildUserPrompt({ prompt: 'CRM', focusKeyword: 'crm software' }, []);
    assert.match(p, /Focus keyword \(use exactly this\): crm software/);
    assert.match(p, /no glossary categories yet/i);
  });

  test('the blog prompts are unchanged', () => {
    assert.match(BLOG_KIND.buildSystemPrompt(), /blog posts/);
    assert.match(BLOG_KIND.buildUserPrompt({ prompt: 'A guide to CRMs' }, []), /Write a blog post/);
  });
});

describe('glossary AI: normalizeDraft on a glossary draft', () => {
  test('sanitizes HTML, dedupes tags, slugifies and maps the category to a real id', () => {
    const d = normalizeDraft(RAW_TERM, CATEGORIES);
    assert.equal(d.title, 'Lead Scoring');
    assert.equal(d.slug, 'lead-scoring');
    assert.deepEqual(d.tags, ['sales', 'leads']);
    assert.equal(d.categoryId, 'c1');
    assert.equal(d.categoryName, 'Sales');
    assert.doesNotMatch(d.contentHtml, /<script|<h1|<a /);
    assert.match(d.contentHtml, /<h2>Big<\/h2>/); // h1 is demoted, never dropped
    assert.equal(d.seo.focusKeyword, 'lead scoring');
    assert.ok(d.wordCount > 0 && d.readingTime >= 1);
  });

  test('an unknown category becomes null instead of an invented id', () => {
    const d = normalizeDraft({ ...RAW_TERM, category: 'Nope' }, CATEGORIES);
    assert.equal(d.categoryId, null);
  });
});

describe('glossary AI: provider requests use the glossary spec', () => {
  function stubFetch(responder: (url: string, body: any) => unknown) {
    const calls: { url: string; body: any }[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body });
      return new Response(JSON.stringify(responder(String(url), body)), { status: 200 });
    }) as typeof fetch;
    return calls;
  }

  test('Claude is forced to call submit_glossary_term with the glossary schema', async () => {
    process.env.ANTHROPIC_API_KEY = 'k';
    const calls = stubFetch(() => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', input: RAW_TERM }], usage: { input_tokens: 5, output_tokens: 9 } }));
    const r = await generateWithProvider('claude', { prompt: 'Lead scoring', length: 'short' }, CATEGORIES, GLOSSARY_KIND);
    assert.equal(r.ok, true);
    assert.equal(r.draft?.categoryName, 'Sales');
    const b = calls[0].body;
    assert.equal(b.tools[0].name, 'submit_glossary_term');
    assert.deepEqual(b.tool_choice, { type: 'tool', name: 'submit_glossary_term' });
    assert.deepEqual(b.tools[0].input_schema, over(GLOSSARY_DRAFT_SCHEMA));
    assert.equal(b.max_tokens, GLOSSARY_LENGTH_WORDS.short.maxTokens);
    assert.match(b.system, /glossary entries/i);
  });

  test('with no kind given, the blog behaviour is exactly as before', async () => {
    process.env.ANTHROPIC_API_KEY = 'k';
    const calls = stubFetch(() => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', input: RAW_TERM }] }));
    await generateWithProvider('claude', { prompt: 'A guide to CRMs for small teams' }, CATEGORIES);
    assert.equal(calls[0].body.tools[0].name, 'submit_blog_post');
    assert.deepEqual(calls[0].body.tools[0].input_schema, over(BLOG_DRAFT_SCHEMA));
    assert.equal(calls[0].body.max_tokens, LENGTH_WORDS.medium.maxTokens);
  });

  test('OpenAI gets a strict glossary_term json_schema; Gemini gets the glossary contract', async () => {
    process.env.OPENAI_API_KEY = 'k';
    process.env.GEMINI_API_KEY = 'k';
    const calls = stubFetch((url) => url.includes('openai')
      ? { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(RAW_TERM) } }] }
      : { candidates: [{ content: { parts: [{ text: '```json\n' + JSON.stringify(RAW_TERM) + '\n```' }] } }] });
    const [oa, gm] = await Promise.all([
      generateWithProvider('openai', { prompt: 'Lead scoring' }, CATEGORIES, GLOSSARY_KIND),
      generateWithProvider('gemini', { prompt: 'Lead scoring' }, CATEGORIES, GLOSSARY_KIND),
    ]);
    assert.equal(oa.ok, true);
    assert.equal(gm.ok, true);
    const oaBody = calls.find((c) => c.url.includes('openai'))!.body;
    assert.equal(oaBody.response_format.json_schema.name, 'glossary_term');
    assert.deepEqual(oaBody.response_format.json_schema.schema, over(GLOSSARY_DRAFT_SCHEMA));
    const gmBody = calls.find((c) => c.url.includes('googleapis'))!.body;
    assert.match(gmBody.systemInstruction.parts[0].text, /term being defined/);
  });

  test('error messages use the glossary noun and never leak provider detail', async () => {
    process.env.ANTHROPIC_API_KEY = 'k';
    stubFetch(() => ({ stop_reason: 'tool_use', content: [] }));
    const r = await generateWithProvider('claude', { prompt: 'Lead scoring' }, CATEGORIES, GLOSSARY_KIND);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'No entry was returned');
  });

  test('an unconfigured provider fails alone with a safe message', async () => {
    const r = await generateWithProvider('gemini', { prompt: 'Lead scoring' }, CATEGORIES, GLOSSARY_KIND);
    assert.equal(r.ok, false);
    assert.match(r.error!, /not configured/);
  });
});

describe('glossary AI: generate handler', () => {
  const handler = makeAiGenerate(GLOSSARY_KIND, async () => CATEGORIES);
  const blogHandler = makeAiGenerate(BLOG_KIND, async () => CATEGORIES);

  test('a one-word term is a valid glossary brief but not a valid blog brief', async () => {
    const g = fakeRes();
    await handler({ body: { prompt: 'CRM', providers: ['claude'] } } as any, g);
    assert.equal(g.statusCode, 200);
    assert.equal(g.body.results.length, 1);
    assert.equal(g.body.results[0].ok, false); // no key in this test, but it got as far as the provider

    const b = fakeRes();
    await blogHandler({ body: { prompt: 'CRM', providers: ['claude'] } } as any, b);
    assert.equal(b.statusCode, 400);
    assert.equal(b.body.message, 'Describe the post in at least a sentence.');
  });

  test('rejects an empty or oversized prompt and a missing provider list', async () => {
    const a = fakeRes();
    await handler({ body: { prompt: ' x ', providers: ['claude'] } } as any, a);
    assert.equal(a.statusCode, 400);
    assert.match(a.body.message, /Enter the term/);

    const b = fakeRes();
    await handler({ body: { prompt: 'x'.repeat(4001), providers: ['claude'] } } as any, b);
    assert.equal(b.statusCode, 400);

    const c = fakeRes();
    await handler({ body: { prompt: 'Lead scoring', providers: ['skynet'] } } as any, c);
    assert.equal(c.statusCode, 400);
    assert.equal(c.body.message, 'Choose at least one AI provider.');
  });

  test('runs each distinct provider once, in parallel, and reports each separately', async () => {
    process.env.OPENAI_API_KEY = 'k';
    let openaiCalls = 0;
    globalThis.fetch = (async () => {
      openaiCalls++;
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(RAW_TERM) } }] }), { status: 200 });
    }) as typeof fetch;
    const res = fakeRes();
    await handler({ body: { prompt: 'Lead scoring', providers: ['openai', 'openai', 'claude'], length: 'bogus' } } as any, res);
    assert.equal(res.statusCode, 200);
    assert.equal(openaiCalls, 1);
    const byProvider = Object.fromEntries(res.body.results.map((r: any) => [r.provider, r]));
    assert.equal(byProvider.openai.ok, true);
    assert.equal(byProvider.claude.ok, false); // one failing never blocks the other
  });

  test('a category lookup failure is a clean 500, not a crash', async () => {
    const broken = makeAiGenerate(GLOSSARY_KIND, async () => { throw new Error('db down'); });
    const res = fakeRes();
    const origError = console.error; console.error = () => {};
    try { await broken({ body: { prompt: 'Lead scoring', providers: ['claude'] } } as any, res); } finally { console.error = origError; }
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { message: 'Server error' });
  });
});
