import { GenerateInput, LENGTH_WORDS, GLOSSARY_LENGTH_WORDS, GLOSSARY_DRAFT_SCHEMA, LengthKey } from './schema';
import { buildSystemPrompt, buildUserPrompt, buildGlossarySystemPrompt, buildGlossaryUserPrompt } from './prompt';
import { BLOG_SPEC, OutputSpec } from './providers';

/**
 * Everything that differs between the kinds of content the AI can draft.
 * Providers, sanitising, validation and the admin UI are shared; a new kind
 * (e.g. a landing page) is one more entry here plus its prompt and schema.
 */
export interface DraftKind {
  key: 'blog' | 'glossary';
  /** Short word for the thing being written ("post" / "term"). */
  noun: string;
  /** A blog brief is a sentence; a glossary brief can be just the term ("CRM"). */
  minPromptLength: number;
  promptTooShort: string;
  spec: OutputSpec;
  lengths: Record<LengthKey, { target: string; maxTokens: number }>;
  buildSystemPrompt(): string;
  buildUserPrompt(input: GenerateInput, categoryNames: string[]): string;
}

export const BLOG_KIND: DraftKind = {
  key: 'blog',
  noun: 'post',
  minPromptLength: 10,
  promptTooShort: 'Describe the post in at least a sentence.',
  spec: BLOG_SPEC,
  lengths: LENGTH_WORDS,
  buildSystemPrompt,
  buildUserPrompt,
};

export const GLOSSARY_KIND: DraftKind = {
  key: 'glossary',
  noun: 'term',
  minPromptLength: 2,
  promptTooShort: 'Enter the term you want to define (or a short brief).',
  spec: { name: 'glossary_term', noun: 'entry', schema: GLOSSARY_DRAFT_SCHEMA },
  lengths: GLOSSARY_LENGTH_WORDS,
  buildSystemPrompt: buildGlossarySystemPrompt,
  buildUserPrompt: buildGlossaryUserPrompt,
};
