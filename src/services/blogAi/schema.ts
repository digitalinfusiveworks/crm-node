/**
 * The ONE shape every provider must return. Flat on purpose (no nested seo
 * object) so it works as a strict JSON Schema for OpenAI, as a tool
 * input_schema for Claude, and as a prompt contract for Gemini.
 */
export const BLOG_DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'title', 'subtitle', 'slug', 'excerpt', 'contentHtml', 'tags',
    'category', 'seoTitle', 'seoDescription', 'focusKeyword', 'coverImageAlt',
  ],
  properties: {
    title: { type: 'string', description: 'Post headline (H1). Contains the focus keyword. Max ~70 chars.' },
    subtitle: { type: 'string', description: 'One-sentence dek shown under the headline.' },
    slug: { type: 'string', description: 'Lowercase URL slug, hyphen separated, contains the focus keyword.' },
    excerpt: { type: 'string', description: '1-2 sentence summary for listing cards, max 200 chars.' },
    contentHtml: {
      type: 'string',
      description: 'Article body as HTML. Only <h2>,<h3>,<p>,<ul>,<ol>,<li>,<strong>,<em>,<blockquote>,<table>. No <h1>, no links, no images.',
    },
    tags: { type: 'array', items: { type: 'string' }, description: '3-6 short lowercase tags.' },
    category: { type: ['string', 'null'], description: 'EXACT name from the provided category list, or null if none fits.' },
    seoTitle: { type: 'string', description: 'Meta title, max 60 chars, starts with or contains the focus keyword.' },
    seoDescription: { type: 'string', description: 'Meta description, 120-160 chars, contains the focus keyword.' },
    focusKeyword: { type: 'string', description: 'The single primary keyword phrase (2-4 words).' },
    coverImageAlt: { type: 'string', description: 'Descriptive alt text for a cover image that suits the post.' },
  },
} as const;

/**
 * Glossary entries share the blog draft shape (the GlossaryTerm model is the
 * BlogPost model minus the author), so the wire contract is the same flat
 * object - only the guidance the model reads differs. Spreading keeps the two
 * schemas from drifting: add a field to BLOG_DRAFT_SCHEMA and both get it.
 */
export const GLOSSARY_DRAFT_SCHEMA = {
  ...BLOG_DRAFT_SCHEMA,
  properties: {
    ...BLOG_DRAFT_SCHEMA.properties,
    title: { type: 'string', description: 'The term being defined, in its natural written form (e.g. "Lead Scoring"). Max ~70 chars.' },
    subtitle: { type: 'string', description: 'One-sentence plain-English definition shown under the title.' },
    slug: { type: 'string', description: 'Lowercase URL slug for the term, hyphen separated.' },
    excerpt: { type: 'string', description: 'A 1-2 sentence definition for listing cards, max 200 chars.' },
    contentHtml: {
      type: 'string',
      description: 'Glossary entry body as HTML. Only <h2>,<h3>,<p>,<ul>,<ol>,<li>,<strong>,<em>,<blockquote>,<table>. No <h1>, no links, no images.',
    },
    tags: { type: 'array', items: { type: 'string' }, description: '3-6 short lowercase tags (related concepts).' },
    category: { type: ['string', 'null'], description: 'EXACT name from the provided glossary category list, or null if none fits.' },
    coverImageAlt: { type: 'string', description: 'Descriptive alt text for a cover image that illustrates the term.' },
  },
} as const;

export interface RawBlogDraft {
  title: string;
  subtitle: string;
  slug: string;
  excerpt: string;
  contentHtml: string;
  tags: string[];
  category: string | null;
  seoTitle: string;
  seoDescription: string;
  focusKeyword: string;
  coverImageAlt: string;
}

export type LengthKey = 'short' | 'medium' | 'long';

export interface GenerateInput {
  prompt: string;
  tone?: string;          // e.g. "professional", "friendly"
  length?: LengthKey;
  audience?: string;
  focusKeyword?: string;  // admin can force the keyword
  language?: string;      // default English
}

export const LENGTH_WORDS: Record<LengthKey, { target: string; maxTokens: number }> = {
  short:  { target: '600-800 words',     maxTokens: 4000 },
  medium: { target: '1,000-1,400 words', maxTokens: 6500 },
  long:   { target: '1,800-2,400 words', maxTokens: 10000 },
};

/** Glossary entries are definitions, not articles: far shorter than blog posts. */
export const GLOSSARY_LENGTH_WORDS: Record<LengthKey, { target: string; maxTokens: number }> = {
  short:  { target: '300-450 words',   maxTokens: 2500 },
  medium: { target: '600-800 words',   maxTokens: 4000 },
  long:   { target: '1,000-1,400 words', maxTokens: 6500 },
};
