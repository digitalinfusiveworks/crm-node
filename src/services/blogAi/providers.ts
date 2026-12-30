import { BLOG_DRAFT_SCHEMA } from './schema';
import { buildJsonContractText } from './prompt';

export type ProviderId = 'claude' | 'openai' | 'gemini';

interface ProviderDef {
  id: ProviderId;
  label: string;
  keyEnv: string;
  modelEnv: string;
  defaultModel: string;
}

// Model names change often. Defaults are only a starting point: set the
// *_BLOG_MODEL env vars to whatever your account has access to.
export const PROVIDERS: Record<ProviderId, ProviderDef> = {
  claude: { id: 'claude', label: 'Claude',  keyEnv: 'ANTHROPIC_API_KEY', modelEnv: 'ANTHROPIC_BLOG_MODEL', defaultModel: 'claude-sonnet-5-5' },
  openai: { id: 'openai', label: 'ChatGPT', keyEnv: 'OPENAI_API_KEY',    modelEnv: 'OPENAI_BLOG_MODEL',    defaultModel: 'gpt-4o' },
  gemini: { id: 'gemini', label: 'Gemini',  keyEnv: 'GEMINI_API_KEY',    modelEnv: 'GEMINI_BLOG_MODEL',    defaultModel: 'gemini-2.5-flash' },
};

export const isProviderId = (v: unknown): v is ProviderId => typeof v === 'string' && v in PROVIDERS;
export const isConfigured = (id: ProviderId) => !!process.env[PROVIDERS[id].keyEnv]?.trim();
export const modelFor = (id: ProviderId) => process.env[PROVIDERS[id].modelEnv]?.trim() || PROVIDERS[id].defaultModel;

export class ProviderError extends Error {
  constructor(public provider: ProviderId, message: string, public status?: number, public detail?: string) {
    super(message);
  }
}

const TIMEOUT_MS = Number(process.env.BLOG_AI_TIMEOUT_MS) || 120_000;

/** Live hooks for one provider call. Both are optional; without them nothing streams. */
export interface CallHooks {
  /** Total characters of draft received so far (called often; the caller throttles). */
  onChars?: (chars: number) => void;
  /** Aborts the upstream request, e.g. when the admin cancels or closes the tab. */
  signal?: AbortSignal;
}

function requestSignal(hooks?: CallHooks): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  return hooks?.signal ? AbortSignal.any([timeout, hooks.signal]) : timeout;
}

function connectionError(provider: ProviderId, err: any, hooks?: CallHooks): ProviderError {
  if (hooks?.signal?.aborted) return new ProviderError(provider, 'Cancelled');
  const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
  return new ProviderError(provider, timedOut ? 'The request timed out' : 'Could not reach the provider');
}

async function postJson(provider: ProviderId, url: string, headers: Record<string, string>, body: unknown, hooks?: CallHooks): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: requestSignal(hooks),
    });
  } catch (err: any) {
    throw connectionError(provider, err, hooks);
  }
  const text = await res.text();
  if (!res.ok) {
    // Full body goes to server logs only. The admin sees a short, safe message.
    throw new ProviderError(provider, `${PROVIDERS[provider].label} request failed (HTTP ${res.status})`, res.status, text.slice(0, 500));
  }
  try { return JSON.parse(text); } catch { throw new ProviderError(provider, 'Provider returned a non-JSON response'); }
}

/**
 * POST and read a Server-Sent-Events response, handing every parsed `data:` payload to `onEvent`.
 * Failing before the stream starts (bad key, 400, …) is reported exactly like postJson does.
 */
async function postStream(
  provider: ProviderId, url: string, headers: Record<string, string>, body: unknown,
  onEvent: (event: any) => void, hooks?: CallHooks,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers },
      body: JSON.stringify(body),
      signal: requestSignal(hooks),
    });
  } catch (err: any) {
    throw connectionError(provider, err, hooks);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new ProviderError(provider, `${PROVIDERS[provider].label} request failed (HTTP ${res.status})`, res.status, text.slice(0, 500));
  }
  if (!res.body) throw new ProviderError(provider, 'Provider returned an empty response');

  const decoder = new TextDecoder();
  let buf = '';
  const flush = (block: string) => {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') return;
    let evt: any;
    try { evt = JSON.parse(data); } catch { return; } // a keep-alive or partial line: ignore
    onEvent(evt);
  };
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) { flush(buf.slice(0, i)); buf = buf.slice(i + 2); }
    }
    buf += decoder.decode();
    if (buf.trim()) flush(buf);
  } catch (err: any) {
    if (err instanceof ProviderError) throw err;
    throw connectionError(provider, err, hooks);
  }
}

/** Gemini (and occasionally others) wrap JSON in ``` fences or add a sentence. */
export function extractJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
  throw new Error('No JSON object found');
}

/**
 * What the model must hand back. Blog and glossary share the providers below and
 * differ only in this: the JSON schema plus the words used in tool/error text.
 */
export interface OutputSpec {
  /** snake_case id: becomes Claude's tool name (`submit_<name>`) and OpenAI's schema name. */
  name: string;
  /** "post" / "entry": used in the safe, admin-facing error messages. */
  noun: string;
  schema: object;
}

export const BLOG_SPEC: OutputSpec = { name: 'blog_post', noun: 'post', schema: BLOG_DRAFT_SCHEMA };

export interface ProviderOutput {
  raw: unknown;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

// Some newer Claude models refuse a forced tool call (HTTP 400: 'tool_choice: type "tool" and "any" are
// not supported for this model'). Remember which ones, so only the first request per model pays for the retry.
const noForcedTool = new Set<string>();

/** Streams a Claude message and rebuilds the same object a non-streaming call returns. */
async function streamClaude(headers: Record<string, string>, body: any, hooks: CallHooks): Promise<any> {
  const out: any = { stop_reason: undefined, usage: {}, content: [] as any[] };
  const json: Record<number, string> = {};
  let chars = 0;
  await postStream('claude', 'https://api.anthropic.com/v1/messages', headers, { ...body, stream: true }, (e) => {
    switch (e.type) {
      case 'message_start':
        out.usage.input_tokens = e.message?.usage?.input_tokens;
        break;
      case 'content_block_start':
        out.content[e.index] = e.content_block?.type === 'text' ? { type: 'text', text: '' } : { ...e.content_block };
        if (e.content_block?.type === 'tool_use') json[e.index] = '';
        break;
      case 'content_block_delta': {
        const blk = out.content[e.index];
        if (!blk) break;
        if (e.delta?.type === 'input_json_delta') { json[e.index] = (json[e.index] || '') + (e.delta.partial_json || ''); chars += (e.delta.partial_json || '').length; }
        else if (e.delta?.type === 'text_delta') { blk.text += e.delta.text || ''; chars += (e.delta.text || '').length; }
        else break;
        hooks.onChars?.(chars);
        break;
      }
      case 'message_delta':
        if (e.delta?.stop_reason) out.stop_reason = e.delta.stop_reason;
        if (e.usage?.output_tokens != null) out.usage.output_tokens = e.usage.output_tokens;
        break;
      case 'error':
        throw new ProviderError('claude', 'Claude stopped partway through the draft', undefined, JSON.stringify(e.error || e).slice(0, 500));
    }
  }, hooks);
  for (const [i, text] of Object.entries(json)) {
    const blk = out.content[Number(i)];
    if (!blk) continue;
    try { blk.input = text ? JSON.parse(text) : undefined; } catch { blk.input = undefined; } // falls through to "No post was returned"
  }
  return out;
}

async function callClaude(system: string, user: string, maxTokens: number, spec: OutputSpec, hooks?: CallHooks): Promise<ProviderOutput> {
  const model = modelFor('claude');
  const toolName = `submit_${spec.name}`;

  const headers = {
    'x-api-key': process.env.ANTHROPIC_API_KEY!,
    'anthropic-version': '2023-06-01',
  };
  const post = (body: any) => (hooks?.onChars
    ? streamClaude(headers, body, hooks)
    : postJson('claude', 'https://api.anthropic.com/v1/messages', headers, body, hooks));

  const send = (forced: boolean) => post({
    model,
    max_tokens: maxTokens,
    // Forcing a tool call is the most reliable way to get schema-shaped JSON. Where a model won't allow
    // that, 'auto' plus an explicit instruction is nearly as reliable, and the parser below backs it up.
    system: forced ? system : `${system}\n\nCall the ${toolName} tool exactly once with the finished ${spec.noun}. Do not reply with plain text.`,
    messages: [{ role: 'user', content: user }],
    tools: [{ name: toolName, description: `Submit the finished ${spec.noun}.`, input_schema: spec.schema }],
    tool_choice: forced ? { type: 'tool', name: toolName } : { type: 'auto' },
  });

  let data: any;
  if (noForcedTool.has(model)) {
    data = await send(false);
  } else {
    try {
      data = await send(true);
    } catch (err) {
      if (err instanceof ProviderError && err.status === 400 && /tool_choice/i.test(err.detail || '')) {
        noForcedTool.add(model);
        data = await send(false);
      } else {
        throw err;
      }
    }
  }

  if (data.stop_reason === 'max_tokens') throw new ProviderError('claude', 'Output was cut off (too long). Try a shorter length.');
  const usage = { inputTokens: data.usage?.input_tokens, outputTokens: data.usage?.output_tokens };
  const blocks: any[] = data.content || [];
  const tool = blocks.find((b) => b.type === 'tool_use');
  if (tool?.input) return { raw: tool.input, model, usage };

  // Last resort: the model answered in text instead of calling the tool.
  const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
  if (text) {
    try { return { raw: extractJson(text), model, usage }; } catch { /* fall through */ }
  }
  throw new ProviderError('claude', `No ${spec.noun} was returned`);
}

async function streamOpenAI(headers: Record<string, string>, body: any, hooks: CallHooks): Promise<any> {
  const message: any = { content: '', refusal: '' };
  const out: any = { choices: [{ message, finish_reason: undefined }], usage: undefined };
  let chars = 0;
  await postStream('openai', 'https://api.openai.com/v1/chat/completions', headers,
    { ...body, stream: true, stream_options: { include_usage: true } }, (e) => {
      if (e.error) throw new ProviderError('openai', 'ChatGPT stopped partway through the draft', undefined, JSON.stringify(e.error).slice(0, 500));
      if (e.usage) out.usage = e.usage;
      const c = e.choices?.[0];
      if (!c) return;
      if (c.finish_reason) out.choices[0].finish_reason = c.finish_reason;
      const piece = (c.delta?.content || '') as string;
      if (c.delta?.refusal) message.refusal += c.delta.refusal;
      if (piece) { message.content += piece; chars += piece.length; hooks.onChars?.(chars); }
    }, hooks);
  if (!message.refusal) delete message.refusal;
  return out;
}

async function callOpenAI(system: string, user: string, maxTokens: number, spec: OutputSpec, hooks?: CallHooks): Promise<ProviderOutput> {
  const model = modelFor('openai');
  const headers = { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` };
  const body = {
    model,
    max_completion_tokens: maxTokens,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_schema', json_schema: { name: spec.name, strict: true, schema: spec.schema } },
  };
  const data = hooks?.onChars
    ? await streamOpenAI(headers, body, hooks)
    : await postJson('openai', 'https://api.openai.com/v1/chat/completions', headers, body, hooks);
  const choice = data.choices?.[0];
  if (choice?.message?.refusal) throw new ProviderError('openai', 'The model declined this request');
  if (choice?.finish_reason === 'length') throw new ProviderError('openai', 'Output was cut off (too long). Try a shorter length.');
  const content = choice?.message?.content;
  if (!content) throw new ProviderError('openai', `No ${spec.noun} was returned`);
  try {
    return { raw: JSON.parse(content), model, usage: { inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens } };
  } catch { throw new ProviderError('openai', 'Returned JSON could not be parsed'); }
}

async function streamGemini(url: string, headers: Record<string, string>, body: any, hooks: CallHooks): Promise<any> {
  const cand: any = { content: { parts: [{ text: '' }] }, finishReason: undefined };
  const out: any = { candidates: [cand], usageMetadata: undefined, promptFeedback: undefined };
  let chars = 0;
  await postStream('gemini', url, headers, body, (e) => {
    if (e.error) throw new ProviderError('gemini', 'Gemini stopped partway through the draft', undefined, JSON.stringify(e.error).slice(0, 500));
    if (e.usageMetadata) out.usageMetadata = e.usageMetadata;
    if (e.promptFeedback) out.promptFeedback = e.promptFeedback;
    const c = e.candidates?.[0];
    if (!c) return;
    if (c.finishReason) cand.finishReason = c.finishReason;
    const piece = (c.content?.parts || []).map((p: any) => p.text || '').join('');
    if (piece) { cand.content.parts[0].text += piece; chars += piece.length; hooks.onChars?.(chars); }
  }, hooks);
  return out;
}

async function callGemini(system: string, user: string, maxTokens: number, spec: OutputSpec, hooks?: CallHooks): Promise<ProviderOutput> {
  const model = modelFor('gemini');
  const base = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`;
  const headers = { 'x-goog-api-key': process.env.GEMINI_API_KEY! };
  const body = {
    systemInstruction: { parts: [{ text: `${system}\n\n${buildJsonContractText(spec.schema)}` }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { responseMimeType: 'application/json', maxOutputTokens: maxTokens },
  };
  const data = hooks?.onChars
    ? await streamGemini(`${base}:streamGenerateContent?alt=sse`, headers, body, hooks)
    : await postJson('gemini', `${base}:generateContent`, headers, body, hooks);
  const cand = data.candidates?.[0];
  if (cand?.finishReason === 'MAX_TOKENS') throw new ProviderError('gemini', 'Output was cut off (too long). Try a shorter length.');
  const text = (cand?.content?.parts || []).map((p: any) => p.text || '').join('');
  if (!text) throw new ProviderError('gemini', data.promptFeedback?.blockReason ? 'The request was blocked by the safety filter' : `No ${spec.noun} was returned`);
  try {
    return { raw: extractJson(text), model, usage: { inputTokens: data.usageMetadata?.promptTokenCount, outputTokens: data.usageMetadata?.candidatesTokenCount } };
  } catch { throw new ProviderError('gemini', 'Returned JSON could not be parsed'); }
}

export function callProvider(id: ProviderId, system: string, user: string, maxTokens: number, spec: OutputSpec = BLOG_SPEC, hooks?: CallHooks): Promise<ProviderOutput> {
  if (!isConfigured(id)) return Promise.reject(new ProviderError(id, `${PROVIDERS[id].label} is not configured on the server`));
  if (id === 'claude') return callClaude(system, user, maxTokens, spec, hooks);
  if (id === 'openai') return callOpenAI(system, user, maxTokens, spec, hooks);
  return callGemini(system, user, maxTokens, spec, hooks);
}
