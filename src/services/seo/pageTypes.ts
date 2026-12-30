import { PageType } from './constants';

/** Best guess at a page's type from where it lives. A person confirms it in the UI (pageTypeConfirmed). */
export function detectPageType(path: string, source: 'static' | 'blog' | 'glossary' = 'static'): PageType {
  if (source === 'blog') return 'blog';
  if (source === 'glossary') return 'glossary';
  const p = (path || '/').toLowerCase().replace(/\/+$/, '') || '/';
  if (p === '/' || p === '/old') return 'homepage';
  if (/^\/(legal|privacy|terms|cookies|refund|accessibility)(\/|$)/.test(p)) return 'legal';
  if (p === '/pricing') return 'pricing';
  if (p === '/contact') return 'contact';
  if (p === '/demo' || p === '/apply') return 'campaign';
  if (p === '/faq') return 'faq';
  if (p === '/products' || p === '/industries' || p === '/blog' || p === '/glossary' || p === '/resources') return p === '/resources' ? 'resource' : 'category';
  if (p.startsWith('/products/')) return 'product';
  if (p.startsWith('/industries/')) return 'industry';
  if (p.startsWith('/features/') || p === '/ai-brain') return 'feature';
  if (p.startsWith('/services/')) return 'service';
  if (['/about', '/press', '/customer-stories'].includes(p)) return 'company';
  if (/^\/(videos|knowledge-base|website-templates|partner-program|sitemap)/.test(p)) return 'resource';
  return 'custom';
}

/** Page types where marketing/conversion rules (CTA, pricing clarity) make sense. */
export const CONVERSION_TYPES: PageType[] = ['homepage', 'product', 'service', 'industry', 'feature', 'pricing', 'campaign', 'contact'];
/** Page types that are editorial articles (freshness, author, article schema apply). */
export const EDITORIAL_TYPES: PageType[] = ['blog', 'glossary', 'resource'];
