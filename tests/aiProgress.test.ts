import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { generateWithProvider } from '../src/services/blogAi';
import { BLOG_KIND, GLOSSARY_KIND } from '../src/services/blogAi/kinds';
import { makeAiGenerateStream } from '../src/controllers/aiDraft';
import {
  midpointWords, expectedWords, expectedChars, approxWords, writingPct, pctFor, throttle,
  WRITE_START, WRITE_END, WRITE_CEILING, FINISHING_PCT,
} from '../src/services/blogAi/progress';

// ───────────────────────── pure progress maths ─────────────────────────
describe('progress maths', () => {
  test('midpointWords reads the length target text', () => {
    assert.equal(midpointWords('1,000-1,400 words'), 1200);
    assert.equal(midpointWords('600-800 words'), 700);
    assert.equal(midpointWords('about 500 words'), 500);
    assert.equal(midpointWords('lots'), 1000);
  });

  test('expectedWords follows the kind and the chosen length (glossary is shorter than blog)', () => {
    assert.equal(expectedWords(BLOG_KIND.lengths, 'short'), 700);
    assert.equal(expectedWords(GLOSSARY_KIND.lengths, 'short'), 375);
    assert.equal(expectedWords(BLOG_KIND.lengths, undefined), 1200); // defaults to medium
  });

  test('writingPct starts at the stage floor, is linear to the estimate, and never reaches the ceiling', () => {
    const exp = expectedChars(1000);
    assert.equal(writingPct(0, exp), WRITE_START);
    assert.equal(writingPct(exp, exp), WRITE_END);
    const half = writingPct(exp / 2, exp);
    assert.ok(half > WRITE_START && half < WRITE_END);
    // a model that writes far more than expected keeps inching forward but is capped
    assert.ok(writingPct(exp * 2, exp) > WRITE_END);
    assert.equal(writingPct(exp * 50, exp), WRITE_CEILING);
    assert.ok(writingPct(exp * 50, exp) < FINISHING_PCT);
  });

  test('the bar only moves forward as text arrives', () => {
    const exp = expectedChars(700);
    let prev = -1;
    for (let c = 0; c <= exp * 3; c += 137) {
      const p = writingPct(c, exp);
      assert.ok(p >= prev, `went backwards at ${c}: ${p} < ${prev}`);
      prev = p;
    }
  });

  test('stages map to ordered positions and only "done" is 100', () => {
    assert.ok(pctFor('connecting') < pctFor('writing', 1, 100));
    assert.ok(pctFor('writing', 1e9, 100) < pctFor('finishing'));
    assert.ok(pctFor('finishing') < pctFor('done'));
    assert.equal(pctFor('done'), 100);
    assert.equal(approxWords(700), 100);
  });

  test('throttle delivers the first call at once and the LAST value after the wait', async () => {
    const seen: number[] = [];
    const t = throttle((n: number) => seen.push(n), 40);
    t(1); t(2); t(3);
    assert.deepEqual(seen, [1]);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(seen, [1, 3]);
    t.cancel();
  });
});

// ───────────────────────── fake streaming providers ─────────────────────────
const RAW = {
  title: 'Youth Marketing', subtitle: 'Reaching Gen Z.', slug: 'youth-marketing', excerpt: 'How to reach young buyers.',
  contentHtml: '<p>Youth marketing targets young buyers.</p><h2>Why</h2><p>Because they spend.</p>', tags: ['youth'],
  category: null, seoTitle: 'Youth Marketing', seoDescription: 'Youth marketing explained.', focusKeyword: 'youth', coverImageAlt: 'Young people',
};
const JSON_TEXT = JSON.stringify(RAW);

/** Cuts text into uneven pieces so events straddle chunk boundaries, like a real network does. */
function pieces(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}
const sse = (event: string | null, data: unknown) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

/** A streaming Response whose body arrives in awkwardly cut chunks (and can be held open to test aborts). */
function streamResponse(wire: string, opts: { chunk?: number; status?: number; hang?: boolean; signal?: AbortSignal } = {}): Response {
  const enc = new TextEncoder();
  const parts = pieces(wire, opts.chunk ?? 23);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const p of parts) { controller.enqueue(enc.encode(p)); await new Promise((r) => setImmediate(r)); }
      if (opts.hang) {
        await new Promise<void>((_, reject) => opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
      }
      controller.close();
    },
  });
  return new Response(body, { status: opts.status ?? 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const claudeWire = () => [
  sse('message_start', { type: 'message_start', message: { usage: { input_tokens: 11 } } }),
  sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'submit_blog_post', input: {} } }),
  ...pieces(JSON_TEXT, 17).map((p) => sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p } })),
  sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
  sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }),
  sse('message_stop', { type: 'message_stop' }),
].join('');

const openaiWire = () => [
  ...pieces(JSON_TEXT, 19).map((p) => sse(null, { choices: [{ delta: { content: p } }] })),
  sse(null, { choices: [{ delta: {}, finish_reason: 'stop' }] }),
  sse(null, { choices: [], usage: { prompt_tokens: 9, completion_tokens: 31 } }),
  'data: [DONE]\n\n',
].join('');

const geminiWire = () => [
  ...pieces(JSON_TEXT, 21).map((p, i, all) => sse(null, {
    candidates: [{ content: { parts: [{ text: p }] }, ...(i === all.length - 1 ? { finishReason: 'STOP' } : {}) }],
    ...(i === all.length - 1 ? { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 25 } } : {}),
  })),
].join('');

const env = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_BLOG_MODEL'] as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let n = 0;
beforeEach(() => {
  for (const k of env) saved[k] = process.env[k];
  process.env.ANTHROPIC_API_KEY = 'k'; process.env.OPENAI_API_KEY = 'k'; process.env.GEMINI_API_KEY = 'k';
  process.env.ANTHROPIC_BLOG_MODEL = `stream-model-${++n}`;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of env) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
const quiet = async <T>(fn: () => Promise<T>) => { const o = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = o; } };

function track() {
  const chars: number[] = []; const stages: string[] = [];
  return { chars, stages, hooks: { onChars: (c: number) => chars.push(c), onStage: (s: 'writing' | 'finishing') => stages.push(s) } };
}

describe('streaming providers produce the same draft as the plain call, and report progress', () => {
  for (const [provider, wire, url] of [
    ['claude', claudeWire, 'anthropic'], ['openai', openaiWire, 'openai'], ['gemini', geminiWire, 'googleapis'],
  ] as const) {
    test(`${provider}: chunks split mid-event still assemble; chars rise; stages go writing → finishing`, async () => {
      const seen: any[] = [];
      globalThis.fetch = (async (u: any, init: any) => {
        seen.push({ url: String(u), body: JSON.parse(init.body) });
        return streamResponse(wire());
      }) as typeof fetch;

      const t = track();
      const r = await generateWithProvider(provider, { prompt: 'Write about youth marketing for brands' }, [], BLOG_KIND, t.hooks);

      assert.equal(r.ok, true, r.error);
      assert.equal(r.draft?.title, 'Youth Marketing');
      assert.ok(seen[0].url.includes(url));
      assert.ok(t.chars.length > 3, 'expected several progress callbacks');
      assert.deepEqual([...t.chars].sort((a, b) => a - b), t.chars, 'chars never decrease');
      assert.equal(t.chars[t.chars.length - 1], JSON_TEXT.length);
      assert.deepEqual(t.stages, ['writing', 'finishing']);
      assert.ok(r.usage?.outputTokens);
      if (provider === 'claude') assert.equal(seen[0].body.stream, true);
      if (provider === 'openai') assert.deepEqual(seen[0].body.stream_options, { include_usage: true });
      if (provider === 'gemini') assert.ok(seen[0].url.includes('streamGenerateContent?alt=sse'));
    });
  }

  test('no hooks → the original non-streaming request, untouched', async () => {
    const bodies: any[] = [];
    globalThis.fetch = (async (_u: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ stop_reason: 'tool_use', content: [{ type: 'tool_use', input: RAW }], usage: {} }), { status: 200 });
    }) as typeof fetch;
    const r = await generateWithProvider('claude', { prompt: 'Write about youth marketing for brands' }, []);
    assert.equal(r.ok, true);
    assert.equal(bodies[0].stream, undefined);
  });

  test('a provider error before the stream starts keeps the same safe message', async () => {
    globalThis.fetch = (async () => new Response('{"error":"bad key"}', { status: 401 })) as typeof fetch;
    const r = await quiet(() => generateWithProvider('gemini', { prompt: 'Write about youth marketing' }, [], BLOG_KIND, track().hooks));
    assert.equal(r.ok, false);
    assert.equal(r.error, 'Gemini request failed (HTTP 401)');
  });

  test('Claude cut off at max_tokens while streaming is reported, not saved as a half draft', async () => {
    const wire = [
      sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'x', input: {} } }),
      sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"title":"Half' } }),
      sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 4000 } }),
    ].join('');
    globalThis.fetch = (async () => streamResponse(wire)) as typeof fetch;
    const r = await quiet(() => generateWithProvider('claude', { prompt: 'Write about youth marketing' }, [], BLOG_KIND, track().hooks));
    assert.equal(r.ok, false);
    assert.match(r.error!, /cut off/i);
  });

  test('an error event in the middle of a Claude stream fails that provider cleanly', async () => {
    const wire = sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'x', input: {} } })
      + sse('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    globalThis.fetch = (async () => streamResponse(wire)) as typeof fetch;
    const r = await quiet(() => generateWithProvider('claude', { prompt: 'Write about youth marketing' }, [], BLOG_KIND, track().hooks));
    assert.equal(r.ok, false);
    assert.match(r.error!, /stopped partway/);
  });

  test('aborting the signal stops the upstream stream and reports "Cancelled"', async () => {
    const ac = new AbortController();
    globalThis.fetch = (async (_u: any, init: any) => streamResponse(claudeWire().slice(0, 400), { hang: true, signal: init.signal })) as typeof fetch;
    const t = track();
    const p = quiet(() => generateWithProvider('claude', { prompt: 'Write about youth marketing' }, [], BLOG_KIND, { ...t.hooks, signal: ac.signal }));
    setTimeout(() => ac.abort(), 30);
    const r = await p;
    assert.equal(r.ok, false);
    assert.equal(r.error, 'Cancelled');
  });
});

// ───────────────────────── the endpoint ─────────────────────────
function fakeRes() {
  const ee = new EventEmitter();
  const res: any = Object.assign(ee, {
    statusCode: 0, headers: {} as Record<string, string>, lines: [] as string[], writableEnded: false, destroyed: false, jsonBody: undefined as any,
    status(c: number) { res.statusCode = c; return res; },
    setHeader(k: string, v: string) { res.headers[k.toLowerCase()] = v; },
    flushHeaders() { res.flushed = true; },
    json(b: any) { res.jsonBody = b; res.writableEnded = true; return res; },
    write(chunk: string) { res.lines.push(...chunk.split('\n').filter(Boolean)); return true; },
    end() { res.writableEnded = true; ee.emit('close'); },
  });
  return res;
}
const events = (res: any) => res.lines.map((l: string) => JSON.parse(l));
const categories = async () => [{ _id: 'c1', name: 'Sales' }];

describe('POST .../admin/ai/generate-stream', () => {
  test('streams start → progress → result → complete, with a bar that only moves forward', async () => {
    globalThis.fetch = (async (u: any) => streamResponse(String(u).includes('anthropic') ? claudeWire() : geminiWire())) as typeof fetch;
    const res = fakeRes();
    await makeAiGenerateStream(BLOG_KIND, categories)({ body: { prompt: 'Write about youth marketing for brands', providers: ['claude', 'gemini'], length: 'short' } } as any, res);

    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /ndjson/);
    assert.equal(res.headers['x-accel-buffering'], 'no');

    const ev = events(res);
    assert.equal(ev[0].type, 'start');
    assert.equal(ev[0].expectedWords, 700);
    assert.equal(ev[ev.length - 1].type, 'complete');
    assert.equal(ev.filter((e: any) => e.type === 'result').length, 2);

    for (const provider of ['claude', 'gemini']) {
      const mine = ev.filter((e: any) => e.type === 'progress' && e.provider === provider);
      assert.equal(mine[0].stage, 'connecting');
      assert.deepEqual(mine.map((e: any) => e.pct), [...mine.map((e: any) => e.pct)].sort((a: number, b: number) => a - b), `${provider} bar went backwards`);
      assert.ok(mine.some((e: any) => e.stage === 'writing'));
      assert.ok(mine.some((e: any) => e.stage === 'finishing'));
      const last = mine[mine.length - 1];
      assert.equal(last.stage, 'done');
      assert.equal(last.pct, 100);
    }
    const complete = ev[ev.length - 1];
    assert.equal(complete.results.length, 2);
    assert.ok(complete.results.every((r: any) => r.ok && r.draft.title === 'Youth Marketing'));
    assert.equal(res.writableEnded, true);
  });

  test('one provider failing is reported on its own and does not stop the other', async () => {
    globalThis.fetch = (async (u: any) => (String(u).includes('openai')
      ? new Response('nope', { status: 500 })
      : streamResponse(claudeWire()))) as typeof fetch;
    const res = fakeRes();
    await quiet(() => makeAiGenerateStream(BLOG_KIND, categories)({ body: { prompt: 'Write about youth marketing for brands', providers: ['claude', 'openai'] } } as any, res));
    const ev = events(res);
    const failed = ev.filter((e: any) => e.type === 'progress' && e.provider === 'openai').pop();
    assert.equal(failed.stage, 'failed');
    const done = ev.filter((e: any) => e.type === 'progress' && e.provider === 'claude').pop();
    assert.equal(done.stage, 'done');
    const complete = ev.pop();
    assert.deepEqual(complete.results.map((r: any) => r.ok), [true, false]);
  });

  test('bad requests get a normal JSON 400 and the stream never opens', async () => {
    const res = fakeRes();
    await makeAiGenerateStream(BLOG_KIND, categories)({ body: { prompt: 'x', providers: ['claude'] } } as any, res);
    assert.equal(res.statusCode, 400);
    assert.ok(res.jsonBody.message);
    assert.equal(res.flushed, undefined);

    const res2 = fakeRes();
    await makeAiGenerateStream(BLOG_KIND, categories)({ body: { prompt: 'Write about youth marketing', providers: [] } } as any, res2);
    assert.equal(res2.statusCode, 400);
    assert.match(res2.jsonBody.message, /at least one/i);
  });

  test('the client going away aborts the upstream AI request', async () => {
    let upstream: AbortSignal | undefined;
    globalThis.fetch = (async (_u: any, init: any) => { upstream = init.signal; return streamResponse(claudeWire().slice(0, 300), { hang: true, signal: init.signal }); }) as typeof fetch;
    const res = fakeRes();
    const done = quiet(() => makeAiGenerateStream(BLOG_KIND, categories)({ body: { prompt: 'Write about youth marketing for brands', providers: ['claude'] } } as any, res));
    await new Promise((r) => setTimeout(r, 40));
    res.emit('close'); // browser closed / cancelled before we finished
    await done;
    assert.equal(upstream?.aborted, true);
  });
});
