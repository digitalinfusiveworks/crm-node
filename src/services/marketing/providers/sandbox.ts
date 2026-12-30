import crypto from 'crypto';
import { ProviderFailureInput } from '../retryRules';
import { ProviderHttpError, ProviderPendingError, PublishInput, PublishResult, PublishStatusCheck, SocialProviderAdapter, WhatsAppAdapter } from './types';

/**
 * SANDBOX provider — for development, QA and demos. It never contacts anything
 * external and every record it produces is labelled sandbox in the API and the UI,
 * so nobody can mistake it for a real publication (handover: never fabricate success).
 * It is OFF in production unless MARKETING_SANDBOX_ENABLED=true (config/marketing.ts).
 *
 * Markers in a caption let QA drive the failure paths of the publishing worker:
 *   [[fail:transient]]  [[fail:ratelimit]]  [[fail:auth]]  [[fail:validation]]  [[fail:uncertain]]  [[pending]]
 * Each marker only fires on the FIRST attempt for transient / ratelimit / uncertain / pending
 * (so the retry path can be seen to succeed); auth / validation always fail.
 */
const MARK = /\[\[(fail:(?:transient|ratelimit|auth|validation|uncertain)|pending)\]\]/;
const sandboxState = new Map<string, number>(); // caption → attempts seen (process-local; QA aid only)

export function resetSandbox(): void { sandboxState.clear(); }

const failure = (f: ProviderFailureInput, msg: string) => new ProviderHttpError(f, msg);

export const sandboxAdapter: SocialProviderAdapter = {
  provider: 'sandbox',
  implemented: ['publish_text', 'publish_image', 'publish_video', 'publish_carousel', 'read_comments', 'reply_to_comment', 'moderate_comments', 'read_conversations', 'send_reply', 'read_templates', 'send_template', 'read_insights'],
  capabilitiesForScopes: () => ['publish_text', 'publish_image', 'publish_video', 'publish_carousel', 'read_comments', 'reply_to_comment', 'moderate_comments', 'read_conversations', 'send_reply', 'read_templates', 'send_template', 'read_insights'],
  async publish(_ctx, input: PublishInput): Promise<PublishResult> {
    // Keyed by caption, not by job, so "fail once" also holds across a person pressing Retry (which makes a new job).
    const stateKey = crypto.createHash('sha1').update(input.caption).digest('hex');
    const n = (sandboxState.get(stateKey) ?? 0) + 1;
    sandboxState.set(stateKey, n);
    const marker = MARK.exec(input.caption)?.[1];
    if (marker === 'fail:auth') throw failure({ status: 401, code: 190 }, 'sandbox auth failure');
    if (marker === 'fail:validation') throw failure({ status: 400, code: 100 }, 'sandbox validation failure');
    if (n === 1) {
      if (marker === 'fail:transient') throw failure({ status: 503, idempotentCall: true }, 'sandbox transient failure');
      if (marker === 'fail:ratelimit') throw failure({ status: 429, retryAfterHeader: '1' }, 'sandbox rate limit');
      if (marker === 'fail:uncertain') throw failure({ networkError: 'timeout', requestSent: true, idempotentCall: false }, 'sandbox lost response');
      if (marker === 'pending') { await input.onRequestRef?.('sandbox_container'); throw new ProviderPendingError('sandbox_container', 1); }
    }
    const id = `sandbox_${crypto.createHash('sha1').update(input.idempotencyKey).digest('hex').slice(0, 12)}`;
    return { providerPostId: id, providerPostUrl: null };
  },
  async checkPublishStatus(_ctx, ref): Promise<PublishStatusCheck> {
    return ref ? { state: 'not_published' } : { state: 'unknown' };
  },
  async replyToComment() { return { providerReplyId: `sandbox_reply_${crypto.randomBytes(4).toString('hex')}` }; },
  async hideComment() { /* no-op */ },
  async sendMessage() { return { providerMessageId: `sandbox_msg_${crypto.randomBytes(4).toString('hex')}` }; },
  // No fabricated analytics: the sandbox reports nothing rather than inventing numbers.
  async syncInsights() { return { rows: [], unavailable: [], apiVersion: 'sandbox' }; },
};

export const sandboxWhatsApp: WhatsAppAdapter = {
  async syncTemplates() {
    return [
      { providerTemplateId: 'sbx_promo', name: 'sandbox_promo', language: 'en', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}, here is your offer: {{2}}' }] },
      { providerTemplateId: 'sbx_reminder', name: 'sandbox_reminder', language: 'en', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}, a reminder about your appointment.' }] },
      { providerTemplateId: 'sbx_review', name: 'sandbox_in_review', language: 'en', category: 'MARKETING', status: 'PENDING', components: [{ type: 'BODY', text: 'Hello {{1}}' }] },
    ];
  },
  async sendTemplate(_ctx, p) {
    if (p.bodyParams.some((x) => /\[\[fail:permanent\]\]/.test(x))) throw failure({ status: 400, code: 131026 }, 'sandbox undeliverable');
    return { providerMessageId: `sandbox_wamid_${crypto.randomBytes(6).toString('hex')}` };
  },
  async sendText() { return { providerMessageId: `sandbox_wamid_${crypto.randomBytes(6).toString('hex')}` }; },
};
