import { GenerateInput, LENGTH_WORDS, GLOSSARY_LENGTH_WORDS, BLOG_DRAFT_SCHEMA } from './schema';

/**
 * Written to match the checks in crm-admin/src/utils/seoScore.js, so a fresh
 * AI draft already scores well: keyword in SEO title / H1 / first 100 words /
 * slug, meta description 50-160 chars, 300+ words, H2/H3 subheadings, alt text.
 */
export function buildSystemPrompt(): string {
  return [
    'You are a senior SEO content writer for a B2B SaaS company (a CRM / business-management platform).',
    'You write accurate, useful, well-structured blog posts for humans first, search engines second.',
    '',
    'RULES',
    '- Output ONLY the structured post via the required format. No commentary.',
    '- Body HTML may use ONLY: <h2>, <h3>, <p>, <ul>, <ol>, <li>, <strong>, <em>, <blockquote>, <table><thead><tbody><tr><th><td>.',
    '- Never use <h1> (the title is the H1), never add links or images, never add inline styles.',
    '- Put the focus keyword naturally in the title, the SEO title, the slug, and within the first 100 words of the body.',
    '- Use clear H2 sections (and H3 where helpful). Open with a short intro, end with a brief conclusion.',
    '- Do NOT invent statistics, studies, quotes, customer names, prices or product features. If you are not sure of a fact, speak generally.',
    '- Do not make legal, medical or financial guarantees.',
    '- Keep the SEO title <= 60 characters and the meta description between 120 and 160 characters.',
    '- Avoid filler, keyword stuffing and repetitive phrasing.',
  ].join('\n');
}

export function buildUserPrompt(input: GenerateInput, categoryNames: string[]): string {
  const len = LENGTH_WORDS[input.length || 'medium'];
  const lines = [
    'Write a blog post based on this brief:',
    '"""',
    input.prompt.trim(),
    '"""',
    '',
    `Length: ${len.target}`,
    `Tone: ${input.tone?.trim() || 'professional but friendly'}`,
    `Audience: ${input.audience?.trim() || 'small and mid-sized business owners and their teams'}`,
    `Language: ${input.language?.trim() || 'English'}`,
  ];
  if (input.focusKeyword?.trim()) lines.push(`Focus keyword (use exactly this): ${input.focusKeyword.trim()}`);
  else lines.push('Focus keyword: choose the best primary keyword phrase for this topic.');
  lines.push(
    '',
    categoryNames.length
      ? `Available categories (pick the EXACT name of one, or null): ${categoryNames.map((c) => `"${c}"`).join(', ')}`
      : 'There are no categories yet: set category to null.',
  );
  return lines.join('\n');
}

/** Gemini is asked for JSON via prompt text, so give it the contract inline. */
export function buildJsonContractText(schema: object = BLOG_DRAFT_SCHEMA): string {
  return [
    'Respond with ONE JSON object and nothing else (no markdown fences). It must match this JSON Schema exactly:',
    JSON.stringify(schema),
  ].join('\n');
}

// ── Glossary ────────────────────────────────────────────────────────────────

/** Same SEO checks as the blog (crm-admin/src/utils/seoScore.js), but for a definition page. */
export function buildGlossarySystemPrompt(): string {
  return [
    'You are a senior SEO content writer for a B2B SaaS company (a CRM / business-management platform).',
    'You write clear, accurate glossary entries: a reader who has never met the term should understand it in the first paragraph.',
    '',
    'RULES',
    '- Output ONLY the structured entry via the required format. No commentary.',
    '- Body HTML may use ONLY: <h2>, <h3>, <p>, <ul>, <ol>, <li>, <strong>, <em>, <blockquote>, <table><thead><tbody><tr><th><td>.',
    '- Never use <h1> (the title is the H1), never add links or images, never add inline styles.',
    '- The title is the term itself. The focus keyword is the term unless told otherwise; use it in the title, SEO title, slug and the first 100 words.',
    '- Open with a direct, self-contained definition of 40-60 words (what it is, in plain English) BEFORE any heading.',
    '- Then use H2 sections such as: how it works, why it matters, a short practical example, best practices or common mistakes, and related terms (a plain list of names, no links). Add a short FAQ with H3 questions when it fits.',
    '- Define the term as it is used in business / CRM / sales / marketing / operations unless the brief says otherwise.',
    '- Do NOT invent statistics, studies, quotes, customer names, prices or product features. If you are not sure of a fact, speak generally.',
    '- Do not make legal, medical or financial guarantees.',
    '- Keep the SEO title <= 60 characters and the meta description between 120 and 160 characters.',
    '- Avoid filler, keyword stuffing and repetitive phrasing.',
  ].join('\n');
}

export function buildGlossaryUserPrompt(input: GenerateInput, categoryNames: string[]): string {
  const len = GLOSSARY_LENGTH_WORDS[input.length || 'medium'];
  const lines = [
    'Write a glossary entry based on this brief (a term, or a term plus guidance):',
    '"""',
    input.prompt.trim(),
    '"""',
    '',
    `Length: ${len.target}`,
    `Tone: ${input.tone?.trim() || 'clear, professional and approachable'}`,
    `Audience: ${input.audience?.trim() || 'small and mid-sized business owners and their teams'}`,
    `Language: ${input.language?.trim() || 'English'}`,
  ];
  if (input.focusKeyword?.trim()) lines.push(`Focus keyword (use exactly this): ${input.focusKeyword.trim()}`);
  else lines.push('Focus keyword: use the term being defined.');
  lines.push(
    '',
    categoryNames.length
      ? `Available glossary categories (pick the EXACT name of one, or null): ${categoryNames.map((c) => `"${c}"`).join(', ')}`
      : 'There are no glossary categories yet: set category to null.',
  );
  return lines.join('\n');
}
