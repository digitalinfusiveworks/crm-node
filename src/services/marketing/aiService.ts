import mongoose from 'mongoose';
import MarketingAiGeneration from '../../models/MarketingAiGeneration';
import MarketingConversation from '../../models/MarketingConversation';
import MarketingMessage from '../../models/MarketingMessage';
import MarketingUsage from '../../models/MarketingUsage';
import { LIMITS } from '../../config/marketing';
import { AuditCtx, recordAudit } from './auditService';
import { MarketingError, fail, notFound } from './errors';
import { overview } from './analyticsService';
import { AI_TASKS, AiTask, PROMPT_VERSIONS, buildSystemPrompt, detectInjection, monthKey, parseVariants, quotaState, sanitizeOutput, validatePrompt, wrapUntrusted } from './aiSafety';
import { providerCall } from './providers/http';
import { ProviderHttpError } from './providers/types';
import { classifyProviderFailure } from './retryRules';
import { getSettings } from './settingsService';
import { int, oneOf, str } from './validate';
import { InsufficientCreditsError, withCredits } from '../usageCreditService';

/**
 * AI Studio (handover §13). The model is a text generator with no tools and no credentials; its
 * output is a DRAFT a person reviews — nothing here publishes or sends. Server-side keys only.
 *
 * Provider choice is configuration: MARKETING_AI_PROVIDER=claude|openai (default: whichever key exists).
 * Models come from MARKETING_AI_MODEL (names change often — set the one your account can use).
 */
type AiProvider = 'claude' | 'openai';
const DEFAULT_MODEL: Record<AiProvider, string> = { claude: 'claude-sonnet-5-5', openai: 'gpt-4o' };

export function aiProvider(env: NodeJS.ProcessEnv = process.env): { provider: AiProvider; model: string; key: string } | null {
  const want = env.MARKETING_AI_PROVIDER as AiProvider | undefined;
  const order: AiProvider[] = want === 'claude' || want === 'openai' ? [want] : ['claude', 'openai'];
  for (const p of order) {
    const key = (p === 'claude' ? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY)?.trim();
    if (key) return { provider: p, model: env.MARKETING_AI_MODEL?.trim() || DEFAULT_MODEL[p], key };
  }
  return null;
}

async function callModel(cfg: NonNullable<ReturnType<typeof aiProvider>>, system: string, user: string, maxTokens: number): Promise<{ text: string; inputTokens?: number; outputTokens?: number }> {
  if (cfg.provider === 'claude') {
    const r = await providerCall<any>('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' }, json: { model: cfg.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }, timeoutMs: 60_000, idempotent: true });
    return { text: (r.body.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n'), inputTokens: r.body.usage?.input_tokens, outputTokens: r.body.usage?.output_tokens };
  }
  const r = await providerCall<any>('https://api.openai.com/v1/chat/completions', { method: 'POST', token: cfg.key, json: { model: cfg.model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }, timeoutMs: 60_000, idempotent: true });
  return { text: r.body.choices?.[0]?.message?.content ?? '', inputTokens: r.body.usage?.prompt_tokens, outputTokens: r.body.usage?.completion_tokens };
}

/**
 * Take one unit of the monthly quota ATOMICALLY. The filter `count < limit` plus upsert means two
 * simultaneous requests cannot both take the last unit: the loser's upsert collides on the unique
 * index (E11000) and is reported as "quota exceeded".
 */
export async function takeQuota(ws: string, limit: number): Promise<number> {
  const periodKey = monthKey();
  const exceeded = () => fail('QUOTA_EXCEEDED', `You have used all ${limit} AI generations for this month.`, { limit });
  if (limit <= 0) return exceeded(); // an upsert would otherwise create the counter at 1 and let one generation through
  const filter = { workspaceId: ws, feature: 'ai' as const, periodKey, count: { $lt: limit } };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // First attempt may create the month's counter. Later attempts never create it.
      const doc = await MarketingUsage.findOneAndUpdate(filter, { $inc: { count: 1 } }, { upsert: attempt === 0, returnDocument: 'after' });
      if (doc) return doc.count;
      return exceeded(); // the counter exists and is already at the limit
    } catch (e: any) {
      if (e?.code !== 11000) throw e;
      // A duplicate key means either (a) another request created the counter at the same instant — quota may well remain —
      // or (b) the counter is at the limit so the filter missed and the upsert tried to insert. Look again without creating:
      // a match is a success, no match is "exceeded".
    }
  }
  return exceeded();
}
const refundQuota = (ws: string) => MarketingUsage.updateOne({ workspaceId: ws, feature: 'ai', periodKey: monthKey(), count: { $gt: 0 } }, { $inc: { count: -1 } });

export async function usageState(ws: string) {
  const [settings, row] = await Promise.all([getSettings(ws), MarketingUsage.findOne({ workspaceId: ws, feature: 'ai', periodKey: monthKey() }).lean()]);
  const cfg = aiProvider();
  return { enabled: settings.ai.enabled, configured: !!cfg, provider: cfg?.provider ?? null, ...quotaState(row?.count ?? 0, settings.ai.monthlyLimit), period: monthKey(), requireHumanReview: true };
}

export interface GenerateInput { task: unknown; prompt?: unknown; platform?: unknown; variants?: unknown; language?: unknown; customerMessage?: unknown }

export async function generate(ctx: AuditCtx, raw: GenerateInput, extra: { customerContext?: string; metricsContext?: string } = {}) {
  const settings = await getSettings(ctx.workspaceId);
  if (!settings.ai.enabled) return fail('AI_DISABLED', 'AI features are turned off for this workspace. An admin can turn them on in Marketing Settings.');
  const cfg = aiProvider();
  if (!cfg) return fail('AI_UNAVAILABLE', 'AI is not configured on this server.');
  const task = oneOf(raw.task, AI_TASKS, 'task') as AiTask;
  const prompt = task === 'summarize_performance' ? 'Summarise the numbers.' : validatePrompt(raw.prompt ?? raw.customerMessage, task === 'reply' ? 'customerMessage' : 'prompt');
  const variants = int(raw.variants, 'variants', { min: 1, max: 5, fallback: task === 'ideas' || task === 'reply' || task === 'summarize_performance' ? 1 : 3 });
  const platform = typeof raw.platform === 'string' ? raw.platform.replace(/[^a-zA-Z ]/g, '').slice(0, 30) : undefined;
  const language = typeof raw.language === 'string' && /^[A-Za-z ]{2,30}$/.test(raw.language) ? raw.language : undefined;

  const warnings: string[] = [];
  const injected = detectInjection(prompt + (extra.customerContext ?? ''));
  if (injected.length) warnings.push('The text you supplied contains wording that looks like instructions to the AI. It was treated as content only — review the draft carefully.');

  const system = buildSystemPrompt(task, { platform, brandVoice: settings.ai.brandVoice as any, variants, language });
  const sections = [
    task === 'reply' ? wrapUntrusted('customer_message', prompt) : task === 'summarize_performance' ? wrapUntrusted('performance_numbers', extra.metricsContext ?? '') : wrapUntrusted('user_input', prompt),
    ...(extra.customerContext ? [wrapUntrusted('conversation', extra.customerContext)] : []),
  ];
  const used = await takeQuota(ctx.workspaceId, settings.ai.monthlyLimit);
  try {
    const out = await withCredits(ctx.workspaceId, 'aiCredits', 1, () => callModel(cfg, system, sections.join('\n\n'), task === 'ideas' || task === 'summarize_performance' ? 1500 : 900), { reference: `ai:${task}`, description: `AI ${task}` });
    const text = sanitizeOutput(out.text);
    if (!text) throw new MarketingError('AI_UNAVAILABLE', 'The AI returned nothing. Try again.');
    await MarketingUsage.updateOne({ workspaceId: ctx.workspaceId, feature: 'ai', periodKey: monthKey() }, { $inc: { inputTokens: out.inputTokens ?? 0, outputTokens: out.outputTokens ?? 0 } });
    // Output only. The prompt is never stored: it can contain customer messages.
    await MarketingAiGeneration.create({ workspaceId: ctx.workspaceId, userId: ctx.actor!.id, taskType: task, provider: cfg.provider, modelName: cfg.model, promptChars: prompt.length, promptVersion: PROMPT_VERSIONS[task], result: text, status: 'ok', inputTokens: out.inputTokens, outputTokens: out.outputTokens });
    await recordAudit(ctx, 'ai.generated', 'ai', null, { task, promptVersion: PROMPT_VERSIONS[task], provider: cfg.provider, model: cfg.model, promptChars: prompt.length });
    return { task, text, variants: task === 'caption' || task === 'repurpose' ? parseVariants(text, variants) : [text], provider: cfg.provider, model: cfg.model, promptVersion: PROMPT_VERSIONS[task], usage: quotaState(used, settings.ai.monthlyLimit), warnings, requiresReview: true as const };
  } catch (e: any) {
    await refundQuota(ctx.workspaceId).catch(() => null); // a failed generation costs nothing
    await MarketingAiGeneration.create({ workspaceId: ctx.workspaceId, userId: ctx.actor!.id, taskType: task, provider: cfg.provider, modelName: cfg.model, promptChars: prompt.length, promptVersion: PROMPT_VERSIONS[task], result: '', status: 'failed' }).catch(() => null);
    if (e instanceof MarketingError) throw e;
    if (e instanceof InsufficientCreditsError) throw new MarketingError('INSUFFICIENT_CREDITS', e.message, { resource: 'aiCredits' });
    if (e instanceof ProviderHttpError) {
      const k = classifyProviderFailure({ ...e.failure, idempotentCall: true });
      throw new MarketingError(k.failureClass === 'rate_limit' ? 'PROVIDER_RATE_LIMITED' : 'AI_UNAVAILABLE', k.failureClass === 'rate_limit' ? 'The AI service is busy. Try again in a moment.' : 'The AI service could not complete this request. Try again.', k.retryAfterSeconds ? { retryAfterSeconds: k.retryAfterSeconds } : {});
    }
    throw e;
  }
}

/** A reply DRAFT for a conversation. It is returned to the person; it is never sent. */
export async function suggestReply(ctx: AuditCtx, conversationId: string, o: { platform?: string } = {}) {
  if (!mongoose.isValidObjectId(conversationId)) return notFound('Conversation');
  const convo = await MarketingConversation.findOne({ _id: conversationId, workspaceId: ctx.workspaceId });
  if (!convo) return notFound('Conversation');
  const msgs = await MarketingMessage.find({ workspaceId: ctx.workspaceId, conversationId: convo._id }).sort({ createdAt: -1 }).limit(6).select('direction text').lean();
  const last = msgs.find((m: any) => m.direction === 'in') as any;
  if (!last) return fail('VALIDATION_ERROR', 'There is no customer message to reply to yet.');
  // Only the message text goes to the model — no names, handles or phone numbers.
  const history = msgs.reverse().map((m: any) => `${m.direction === 'in' ? 'Customer' : 'Us'}: ${m.text}`).join('\n');
  return generate(ctx, { task: 'reply', customerMessage: last.text, platform: o.platform ?? convo.provider }, { customerContext: history });
}

export async function summarizePerformance(ctx: AuditCtx, range: { from: Date; to: Date }) {
  const o = await overview(ctx.workspaceId, range);
  const numbers = o.kpis.map((k) => `${k.label}: ${k.value === null ? 'NO DATA' : k.value}${k.previous !== null ? ` (previous period ${k.previous})` : ''}`).join('\n');
  return generate(ctx, { task: 'summarize_performance' }, { metricsContext: numbers });
}

export async function history(ws: string, userId: string, limit = 20) {
  const rows = await MarketingAiGeneration.find({ workspaceId: ws, userId, status: 'ok' }).sort({ createdAt: -1 }).limit(Math.min(limit, LIMITS.PAGE_MAX));
  return rows.map((r) => ({ id: String(r._id), task: r.taskType, text: r.result, model: r.modelName, promptVersion: r.promptVersion, createdAt: r.createdAt }));
}

export { str };
