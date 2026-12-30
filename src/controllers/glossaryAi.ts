import GlossaryCategory from '../models/GlossaryCategory';
import { GLOSSARY_KIND } from '../services/blogAi/kinds';
import { adminAiProviders, makeAiGenerate, makeAiGenerateStream } from './aiDraft';

// Which engines are usable is a server-wide fact, so the blog's answer is reused as-is.
export { adminAiProviders };

// POST /api/glossary/admin/ai/generate
export const adminAiGenerate = makeAiGenerate(GLOSSARY_KIND, () => GlossaryCategory.find().select('name').sort({ name: 1 }).lean());

// POST /api/glossary/admin/ai/generate-stream — same request, but streams live progress (NDJSON)
export const adminAiGenerateStream = makeAiGenerateStream(GLOSSARY_KIND, () => GlossaryCategory.find().select('name').sort({ name: 1 }).lean());
