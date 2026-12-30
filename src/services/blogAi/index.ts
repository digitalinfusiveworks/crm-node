import sanitizeHtml from 'sanitize-html';
import { GenerateInput, RawBlogDraft } from './schema';
import { callProvider, CallHooks, ProviderId, ProviderError } from './providers';
import { BLOG_KIND, DraftKind } from './kinds';

/** Blog and glossary drafts have the same shape (a term is a post without an author). */
export interface BlogDraft {
  title: string;
  subtitle: string;
  slug: string;
  excerpt: string;
  contentHtml: string;
  tags: string[];
  categoryId: string | null;
  categoryName: string | null;
  seo: { title: string; description: string; focusKeyword: string };
  coverImageAlt: string;
  wordCount: number;
  readingTime: number;
}

export interface GenerateResult {
  provider: ProviderId;
  model?: string;
  ok: boolean;
  draft?: BlogDraft;
  error?: string;
  ms: number;
  usage?: { inputTokens?: number; outputTokens?: number };
}

// Mirrors what the Tiptap editor in crm-admin can actually render.
const HTML_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: ['h2', 'h3', 'p', 'ul', 'ol', 'li', 'strong', 'em', 'blockquote', 'br', 'hr',
    'table', 'thead', 'tbody', 'tr', 'th', 'td'],
  allowedAttributes: { th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan'] },
  transformTags: { h1: 'h2', h4: 'h3', h5: 'h3', h6: 'h3', b: 'strong', i: 'em' },
  disallowedTagsMode: 'discard', // keeps the text of <a>, <span>, etc.; drops scripts/styles entirely
};

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

function slugify(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.-]+$/, '');
}

function countWords(html: string): number {
  const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text.split(' ').length : 0;
}

/** Never trust model output: validate types, clamp lengths, sanitize HTML, map category to a real id. */
export function normalizeDraft(raw: unknown, categories: { _id: any; name: string }[]): BlogDraft {
  if (!raw || typeof raw !== 'object') throw new Error('Draft is not an object');
  const r = raw as Partial<RawBlogDraft>;

  const title = clip(str(r.title), 120);
  const contentHtml = sanitizeHtml(str(r.contentHtml), HTML_OPTIONS).trim();
  if (!title) throw new Error('Draft has no title');
  if (!contentHtml) throw new Error('Draft has no body');

  const wordCount = countWords(contentHtml);
  const tags = Array.isArray(r.tags)
    ? Array.from(new Set(r.tags.map((t) => str(t).toLowerCase()).filter(Boolean))).slice(0, 8).map((t) => clip(t, 40))
    : [];

  const catName = str(r.category).toLowerCase();
  const matched = catName ? categories.find((c) => c.name.trim().toLowerCase() === catName) : undefined;

  const focusKeyword = clip(str(r.focusKeyword), 80);
  const excerpt = clip(str(r.excerpt), 200);

  return {
    title,
    subtitle: clip(str(r.subtitle), 220),
    slug: slugify(str(r.slug) || title).slice(0, 80),
    excerpt,
    contentHtml,
    tags,
    categoryId: matched ? String(matched._id) : null,
    categoryName: matched ? matched.name : null,
    seo: {
      title: clip(str(r.seoTitle) || title, 60),
      description: clip(str(r.seoDescription) || excerpt, 160),
      focusKeyword,
    },
    coverImageAlt: clip(str(r.coverImageAlt), 150),
    wordCount,
    readingTime: Math.max(1, Math.round(wordCount / 200)),
  };
}

/** Optional live feedback for one generation (the streaming endpoint uses it; plain calls skip it). */
export interface GenerateHooks extends CallHooks {
  /** `writing` on the first streamed text, `finishing` once the model is done and we validate. */
  onStage?: (stage: 'writing' | 'finishing') => void;
}

export async function generateWithProvider(
  provider: ProviderId,
  input: GenerateInput,
  categories: { _id: any; name: string }[],
  kind: DraftKind = BLOG_KIND,
  hooks?: GenerateHooks,
): Promise<GenerateResult> {
  const started = Date.now();
  const tag = `[${kind.key}Ai/${provider}]`;
  try {
    const system = kind.buildSystemPrompt();
    const user = kind.buildUserPrompt(input, categories.map((c) => c.name));
    let writing = false;
    const callHooks: CallHooks | undefined = hooks && {
      signal: hooks.signal,
      // Only ask for a stream when someone is listening; otherwise keep the plain request.
      onChars: hooks.onChars && ((n: number) => {
        if (!writing) { writing = true; hooks.onStage?.('writing'); }
        hooks.onChars!(n);
      }),
    };
    const out = await callProvider(provider, system, user, kind.lengths[input.length || 'medium'].maxTokens, kind.spec, callHooks);
    hooks?.onStage?.('finishing');
    const draft = normalizeDraft(out.raw, categories);
    return { provider, model: out.model, ok: true, draft, usage: out.usage, ms: Date.now() - started };
  } catch (err: any) {
    if (err instanceof ProviderError) {
      console.error(tag, err.message, err.detail || '');
    } else {
      console.error(tag, err);
    }
    // Only our own short messages reach the browser.
    const safe = err instanceof ProviderError ? err.message : 'The draft could not be processed. Try again.';
    return { provider, ok: false, error: safe, ms: Date.now() - started };
  }
}
