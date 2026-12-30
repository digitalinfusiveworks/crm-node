import { Request, Response } from 'express';
import { generateWithProvider, GenerateResult } from '../services/blogAi';
import { ProgressStage, expectedChars, expectedWords, approxWords, pctFor, throttle } from '../services/blogAi/progress';
import { GenerateInput, LengthKey } from '../services/blogAi/schema';
import { DraftKind } from '../services/blogAi/kinds';
import { PROVIDERS, ProviderId, isConfigured, isProviderId, modelFor } from '../services/blogAi/providers';
import { rateLimit } from '../middleware/rateLimit';



const LENGTHS: LengthKey[] = ['short', 'medium', 'long'];

type CategoryLoader = () => Promise<{ _id: any; name: string }[]>;

// GET .../admin/ai/providers — which engines are usable (keys never leave the server)
export async function adminAiProviders(_req: Request, res: Response): Promise<void> {
  const providers = (Object.keys(PROVIDERS) as ProviderId[]).map((id) => ({
    id,
    label: PROVIDERS[id].label,
    configured: isConfigured(id),
    model: isConfigured(id) ? modelFor(id) : null,
  }));
  res.json({ providers });
}

type Parsed = { input: GenerateInput; requested: ProviderId[] } | { status: number; message: string };

/** Validates the request body the same way for the plain and the streaming endpoint. */
function parseGenerateRequest(kind: DraftKind, body: any): Parsed {
  const b = body || {};
  const prompt = typeof b.prompt === 'string' ? b.prompt.trim() : '';
  if (prompt.length < kind.minPromptLength) return { status: 400, message: kind.promptTooShort };
  if (prompt.length > 4000) return { status: 400, message: 'Prompt is too long (max 4000 characters).' };

  const requested = Array.from(new Set(
    (Array.isArray(b.providers) ? b.providers : []).filter(isProviderId),
  )) as ProviderId[];
  if (requested.length === 0) return { status: 400, message: 'Choose at least one AI provider.' };

  const input: GenerateInput = {
    prompt,
    tone: typeof b.tone === 'string' ? b.tone.slice(0, 60) : undefined,
    audience: typeof b.audience === 'string' ? b.audience.slice(0, 120) : undefined,
    focusKeyword: typeof b.focusKeyword === 'string' ? b.focusKeyword.slice(0, 80) : undefined,
    language: typeof b.language === 'string' ? b.language.slice(0, 30) : undefined,
    length: LENGTHS.includes(b.length) ? b.length : 'medium',
  };
  return { input, requested };
}

// POST .../admin/ai/generate
// { prompt, providers: ['claude','openai','gemini'], tone?, length?, audience?, focusKeyword?, language? }
export function makeAiGenerate(kind: DraftKind, loadCategories: CategoryLoader) {
  return async function adminAiGenerate(req: Request, res: Response): Promise<void> {
    try {
      const parsed = parseGenerateRequest(kind, req.body);
      if ('status' in parsed) { res.status(parsed.status).json({ message: parsed.message }); return; }
      const { input, requested } = parsed;

      const categories = await loadCategories();

      // Providers run in parallel; one failing never blocks the others.
      const results = await Promise.all(requested.map((p) => generateWithProvider(p, input, categories, kind)));
      res.json({ results });
    } catch (err) {
      console.error(`[${kind.key}Ai/generate]`, err);
      res.status(500).json({ message: 'Server error' });
    }
  };
}

/**
 * Wire format of POST .../admin/ai/generate-stream: newline-delimited JSON, one event per line.
 *   { type: 'start',    providers: [...], expectedWords }
 *   { type: 'progress', provider, stage, pct, words, expectedWords, elapsedMs }   (stage: connecting|writing|finishing|done|failed)
 *   { type: 'result',   result }        // one provider finished (ok or failed)
 *   { type: 'complete', results }       // same body as the plain endpoint; always the last line
 *   { type: 'ping' }                    // keep-alive
 * Bad requests are rejected with a normal JSON 400 BEFORE the stream opens, like the plain endpoint.
 */
export function makeAiGenerateStream(kind: DraftKind, loadCategories: CategoryLoader) {
  return async function adminAiGenerateStream(req: Request, res: Response): Promise<void> {
    const parsed = parseGenerateRequest(kind, req.body);
    if ('status' in parsed) { res.status(parsed.status).json({ message: parsed.message }); return; }
    const { input, requested } = parsed;

    let categories: { _id: any; name: string }[];
    try { categories = await loadCategories(); } catch (err) {
      console.error(`[${kind.key}Ai/generate-stream]`, err);
      res.status(500).json({ message: 'Server error' });
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no'); // nginx: don't hold the stream back
    res.flushHeaders();

    // Stop paying for tokens nobody will read: if the admin cancels or closes the tab, abort upstream.
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });

    const send = (event: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`${JSON.stringify(event)}\n`);
    };

    const words = expectedWords(kind.lengths, input.length);
    const expected = expectedChars(words);
    const started = Date.now();
    send({ type: 'start', providers: requested, expectedWords: words });

    const heartbeat = setInterval(() => send({ type: 'ping' }), 15_000);
    const throttlers: Array<{ cancel: () => void }> = [];

    try {
      const results: GenerateResult[] = await Promise.all(requested.map(async (provider) => {
        let stage: ProgressStage = 'connecting';
        let chars = 0;
        const emit = () => send({
          type: 'progress', provider, stage, pct: pctFor(stage, chars, expected),
          words: stage === 'done' ? words : approxWords(chars), expectedWords: words, elapsedMs: Date.now() - started,
        });
        // Chunks can arrive dozens of times a second; the browser only needs a few updates a second.
        const emitThrottled = throttle(emit, 200);
        throttlers.push(emitThrottled);
        emit();

        const result = await generateWithProvider(provider, input, categories, kind, {
          signal: abort.signal,
          onChars: (n) => { chars = n; if (stage === 'writing') emitThrottled(); },
          onStage: (s) => { stage = s; emitThrottled.cancel(); emit(); },
        });
        emitThrottled.cancel();
        stage = result.ok ? 'done' : 'failed';
        emit();
        send({ type: 'result', result });
        return result;
      }));
      send({ type: 'complete', results });
    } catch (err) {
      console.error(`[${kind.key}Ai/generate-stream]`, err);
      send({ type: 'error', message: 'Server error' });
    } finally {
      clearInterval(heartbeat);
      throttlers.forEach((t) => t.cancel());
      if (!res.writableEnded) res.end();
    }
  };
}

// Each call can cost real money (up to 3 provider calls), so cap it per super admin.
// In-memory per process, like the other limiters.
export function aiLimiter(kind: DraftKind) {
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 20,
    code: 'AI_RATE_LIMITED',
    message: 'AI generation limit reached. Try again later.',
    key: (req) => `${kind.key}-ai:${String((req as any).userId || req.ip)}`,
  });
}
