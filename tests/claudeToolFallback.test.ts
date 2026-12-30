import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateWithProvider } from '../src/services/blogAi';
import { GLOSSARY_KIND } from '../src/services/blogAi/kinds';

// Reproduces: some Claude models answer a forced tool_choice with HTTP 400
//   'tool_choice: type "tool" and "any" are not supported for this model'.
const REJECTION = {
  type: 'error',
  error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' },
};
const RAW = {
  title: 'Youth Marketing', subtitle: 'Reaching Gen Z.', slug: 'youth-marketing', excerpt: 'How to reach young buyers.',
  contentHtml: '<p>Youth marketing targets young buyers.</p><h2>Why</h2><p>Because they spend.</p>', tags: ['youth'],
  category: null, seoTitle: 'Youth Marketing', seoDescription: 'Youth marketing explained.', focusKeyword: 'youth', coverImageAlt: 'Young people',
};
const TOOL_OK = { stop_reason: 'tool_use', content: [{ type: 'tool_use', input: RAW }], usage: { input_tokens: 3, output_tokens: 7 } };

const saved = { key: process.env.ANTHROPIC_API_KEY, model: process.env.ANTHROPIC_BLOG_MODEL };
const realFetch = globalThis.fetch;
let n = 0;
// The "refuses forced tools" memory is per model name, so every test gets a model name of its own.
const freshModel = () => { process.env.ANTHROPIC_BLOG_MODEL = `test-model-${++n}`; };

beforeEach(() => { process.env.ANTHROPIC_API_KEY = 'k'; freshModel(); });
afterEach(() => {
  globalThis.fetch = realFetch;
  if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
  if (saved.model === undefined) delete process.env.ANTHROPIC_BLOG_MODEL; else process.env.ANTHROPIC_BLOG_MODEL = saved.model;
});

type Reply = { status?: number; body: unknown };
function stub(decide: (body: any, callNo: number) => Reply) {
  const bodies: any[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const r = decide(body, bodies.length);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as typeof fetch;
  return bodies;
}
const quiet = async <T>(fn: () => Promise<T>) => { const o = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = o; } };
const rejectForced = (b: any): Reply => (b.tool_choice.type === 'tool' ? { status: 400, body: REJECTION } : { body: TOOL_OK });

describe('Claude: models that refuse a forced tool call', () => {
  test('retries once with tool_choice auto and still returns the draft', async () => {
    const bodies = stub(rejectForced);
    const r = await generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []);
    assert.equal(r.ok, true);
    assert.equal(r.draft?.title, 'Youth Marketing');
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].tool_choice.type, 'tool');
    assert.deepEqual(bodies[1].tool_choice, { type: 'auto' });
    assert.match(bodies[1].system, /Call the submit_blog_post tool exactly once/);
    assert.doesNotMatch(bodies[0].system, /Call the submit_blog_post tool exactly once/);
  });

  test('remembers the model, so the next request skips the failing attempt', async () => {
    const bodies = stub(rejectForced);
    await generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []);
    const before = bodies.length;
    const r = await generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []);
    assert.equal(r.ok, true);
    assert.equal(bodies.length - before, 1);
    assert.equal(bodies[bodies.length - 1].tool_choice.type, 'auto');
  });

  test('a model that accepts forced tools keeps the strict behaviour: one call, no extra instruction', async () => {
    const bodies = stub(() => ({ body: TOOL_OK }));
    const r = await generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []);
    assert.equal(r.ok, true);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].tool_choice.type, 'tool');
  });

  test('works for glossary terms too, with the glossary tool name', async () => {
    const bodies = stub(rejectForced);
    const r = await generateWithProvider('claude', { prompt: 'Youth marketing' }, [], GLOSSARY_KIND);
    assert.equal(r.ok, true);
    assert.equal(bodies[0].tool_choice.name, 'submit_glossary_term');
    assert.match(bodies[1].system, /Call the submit_glossary_term tool exactly once with the finished entry/);
  });

  test('if the model answers in plain text instead of calling the tool, the JSON is still read', async () => {
    stub((b) => (b.tool_choice.type === 'tool'
      ? { status: 400, body: REJECTION }
      : { body: { stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text: '```json\n' + JSON.stringify(RAW) + '\n```' }] } }));
    const r = await generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []);
    assert.equal(r.ok, true);
    assert.equal(r.draft?.slug, 'youth-marketing');
  });

  test('if the model returns nothing usable, the admin gets a short safe message', async () => {
    stub((b) => (b.tool_choice.type === 'tool'
      ? { status: 400, body: REJECTION }
      : { body: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sorry, I cannot do that.' }] } }));
    const r = await quiet(() => generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'No post was returned');
  });
});

describe('Claude: other failures are not retried or disguised', () => {
  test('a different HTTP 400 (e.g. low credit) fails once with the generic message and no provider detail', async () => {
    const bodies = stub(() => ({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low.' } } }));
    const r = await quiet(() => generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []));
    assert.equal(bodies.length, 1);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'Claude request failed (HTTP 400)');
    assert.doesNotMatch(JSON.stringify(r), /credit balance/);
  });

  test('if the retry itself fails, that error is reported, not swallowed', async () => {
    const bodies = stub((b) => (b.tool_choice.type === 'tool' ? { status: 400, body: REJECTION } : { status: 529, body: { error: 'overloaded' } }));
    const r = await quiet(() => generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []));
    assert.equal(bodies.length, 2);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'Claude request failed (HTTP 529)');
  });

  test('an output cut off by max_tokens still says so after the fallback', async () => {
    stub((b) => (b.tool_choice.type === 'tool' ? { status: 400, body: REJECTION } : { body: { stop_reason: 'max_tokens', content: [] } }));
    const r = await quiet(() => generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []));
    assert.equal(r.ok, false);
    assert.match(r.error!, /cut off/);
  });
});
