/**
 * services/blogAi/providers — Claude, ChatGPT and Gemini adapters with a fake
 * fetch: plain JSON and streamed (SSE) responses, the Claude forced-tool
 * fallback, truncation / refusal / safety-filter errors, HTTP and network
 * failures, and JSON extraction from fenced or chatty model output.
 */
import * as P from '../../../src/services/blogAi/providers';

const spec = { name: 'blog_post', noun: 'post', schema: { type: 'object', properties: { title: { type: 'string' } } } } as any;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join(''), { status: 200 });

let fetchMock: jest.Mock;
beforeEach(() => {
  fetchMock = jest.fn();
  (global as any).fetch = fetchMock;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
  process.env.OPENAI_API_KEY = 'sk-openai-test';
  process.env.GEMINI_API_KEY = 'gemini-test';
  delete process.env.ANTHROPIC_BLOG_MODEL;
});
afterAll(() => { delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY; delete process.env.GEMINI_API_KEY; });

describe('blogAi/providers — basics', () => {
  it('TC-UNIT-BLOGAI-001 provider ids, configuration and model overrides', () => {
    expect(P.isProviderId('claude')).toBe(true);
    expect(P.isProviderId('bard')).toBe(false);
    expect(P.isConfigured('openai')).toBe(true);
    delete process.env.OPENAI_API_KEY;
    expect(P.isConfigured('openai')).toBe(false);
    expect(P.modelFor('claude')).toBe(P.PROVIDERS.claude.defaultModel);
    process.env.ANTHROPIC_BLOG_MODEL = ' claude-custom ';
    expect(P.modelFor('claude')).toBe('claude-custom');
  });

  it('TC-UNIT-BLOGAI-002 an unconfigured provider is rejected without a network call', async () => {
    delete process.env.GEMINI_API_KEY;
    await expect(P.callProvider('gemini', 's', 'u', 100, spec)).rejects.toThrow(/not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('TC-UNIT-BLOGAI-003 extractJson handles fences, surrounding prose and garbage', () => {
    expect(P.extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(P.extractJson('Here you go: {"a":2} hope it helps')).toEqual({ a: 2 });
    expect(() => P.extractJson('no json here')).toThrow('No JSON object found');
  });
});

describe('blogAi/providers — Claude', () => {
  it('TC-UNIT-BLOGAI-010 returns the forced tool input with usage', async () => {
    fetchMock.mockResolvedValue(json({ content: [{ type: 'tool_use', input: { title: 'Hi' } }], usage: { input_tokens: 10, output_tokens: 20 } }));
    const out = await P.callProvider('claude', 'sys', 'user', 500, spec);
    expect(out).toEqual({ raw: { title: 'Hi' }, model: P.PROVIDERS.claude.defaultModel, usage: { inputTokens: 10, outputTokens: 20 } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.headers['x-api-key']).toBe('sk-ant-test');
    expect(JSON.parse(init.body).tool_choice).toEqual({ type: 'tool', name: 'submit_blog_post' });
  });

  it('TC-UNIT-BLOGAI-011 falls back to tool_choice auto once a model rejects forced tools, and remembers it', async () => {
    process.env.ANTHROPIC_BLOG_MODEL = 'claude-no-forced';
    fetchMock
      .mockResolvedValueOnce(json({ error: { message: 'tool_choice: type "tool" is not supported' } }, 400))
      .mockResolvedValueOnce(json({ content: [{ type: 'text', text: 'Sure! {"title":"From text"}' }] }))
      .mockResolvedValueOnce(json({ content: [{ type: 'tool_use', input: { title: 'Second' } }] }));
    expect((await P.callProvider('claude', 's', 'u', 100, spec)).raw).toEqual({ title: 'From text' });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).tool_choice).toEqual({ type: 'auto' });
    expect((await P.callProvider('claude', 's', 'u', 100, spec)).raw).toEqual({ title: 'Second' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).tool_choice).toEqual({ type: 'auto' });
  });

  it('TC-UNIT-BLOGAI-012 truncation, empty output, HTTP and non-JSON errors', async () => {
    fetchMock.mockResolvedValueOnce(json({ stop_reason: 'max_tokens', content: [] }));
    await expect(P.callProvider('claude', 's', 'u', 1, spec)).rejects.toThrow(/cut off/);
    fetchMock.mockResolvedValueOnce(json({ content: [{ type: 'text', text: 'no json' }] }));
    await expect(P.callProvider('claude', 's', 'u', 1, spec)).rejects.toThrow('No post was returned');
    fetchMock.mockResolvedValueOnce(json({ error: 'bad key' }, 401));
    const err: any = await P.callProvider('claude', 's', 'u', 1, spec).catch((e) => e);
    expect(err).toBeInstanceOf(P.ProviderError);
    expect(err.message).toBe('Claude request failed (HTTP 401)');
    fetchMock.mockResolvedValueOnce(new Response('<html>oops</html>', { status: 200 }));
    await expect(P.callProvider('claude', 's', 'u', 1, spec)).rejects.toThrow('non-JSON');
  });

  it('TC-UNIT-BLOGAI-013 network failures, timeouts and cancellation map to readable errors', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(P.callProvider('claude', 's', 'u', 1, spec)).rejects.toThrow('Could not reach the provider');
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    await expect(P.callProvider('claude', 's', 'u', 1, spec)).rejects.toThrow(/timed out|Could not reach/);
    const ctrl = new AbortController();
    ctrl.abort();
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(P.callProvider('claude', 's', 'u', 1, spec, { signal: ctrl.signal } as any)).rejects.toThrow('Cancelled');
  });

  it('TC-UNIT-BLOGAI-014 streams a tool call, reporting characters as they arrive', async () => {
    fetchMock.mockResolvedValue(sse([
      { type: 'message_start', message: { usage: { input_tokens: 7 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'submit_blog_post' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"title":' } },
      'keep-alive',
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"Streamed"}' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_delta', index: 9, delta: { type: 'text_delta', text: 'orphan' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
      '[DONE]',
    ]));
    const seen: number[] = [];
    const out = await P.callProvider('claude', 's', 'u', 100, spec, { onChars: (n: number) => seen.push(n) } as any);
    expect(out.raw).toEqual({ title: 'Streamed' });
    expect(out.usage).toEqual({ inputTokens: 7, outputTokens: 12 });
    expect(seen[seen.length - 1]).toBeGreaterThan(10);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).stream).toBe(true);
  });

  it('TC-UNIT-BLOGAI-015 a stream error event or bad HTTP status fails the stream', async () => {
    fetchMock.mockResolvedValueOnce(sse([{ type: 'error', error: { type: 'overloaded_error' } }]));
    await expect(P.callProvider('claude', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('stopped partway');
    fetchMock.mockResolvedValueOnce(new Response('busy', { status: 529 }));
    await expect(P.callProvider('claude', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('HTTP 529');
    fetchMock.mockResolvedValueOnce(sse([
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"broken' } },
    ]));
    await expect(P.callProvider('claude', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('No post was returned');
  });
});

describe('blogAi/providers — ChatGPT', () => {
  it('TC-UNIT-BLOGAI-020 parses structured JSON output with usage', async () => {
    fetchMock.mockResolvedValue(json({ choices: [{ message: { content: '{"title":"GPT"}' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
    const out = await P.callProvider('openai', 's', 'u', 100, spec);
    expect(out).toMatchObject({ raw: { title: 'GPT' }, usage: { inputTokens: 3, outputTokens: 4 } });
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Authorization).toBe('Bearer sk-openai-test');
    expect(JSON.parse(init.body).response_format.json_schema).toMatchObject({ name: 'blog_post', strict: true });
  });

  it.each([
    [{ choices: [{ message: { refusal: 'no' } }] }, 'declined'],
    [{ choices: [{ finish_reason: 'length', message: { content: '{' } }] }, 'cut off'],
    [{ choices: [{ message: { content: '' } }] }, 'No post was returned'],
    [{ choices: [{ message: { content: 'not json' } }] }, 'could not be parsed'],
  ])('TC-UNIT-BLOGAI-021 ChatGPT failure %# → %s', async (body, msg) => {
    fetchMock.mockResolvedValue(json(body));
    await expect(P.callProvider('openai', 's', 'u', 1, spec)).rejects.toThrow(msg);
  });

  it('TC-UNIT-BLOGAI-022 streams deltas, refusals and stream errors', async () => {
    fetchMock.mockResolvedValueOnce(sse([
      { choices: [{ delta: { content: '{"title":' } }] },
      { choices: [] },
      { choices: [{ delta: { content: '"Live"}' }, finish_reason: 'stop' }] },
      { usage: { prompt_tokens: 1, completion_tokens: 2 } },
    ]));
    expect((await P.callProvider('openai', 's', 'u', 1, spec, { onChars: () => {} } as any)).raw).toEqual({ title: 'Live' });
    fetchMock.mockResolvedValueOnce(sse([{ choices: [{ delta: { refusal: 'Not allowed' } }] }]));
    await expect(P.callProvider('openai', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('declined');
    fetchMock.mockResolvedValueOnce(sse([{ error: { message: 'server' } }]));
    await expect(P.callProvider('openai', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('stopped partway');
  });
});

describe('blogAi/providers — Gemini', () => {
  it('TC-UNIT-BLOGAI-030 joins candidate parts and strips fences', async () => {
    fetchMock.mockResolvedValue(json({ candidates: [{ content: { parts: [{ text: '```json\n{"title":' }, { text: '"Gem"}\n```' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6 } }));
    const out = await P.callProvider('gemini', 's', 'u', 100, spec);
    expect(out).toMatchObject({ raw: { title: 'Gem' }, usage: { inputTokens: 5, outputTokens: 6 } });
    expect(fetchMock.mock.calls[0][0]).toMatch(/:generateContent$/);
    expect(fetchMock.mock.calls[0][1].headers['x-goog-api-key']).toBe('gemini-test');
  });

  it.each([
    [{ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }, 'cut off'],
    [{ candidates: [], promptFeedback: { blockReason: 'SAFETY' } }, 'safety filter'],
    [{ candidates: [{ content: { parts: [] } }] }, 'No post was returned'],
    [{ candidates: [{ content: { parts: [{ text: 'nope' }] } }] }, 'could not be parsed'],
  ])('TC-UNIT-BLOGAI-031 Gemini failure %# → %s', async (body, msg) => {
    fetchMock.mockResolvedValue(json(body));
    await expect(P.callProvider('gemini', 's', 'u', 1, spec)).rejects.toThrow(msg);
  });

  it('TC-UNIT-BLOGAI-032 streams over SSE, including safety feedback and errors', async () => {
    fetchMock.mockResolvedValueOnce(sse([
      { candidates: [{ content: { parts: [{ text: '{"title":"S' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'treamed"}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1 } },
    ]));
    const out = await P.callProvider('gemini', 's', 'u', 1, spec, { onChars: () => {} } as any);
    expect(out.raw).toEqual({ title: 'Streamed' });
    expect(fetchMock.mock.calls[0][0]).toMatch(/streamGenerateContent\?alt=sse$/);
    fetchMock.mockResolvedValueOnce(sse([{ promptFeedback: { blockReason: 'SAFETY' } }]));
    await expect(P.callProvider('gemini', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('safety filter');
    fetchMock.mockResolvedValueOnce(sse([{ error: { code: 500 } }]));
    await expect(P.callProvider('gemini', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('stopped partway');
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await expect(P.callProvider('gemini', 's', 'u', 1, spec, { onChars: () => {} } as any)).rejects.toThrow('empty response');
  });
});
