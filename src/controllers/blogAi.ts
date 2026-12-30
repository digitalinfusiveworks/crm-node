import BlogCategory from '../models/BlogCategory';
import { BLOG_KIND } from '../services/blogAi/kinds';
import { adminAiProviders, makeAiGenerate, makeAiGenerateStream } from './aiDraft';

export { adminAiProviders };

// POST /api/blog/admin/ai/generate
export const adminAiGenerate = makeAiGenerate(BLOG_KIND, () => BlogCategory.find().select('name').sort({ name: 1 }).lean());

// POST /api/blog/admin/ai/generate-stream — same request, but streams live progress (NDJSON)
export const adminAiGenerateStream = makeAiGenerateStream(BLOG_KIND, () => BlogCategory.find().select('name').sort({ name: 1 }).lean());
