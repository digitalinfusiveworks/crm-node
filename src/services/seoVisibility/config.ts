import type { AgentPolicy, SeoVisibilityConfigShape } from '../../models/SeoVisibility';

export const PUBLIC_ORIGIN = (): string => (process.env.SEO_PUBLIC_ORIGIN || 'https://cubigent.com').replace(/\/+$/, '');

/** Crawlers whose policy is editable. 'default' = no dedicated group (the * rules apply). */
export const KNOWN_AGENTS = [
  'Googlebot', 'Bingbot', 'OAI-SearchBot', 'GPTBot', 'ChatGPT-User',
  'Claude-SearchBot', 'ClaudeBot', 'Claude-User', 'PerplexityBot', 'Google-Extended',
] as const;

export const BRAND_SUMMARY =
  'Cubigent is a connected Business Operating System for customers, marketing, money, people and delivery. One Brain. Every Team.';

export function defaultConfig(): SeoVisibilityConfigShape {
  const agents: Record<string, AgentPolicy> = {};
  for (const a of KNOWN_AGENTS) agents[a] = 'default';
  return {
    robots: {
      sharedDisallow: [
        '/dashboard', '/dashboard/', '/login', '/register', '/verify-otp', '/company-details', '/business-details',
        '/completion', '/forgot-password', '/reset-password', '/forms/', '/appointment-forms/',
        '/public/quotation/', '/public/invoice/', '/old',
      ],
      agents,
    },
    llms: {
      enabled: true,
      summary: BRAND_SUMMARY,
      maxLinks: 100,
      includeFull: false,
      sections: [
        { title: 'Product', paths: ['/', '/products/crm', '/products/hr'] },
        { title: 'Industries', prefix: '/industries/' },
        { title: 'Company and support', paths: ['/about', '/contact', '/press', '/customer-stories', '/partner-program', '/website-templates'] },
      ],
      resourceHubs: [
        { path: '/resources/free-tools/', label: 'Free tools', description: 'Public directory of free business calculators and generators.' },
        { path: '/glossary', label: 'Glossary', description: 'Business and technology terminology.' },
        { path: '/guide', label: 'Guides & Tutorials', description: 'Video guides and product walkthroughs.' },
        { path: '/blog', label: 'Blog', description: 'Educational resources on business software and automation.' },
      ],
      featuredTools: [
        { slug: 'invoice-generator', label: 'Invoice Generator', description: 'Create a professional invoice and download it as a PDF.' },
        { slug: 'gst-calculator', label: 'GST Calculator', description: 'Add or remove GST from any amount.' },
        { slug: 'profit-margin-calculator', label: 'Profit Margin Calculator', description: 'Calculate gross profit, margin and markup instantly.' },
        { slug: 'roi-calculator', label: 'ROI Calculator', description: 'Work out return on investment and annualised ROI.' },
        { slug: 'salary-hike-calculator', label: 'Salary Hike Calculator', description: 'See your new salary after a percentage hike.' },
      ],
    },
    sitemap: {
      excludePaths: {
        '/sitemap': 'Visual HTML sitemap page (utility page, not search content)',
        '/products': 'Duplicate placeholder page',
        '/products/marketing': 'Duplicate placeholder page',
        '/products/support': 'Duplicate placeholder page',
        '/products/projects': 'Duplicate placeholder page',
        '/products/ai-suite': 'Duplicate placeholder page',
        '/industries': 'Duplicate placeholder page',
        '/resources': 'Duplicate placeholder page',
        '/videos': 'Duplicate placeholder page',
        '/knowledge-base': 'Duplicate placeholder page',
      },
      extraPaths: [],
    },
  };
}

export class ConfigError extends Error {
  constructor(public problems: string[]) {
    super(problems.join('; '));
  }
}

const cleanStr = (v: unknown, max: number): string => String(v ?? '').trim().slice(0, max);
const isPath = (p: string) => /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%\/]*$/.test(p);

/** Normalises client input into a safe config, or throws ConfigError listing every problem. */
export function normalizeConfig(input: any, base: SeoVisibilityConfigShape = defaultConfig()): SeoVisibilityConfigShape {
  const problems: string[] = [];
  if (!input || typeof input !== 'object') throw new ConfigError(['Config must be an object']);
  const out: SeoVisibilityConfigShape = JSON.parse(JSON.stringify(base));

  if (input.robots !== undefined) {
    const r = input.robots;
    if (r.sharedDisallow !== undefined) {
      if (!Array.isArray(r.sharedDisallow)) problems.push('robots.sharedDisallow must be a list');
      else {
        const list = [...new Set(r.sharedDisallow.map((p: unknown) => cleanStr(p, 200)))].filter(Boolean) as string[];
        for (const p of list) {
          if (!isPath(p)) problems.push(`Invalid robots path: ${p}`);
        }
        if (list.includes('/')) problems.push('Disallow: / would block the whole site and is not allowed here');
        out.robots.sharedDisallow = list;
      }
    }
    if (r.agents !== undefined) {
      if (typeof r.agents !== 'object' || Array.isArray(r.agents)) problems.push('robots.agents must be an object');
      else {
        for (const [name, policy] of Object.entries(r.agents)) {
          if (!(KNOWN_AGENTS as readonly string[]).includes(name)) { problems.push(`Unknown crawler: ${name}`); continue; }
          if (!['default', 'allow', 'block'].includes(policy as string)) { problems.push(`Invalid policy for ${name}`); continue; }
          out.robots.agents[name] = policy as AgentPolicy;
        }
      }
    }
  }

  if (input.llms !== undefined) {
    const l = input.llms;
    if (l.enabled !== undefined) out.llms.enabled = !!l.enabled;
    if (l.includeFull !== undefined) out.llms.includeFull = !!l.includeFull;
    if (l.summary !== undefined) {
      const s = cleanStr(l.summary, 400);
      if (!s) problems.push('llms.summary cannot be empty');
      else if (/\[(TODO|TBD|PLACEHOLDER)[^\]]*\]|lorem ipsum/i.test(s)) problems.push('llms.summary contains a placeholder');
      else out.llms.summary = s.replace(/\s+/g, ' ');
    }
    if (l.maxLinks !== undefined) {
      const n = Number(l.maxLinks);
      if (!Number.isInteger(n) || n < 5 || n > 100) problems.push('llms.maxLinks must be between 5 and 100');
      else out.llms.maxLinks = n;
    }
    if (l.sections !== undefined) {
      if (!Array.isArray(l.sections) || l.sections.length > 12) problems.push('llms.sections must be a list of at most 12');
      else out.llms.sections = l.sections.map((s: any) => ({
        title: cleanStr(s?.title, 80) || 'Section',
        ...(Array.isArray(s?.paths) ? { paths: s.paths.map((p: unknown) => cleanStr(p, 200)).filter(isPath).slice(0, 50) } : {}),
        ...(s?.prefix && isPath(cleanStr(s.prefix, 200)) ? { prefix: cleanStr(s.prefix, 200) } : {}),
      }));
    }
    if (l.resourceHubs !== undefined) {
      if (!Array.isArray(l.resourceHubs) || l.resourceHubs.length > 12) problems.push('llms.resourceHubs must be a list of at most 12');
      else out.llms.resourceHubs = l.resourceHubs
        .map((h: any) => ({ path: cleanStr(h?.path, 200), label: cleanStr(h?.label, 80), description: cleanStr(h?.description, 240) }))
        .filter((h: any) => isPath(h.path) && h.label);
    }
    if (l.featuredTools !== undefined) {
      if (!Array.isArray(l.featuredTools) || l.featuredTools.length > 30) problems.push('llms.featuredTools must be a list of at most 30');
      else out.llms.featuredTools = l.featuredTools
        .map((t: any) => ({ slug: cleanStr(t?.slug, 120), label: cleanStr(t?.label, 80), description: cleanStr(t?.description, 240) }))
        .filter((t: any) => /^[a-z0-9-]+$/.test(t.slug) && t.label);
    }
  }

  if (input.sitemap !== undefined) {
    const s = input.sitemap;
    if (s.excludePaths !== undefined) {
      if (typeof s.excludePaths !== 'object' || Array.isArray(s.excludePaths) || !s.excludePaths) problems.push('sitemap.excludePaths must be an object');
      else {
        const m: Record<string, string> = {};
        for (const [p, reason] of Object.entries(s.excludePaths)) {
          const path = cleanStr(p, 200);
          if (!isPath(path)) { problems.push(`Invalid excluded path: ${p}`); continue; }
          m[path] = cleanStr(reason, 200) || 'Excluded by admin';
        }
        out.sitemap.excludePaths = m;
      }
    }
    if (s.extraPaths !== undefined) {
      if (!Array.isArray(s.extraPaths) || s.extraPaths.length > 200) problems.push('sitemap.extraPaths must be a list of at most 200');
      else {
        const list = [...new Set(s.extraPaths.map((p: unknown) => cleanStr(p, 200)))].filter(Boolean) as string[];
        for (const p of list) if (!isPath(p)) problems.push(`Invalid extra path: ${p}`);
        out.sitemap.extraPaths = list.filter(isPath);
      }
    }
  }

  if (problems.length) throw new ConfigError(problems);
  return out;
}

/** Flat list of changed settings, for the diff view and the audit trail. */
export function diffConfig(a: SeoVisibilityConfigShape, b: SeoVisibilityConfigShape): Array<{ path: string; before: unknown; after: unknown }> {
  const out: Array<{ path: string; before: unknown; after: unknown }> = [];
  const walk = (x: any, y: any, path: string) => {
    const bothObj = x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y);
    if (bothObj) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], path ? `${path}.${k}` : k);
      return;
    }
    if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ path, before: x, after: y });
  };
  walk(a, b, '');
  return out;
}
