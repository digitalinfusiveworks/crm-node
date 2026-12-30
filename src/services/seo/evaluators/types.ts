import { CheckStatus, PageType } from '../constants';
import { PageSnapshot } from '../parse';
import { SafeFetchResult } from '../safeFetch';
import { ParsedRobots } from '../robots';
import { SitemapData } from '../sitemap';
import { PsiResult } from '../pagespeed';

export interface LinkProbe { url: string; status: number; finalUrl: string; redirects: number; error?: string }
export interface ImageProbe { url: string; status: number; bytes: number; contentType: string; error?: string }

/** What the other audited pages look like — the basis for the "unique across the site" checks. Maps hold page paths. */
export interface SiteIndex {
  compared: number;
  titles: Map<string, string[]>;
  descriptions: Map<string, string[]>;
  bodies: Map<string, string[]>;
  keywords: Map<string, string[]>;
}

export interface EvalContext {
  page: { path: string; title: string; pageType: PageType; source: string; targetKeyword?: string; secondaryKeywords: string[] };
  /** The address that was requested, and the one the page finally answered at. */
  url: string;
  pageUrl: string;
  fetch: SafeFetchResult;
  snap: PageSnapshot | null;
  /** In rendered mode: the parsed server HTML before JavaScript ran, to measure what depends on JS. */
  rawSnap: PageSnapshot | null;
  /** True when the HTML came without running JavaScript and the page is an empty shell that scripts fill in. */
  jsDependent: boolean;
  modeUsed: 'html' | 'rendered';
  robots: { checked: boolean; status?: number; parsed?: ParsedRobots; error?: string };
  sitemap: SitemapData | null;
  psi: { mobile?: PsiResult; desktop?: PsiResult; note?: string };
  site: SiteIndex;
  internalLinks: LinkProbe[] | null;
  externalLinks: LinkProbe[] | null;
  images: ImageProbe[] | null;
  /** The trailing-slash twin of the page, fetched to see whether two addresses serve one page. */
  variant: { checked: boolean; url?: string; status?: number; finalUrl?: string; /** the canonical the other address declares (read from its HTML) */ canonical?: string; error?: string };
  /** Per-rule thresholds from the checklist (falls back to the defaults the evaluator passes in). */
  config: Record<string, any>;
  now: Date;
}

export interface Outcome {
  status: CheckStatus;
  actual?: string;
  finding?: string;
  evidence?: Record<string, any>;
  limitation?: string;
}

export interface Evaluator {
  /** What must exist before this check can run; if it doesn't, the row is "not checked" with a reason. */
  needs: 'none' | 'snap';
  /** True when the check reads page content that JavaScript may add; an empty-shell page then yields "not checked", not a failure. */
  needsRendered?: boolean;
  run: (ctx: EvalContext) => Outcome;
}
