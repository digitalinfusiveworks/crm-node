import { Category, CheckMethod, PageType, Severity } from './constants';

/**
 * The built-in checklist (spec §5): 110 checks across seven categories. This file is data only — how each
 * automated check is decided lives in evaluators.ts, keyed by the same `key`.
 *
 * aliasOf: the spec lists some facts under two headings (e.g. "Title tag is unique" appears under On-Page SEO
 * and HTML & Metadata). Both rows are shown, but the second reuses the first's result, is scored once and
 * raises one issue (on the primary rule).
 *
 * method 'manual': a person has to judge it (search intent, originality…). These always come back as
 * "Manual review" — the system never pretends to have decided them.
 */
export interface RuleDef {
  key: string;
  name: string;
  category: Category;
  method: CheckMethod;
  severity: Severity;
  description: string;
  expected: string;
  fix: string;
  appliesTo?: PageType[];
  aliasOf?: string;
  config?: Record<string, number | string | boolean>;
}

export const CATALOG_VERSION = 1;

const R = (
  key: string, category: Category, name: string, method: CheckMethod, severity: Severity,
  expected: string, description: string, fix: string, extra: Partial<RuleDef> = {},
): RuleDef => ({ key, category, name, method, severity, expected, description, fix, ...extra });

const A: CheckMethod = 'automated';
const M: CheckMethod = 'manual';
const EDITORIAL: PageType[] = ['blog', 'glossary', 'resource'];
const CONVERSION: PageType[] = ['homepage', 'product', 'service', 'industry', 'feature', 'pricing', 'campaign', 'contact'];

export const RULE_CATALOG: RuleDef[] = [
  // ── Technical SEO (25) ──────────────────────────────────────────────────────────────────────
  R('tech.http_status', 'technical', 'HTTP status code', A, 'critical', '200 OK', 'The address answers with a successful status.', 'Make the URL return 200. Fix the route, or redirect a retired page to its replacement with a single 301.'),
  R('tech.https', 'technical', 'HTTPS implementation', A, 'high', 'Served over HTTPS', 'The page is delivered over a secure connection.', 'Serve the page over HTTPS and redirect http:// to https:// with a 301.'),
  R('tech.url_structure', 'technical', 'URL structure', A, 'low', 'Lower-case, hyphenated, no parameters, under 115 characters', 'The path is short, readable and free of parameters.', 'Use short lower-case words separated by hyphens; avoid underscores, capitals and query strings.'),
  R('tech.canonical', 'technical', 'Canonical URL', A, 'high', 'One absolute self-referencing canonical', 'The page declares the preferred address of itself.', 'Add <link rel="canonical" href="https://…"> pointing at this page’s own full URL (one tag only).'),
  R('tech.robots_meta', 'technical', 'Robots meta tag', A, 'critical', 'No noindex / nofollow on a page meant to rank', 'The robots meta tag does not block indexing.', 'Remove noindex (and nofollow) from the robots meta tag on pages that should appear in search.'),
  R('tech.x_robots_tag', 'technical', 'X-Robots-Tag response header', A, 'critical', 'No noindex in the response header', 'The HTTP header does not block indexing.', 'Remove noindex from the X-Robots-Tag header in the server or CDN configuration.'),
  R('tech.sitemap_inclusion', 'technical', 'XML sitemap inclusion', A, 'medium', 'Listed in the XML sitemap', 'The page appears in the site’s sitemap.', 'Add the page to sitemap.xml (or the sitemap generator’s rules) so search engines discover it.'),
  R('tech.robots_txt', 'technical', 'Robots.txt crawl restrictions', A, 'critical', 'Not disallowed for Googlebot', 'robots.txt does not stop crawlers fetching the page.', 'Remove or narrow the Disallow rule that matches this path in robots.txt.'),
  R('tech.mobile_responsive', 'technical', 'Mobile responsiveness', A, 'high', 'viewport meta tag with width=device-width', 'The page tells mobile browsers how to scale it.', 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> to the head.'),
  R('tech.perf_mobile', 'technical', 'Mobile performance', A, 'medium', 'PageSpeed performance score ≥ 90', 'Lighthouse performance score on a mobile profile.', 'Reduce JavaScript, compress and size images, and defer non-critical resources; re-run PageSpeed to confirm.', { config: { good: 90, poor: 50 } }),
  R('tech.perf_desktop', 'technical', 'Desktop performance', A, 'low', 'PageSpeed performance score ≥ 90', 'Lighthouse performance score on a desktop profile.', 'Reduce render-blocking resources and large assets; re-run PageSpeed to confirm.', { config: { good: 90, poor: 50 } }),
  R('tech.lcp', 'technical', 'Largest Contentful Paint (LCP)', A, 'high', 'LCP ≤ 2.5 s', 'How quickly the main content becomes visible.', 'Optimise the hero image/heading: preload it, serve a smaller modern format, and cut render-blocking CSS/JS.', { config: { goodMs: 2500, poorMs: 4000 } }),
  R('tech.inp', 'technical', 'Interaction to Next Paint (INP)', A, 'high', 'INP ≤ 200 ms (field data)', 'How quickly the page responds to taps and clicks, from real visitors.', 'Break up long JavaScript tasks and reduce main-thread work so interactions respond within 200 ms.', { config: { goodMs: 200, poorMs: 500 } }),
  R('tech.cls', 'technical', 'Cumulative Layout Shift (CLS)', A, 'medium', 'CLS ≤ 0.1', 'How much the layout jumps while loading.', 'Give images, embeds and ads fixed dimensions and avoid inserting content above existing content.', { config: { good: 0.1, poor: 0.25 } }),
  R('tech.crawlability', 'technical', 'Crawlability', A, 'critical', 'Reachable (200) and not blocked by robots.txt', 'A crawler can fetch the page.', 'Resolve the status error or robots.txt block reported for this page.'),
  R('tech.indexability', 'technical', 'Indexability directives', A, 'critical', 'No noindex and canonical is self-referencing', 'Nothing tells search engines to leave the page out of the index.', 'Remove noindex directives and make sure the canonical points at this page.'),
  R('tech.redirects', 'technical', 'Redirect chains and loops', A, 'medium', 'No more than one redirect', 'The address reaches the page without a chain of hops.', 'Redirect straight to the final URL with one 301; update links to use the final URL.'),
  R('tech.broken_internal', 'technical', 'Broken internal links', A, 'high', 'No internal link returns 4xx/5xx', 'Links to other pages of the site work.', 'Fix or remove each broken internal link listed, or redirect the old address to a live one.'),
  R('tech.broken_external', 'technical', 'Broken external links', A, 'medium', 'No outbound link returns 404/410', 'Links to other websites work.', 'Replace or remove dead outbound links.'),
  R('tech.crawl_depth', 'technical', 'Crawl depth', A, 'low', 'Reachable within 3 clicks of the homepage', 'How many clicks from the homepage the page is.', 'Link the page from the navigation, hubs or the homepage so it is within three clicks.'),
  R('tech.js_content', 'technical', 'JavaScript-rendered content availability', A, 'high', 'Main content present in the server HTML', 'Search engines can read the content without running JavaScript.', 'Server-render or pre-render the page (SSR/SSG) so the main content and tags are in the initial HTML.'),
  R('tech.duplicate_urls', 'technical', 'Duplicate URL variants', A, 'medium', 'Trailing-slash variant redirects or shares the canonical', 'The same page is not reachable at several addresses.', '301-redirect the alternate form (with/without trailing slash) to one preferred URL and keep the canonical on it.'),
  R('tech.hreflang', 'technical', 'Hreflang implementation', A, 'low', 'Valid, absolute, self-referencing hreflang (only if used)', 'Language/region alternates are declared correctly.', 'Use valid language codes, absolute URLs, a self-reference, and return links from each alternate.'),
  R('tech.mixed_content', 'technical', 'Mixed content', A, 'high', 'No http:// resources on an https page', 'Secure pages load only secure resources.', 'Change every http:// resource URL to https://.'),
  R('tech.image_perf', 'technical', 'Image loading and performance', A, 'low', 'Images sized, lazy-loaded and in modern formats', 'Images are set up to load efficiently.', 'Add width/height, lazy-load below-the-fold images and use WebP/AVIF.'),

  // ── On-Page SEO (30) ────────────────────────────────────────────────────────────────────────
  R('on.unique_title', 'onpage', 'Unique SEO title', A, 'high', 'No other audited page shares the title', 'The title is different from every other page’s.', 'Write a distinct title that describes only this page.'),
  R('on.title_length', 'onpage', 'Title length', A, 'medium', '30–60 characters', 'The title fits in search results.', 'Rewrite the title to roughly 30–60 characters, with the main keyword near the start.', { config: { min: 30, max: 60, hardMin: 10, hardMax: 70 } }),
  R('on.meta_present', 'onpage', 'Meta description present', A, 'high', 'A meta description exists', 'The page has a description for search results.', 'Add a unique <meta name="description"> that summarises the page and invites the click.'),
  R('on.meta_length', 'onpage', 'Meta description length', A, 'medium', '70–160 characters', 'The description is neither too short nor cut off.', 'Rewrite the meta description to about 70–160 characters.', { config: { min: 70, max: 160, hardMin: 40, hardMax: 200 } }),
  R('on.single_h1', 'onpage', 'One clear primary H1', A, 'high', 'Exactly one non-empty H1', 'The page has a single main heading.', 'Use exactly one <h1> that states the page topic; demote the others to <h2>.'),
  R('on.h1_keyword', 'onpage', 'H1 keyword relevance', A, 'medium', 'H1 contains the primary keyword', 'The main heading reflects the target keyword.', 'Work the primary keyword naturally into the H1.'),
  R('on.h2_hierarchy', 'onpage', 'H2 hierarchy', A, 'low', 'Longer pages are divided with H2 sections', 'Content is broken up with sub-headings.', 'Add descriptive <h2> sections to long content.'),
  R('on.h3_hierarchy', 'onpage', 'H3 hierarchy', A, 'low', 'No skipped heading levels', 'Headings step down one level at a time.', 'Do not jump from H1 to H3, or H2 to H4; keep a logical outline.'),
  R('on.primary_keyword', 'onpage', 'Primary keyword targeting', A, 'medium', 'Primary keyword in title, H1 and description', 'The page is clearly aimed at one keyword.', 'Assign a primary keyword and use it in the title, H1 and meta description.'),
  R('on.secondary_keywords', 'onpage', 'Secondary keyword targeting', A, 'low', 'Secondary keywords appear in the content', 'Supporting phrases are covered.', 'Cover each secondary keyword naturally in headings or body text.'),
  R('on.keyword_placement', 'onpage', 'Keyword placement', A, 'medium', 'Keyword in title, H1, first 100 words and URL', 'The keyword sits in the places that matter most.', 'Place the primary keyword in the title, H1, opening paragraph and URL slug.'),
  R('on.cannibalization', 'onpage', 'Keyword cannibalization review', A, 'medium', 'No other page targets the same primary keyword', 'Two pages are not competing for one phrase.', 'Merge the pages, or give each its own distinct primary keyword.'),
  R('on.search_intent', 'onpage', 'Search intent alignment', M, 'medium', 'Content matches what searchers want', 'Does the page satisfy the intent behind its keyword?', 'Compare with the results that rank today and reshape the page to match the dominant intent.'),
  R('on.content_relevance', 'onpage', 'Content relevance', M, 'medium', 'Content stays on topic', 'Everything on the page supports its topic.', 'Cut or move off-topic sections.'),
  R('on.content_uniqueness', 'onpage', 'Content uniqueness', M, 'medium', 'Original, not copied', 'The text is not duplicated from elsewhere.', 'Rewrite copied passages and add original insight, data or examples.'),
  R('on.content_depth', 'onpage', 'Content depth and coverage', A, 'medium', 'Enough words for the page type', 'The page has substantial content for its purpose.', 'Expand the page with the questions, detail and examples a visitor needs.', { config: { minWords: 300, softMinWords: 150 } }),
  R('on.readability', 'onpage', 'Content readability', A, 'low', 'Flesch reading ease ≥ 50', 'The text is easy to read (English).', 'Shorten sentences and replace jargon with plain words.', { config: { good: 50, poor: 30 } }),
  R('on.url_keyword', 'onpage', 'URL keyword optimisation', A, 'low', 'Primary keyword appears in the URL', 'The address contains the target phrase.', 'Use the primary keyword in the slug (and set up a redirect if you change an existing URL).'),
  R('on.internal_linking', 'onpage', 'Internal linking', A, 'medium', 'At least 3 contextual internal links', 'The page links to related pages from its content.', 'Add contextual links from the body text to related pages.', { config: { good: 3 } }),
  R('on.external_linking', 'onpage', 'External linking', A, 'low', 'At least one relevant external reference', 'Editorial pages cite outside sources.', 'Link to authoritative sources that support the claims made.', { appliesTo: EDITORIAL }),
  R('on.anchor_text', 'onpage', 'Anchor text quality', A, 'low', 'Descriptive link text (no “click here”)', 'Link text says where the link goes.', 'Replace generic anchors (“click here”, “read more”) with descriptive text.'),
  R('on.cta_relevance', 'onpage', 'CTA relevance', M, 'low', 'CTAs match the page purpose', 'Calls to action fit what the visitor wants next.', 'Align each call to action with the page’s goal and the visitor’s stage.'),
  R('on.faq', 'onpage', 'FAQ content', A, 'low', 'An FAQ section where it helps', 'A recommendation, not a requirement.', 'Consider adding a short FAQ answering real customer questions.', { appliesTo: ['product', 'service', 'industry', 'feature', 'pricing', 'campaign', 'homepage'] }),
  R('on.eeat', 'onpage', 'E-E-A-T signals and trust information', M, 'medium', 'Authorship, company and proof are visible', 'Visitors and reviewers can see who stands behind the content.', 'Show the author, company details, credentials, reviews or case studies.'),
  R('on.freshness', 'onpage', 'Content freshness', A, 'low', 'Dated and updated within 18 months', 'Time-sensitive content is kept current.', 'Review and update the content, then change the modified date.', { appliesTo: ['blog', 'resource'], config: { maxAgeMonths: 18 } }),
  R('on.duplicate_content', 'onpage', 'Duplicate content review', A, 'high', 'Body text not identical to another audited page', 'The page is not a copy of another page.', 'Differentiate the pages, or canonicalise one to the other.'),
  R('on.semantic_coverage', 'onpage', 'Semantic topic coverage', M, 'low', 'Related subtopics are covered', 'The page covers the topics around its main subject.', 'Add the sub-topics and related questions top-ranking pages cover.'),
  R('on.heading_relevance', 'onpage', 'Heading relevance', M, 'low', 'Headings describe their sections', 'Headings are accurate and useful.', 'Rewrite vague headings so each says what its section contains.'),
  R('on.formatting', 'onpage', 'Content formatting', A, 'low', 'Short paragraphs, lists and sub-headings', 'The text is easy to scan.', 'Break long paragraphs, use bulleted lists and add sub-headings.', { config: { maxAvgParagraphWords: 90 } }),
  R('on.conversion_content', 'onpage', 'Conversion-focused page content', A, 'medium', 'A clear call to action', 'The page gives visitors a next step.', 'Add a prominent, specific call to action (demo, trial, contact).', { appliesTo: CONVERSION }),

  // ── HTML & Metadata (15) ────────────────────────────────────────────────────────────────────
  R('html.title_exists', 'html', 'Title tag exists', A, 'high', 'Exactly one non-empty <title>', 'The document has a title.', 'Add a single, descriptive <title> in the head.'),
  R('html.title_unique', 'html', 'Title tag is unique across the site', A, 'high', 'Unique among audited pages', 'See “Unique SEO title”.', 'Write a distinct title for this page.', { aliasOf: 'on.unique_title' }),
  R('html.meta_exists', 'html', 'Meta description exists', A, 'high', 'A meta description exists', 'See “Meta description present”.', 'Add a unique meta description.', { aliasOf: 'on.meta_present' }),
  R('html.meta_unique', 'html', 'Meta description is unique across the site', A, 'medium', 'Unique among audited pages', 'No other page uses the same description.', 'Write a distinct description for this page.'),
  R('html.canonical_valid', 'html', 'Canonical tag exists and is valid', A, 'high', 'One absolute self-referencing canonical', 'See “Canonical URL”.', 'Add a valid canonical tag.', { aliasOf: 'tech.canonical' }),
  R('html.robots_directives', 'html', 'Robots meta directives are appropriate', A, 'critical', 'No noindex on a page meant to rank', 'See “Robots meta tag”.', 'Remove noindex from pages that should rank.', { aliasOf: 'tech.robots_meta' }),
  R('html.viewport', 'html', 'Viewport meta tag exists', A, 'high', 'width=device-width', 'See “Mobile responsiveness”.', 'Add the viewport meta tag.', { aliasOf: 'tech.mobile_responsive' }),
  R('html.lang', 'html', 'HTML lang attribute is present and appropriate', A, 'medium', 'A valid lang on <html>', 'The page declares its language.', 'Set <html lang="en"> (or the correct language code).'),
  R('html.h1_exists', 'html', 'H1 exists', A, 'high', 'Exactly one H1', 'See “One clear primary H1”.', 'Add a single H1.', { aliasOf: 'on.single_h1' }),
  R('html.heading_hierarchy', 'html', 'Heading hierarchy is logical', A, 'low', 'No skipped levels', 'See “H3 hierarchy”.', 'Keep headings in order.', { aliasOf: 'on.h3_hierarchy' }),
  R('html.img_alt', 'html', 'Images have appropriate alt attributes', A, 'medium', 'Every informative image has alt text', 'Images describe themselves to search engines and screen readers.', 'Add concise, descriptive alt text to each informative image (alt="" for decorative ones).'),
  R('html.anchor_href', 'html', 'Anchor elements have valid href values', A, 'medium', 'No empty, "#" or javascript: links', 'Links point somewhere real.', 'Give every <a> a real href, or use a <button> for actions.'),
  R('html.semantic', 'html', 'Semantic HTML elements are used appropriately', A, 'low', 'main, nav, header and footer present', 'Landmarks help crawlers and assistive tech.', 'Wrap content in <main>, and use <header>, <nav> and <footer>.'),
  R('html.open_graph', 'html', 'Open Graph title, description and image', A, 'medium', 'og:title, og:description and og:image', 'Links shared on social networks show a proper card.', 'Add og:title, og:description and og:image (1200×630) meta tags.'),
  R('html.twitter_card', 'html', 'Twitter/X card metadata', A, 'low', 'twitter:card set', 'Links shared on X show a proper card.', 'Add <meta name="twitter:card" content="summary_large_image"> and title/description/image.'),

  // ── Content & Keywords (12) ─────────────────────────────────────────────────────────────────
  R('content.primary_keyword_assigned', 'content', 'Primary keyword assigned to page', A, 'medium', 'A primary keyword is set on this page', 'Keyword-based checks need a target phrase.', 'Set the primary keyword in the page’s SEO settings.'),
  R('content.secondary_assigned', 'content', 'Secondary keywords assigned', A, 'low', 'At least one secondary keyword', 'Supporting phrases are recorded.', 'Add 2–5 secondary keywords in the page’s SEO settings.'),
  R('content.keyword_mapping', 'content', 'Keyword mapping is not conflicting', A, 'medium', 'No other page has the same primary keyword', 'See “Keyword cannibalization review”.', 'Give each page its own primary keyword.', { aliasOf: 'on.cannibalization' }),
  R('content.primary_topic', 'content', 'Primary topic is clear', M, 'medium', 'A reader knows the topic in seconds', 'The subject of the page is obvious.', 'Make the first screen state the topic and who it is for.'),
  R('content.intro_intent', 'content', 'Introductory content addresses page intent', M, 'medium', 'The opening answers the searcher’s question', 'The first paragraph delivers what was promised.', 'Rewrite the opening to answer the main question straight away.'),
  R('content.main_useful', 'content', 'Main content is useful and relevant', M, 'medium', 'Content solves the visitor’s problem', 'The body is helpful, accurate and complete.', 'Add the missing detail, examples and next steps.'),
  R('content.topics_covered', 'content', 'Important topics and subtopics are covered', M, 'low', 'No obvious gaps', 'Nothing important is missing.', 'List what competitors cover and fill the gaps.'),
  R('content.original', 'content', 'Content is original or appropriately attributed', M, 'medium', 'Original or credited', 'Borrowed material is credited.', 'Attribute quotations and sources; rewrite copied text.'),
  R('content.readable_structured', 'content', 'Content is readable and structured', A, 'low', 'Sub-headings and readable text', 'The page is organised and easy to read.', 'Add sub-headings and shorten sentences.'),
  R('content.trust_info', 'content', 'Trust, author, company or expertise information is present', A, 'low', 'Author or organisation details visible', 'Visitors can see who is behind the page.', 'Add an author byline, company details or credentials.', { appliesTo: [...EDITORIAL, 'product', 'service', 'company', 'homepage'] }),
  R('content.current', 'content', 'Content is current where freshness matters', A, 'low', 'Updated within 18 months', 'See “Content freshness”.', 'Review and update the content.', { aliasOf: 'on.freshness', appliesTo: ['blog', 'resource'] }),
  R('content.cta_messaging', 'content', 'CTA and conversion messaging match the page purpose', M, 'low', 'CTA matches purpose', 'See “CTA relevance”.', 'Align the call to action with the page goal.', { aliasOf: 'on.cta_relevance' }),

  // ── Images & Media (10) ─────────────────────────────────────────────────────────────────────
  R('img.load', 'images', 'Images load successfully', A, 'high', 'No image returns an error', 'Every image file can be fetched.', 'Fix or remove each broken image URL listed.'),
  R('img.alt', 'images', 'Informative images have meaningful alt text', A, 'medium', 'Alt text on every informative image', 'See “Images have appropriate alt attributes”.', 'Add descriptive alt text.', { aliasOf: 'html.img_alt' }),
  R('img.decorative_alt', 'images', 'Decorative images use appropriate empty alt text', A, 'low', 'alt="" on decorative images', 'Purely decorative images are hidden from screen readers.', 'Use alt="" (or CSS backgrounds) for decorative images.'),
  R('img.filenames', 'images', 'Image filenames are descriptive where practical', A, 'low', 'No IMG_1234-style names', 'File names hint at what the image shows.', 'Rename files like IMG_4821.jpg to descriptive, hyphenated names.'),
  R('img.formats', 'images', 'Images use suitable formats', A, 'low', 'WebP/AVIF/SVG where possible', 'Modern formats are smaller.', 'Convert photographs to WebP or AVIF.'),
  R('img.dimensions', 'images', 'Image dimensions are appropriate', A, 'low', 'width and height attributes present', 'Browsers can reserve space for the image.', 'Add width and height attributes matching the image’s ratio.'),
  R('img.oversized', 'images', 'Images are not unnecessarily oversized', A, 'medium', 'Each image under 300 KB', 'Large files slow the page.', 'Compress and resize images to the size they are shown at.', { config: { maxKb: 300 } }),
  R('img.lazy_below_fold', 'images', 'Below-the-fold images use lazy loading', A, 'low', 'loading="lazy" after the first screen', 'Later images load only when needed.', 'Add loading="lazy" to images that are not visible on first load.'),
  R('img.no_lazy_hero', 'images', 'Critical above-the-fold images are not lazy-loaded', A, 'medium', 'First image eager (and high priority)', 'The main image is not delayed.', 'Remove loading="lazy" from the hero image and add fetchpriority="high".'),
  R('img.layout_shift', 'images', 'Media does not cause avoidable layout shifts', A, 'medium', 'Images reserve their space', 'Pictures do not push content around as they load.', 'Set width/height (or CSS aspect-ratio) on every image and embed.', { aliasOf: 'img.dimensions' }),

  // ── Internal & External Links (10) ──────────────────────────────────────────────────────────
  R('link.internal_resolve', 'links', 'Internal links resolve successfully', A, 'high', 'No internal link errors', 'See “Broken internal links”.', 'Fix broken internal links.', { aliasOf: 'tech.broken_internal' }),
  R('link.external_resolve', 'links', 'External links resolve successfully where checkable', A, 'medium', 'No dead outbound links', 'See “Broken external links”.', 'Replace dead outbound links.', { aliasOf: 'tech.broken_external' }),
  R('link.contextual_internal', 'links', 'Important pages have contextual internal links', A, 'medium', 'At least 3 contextual internal links', 'See “Internal linking”.', 'Add contextual internal links.', { aliasOf: 'on.internal_linking' }),
  R('link.anchor_text', 'links', 'Anchor text describes the destination', A, 'low', 'Descriptive link text', 'See “Anchor text quality”.', 'Use descriptive anchors.', { aliasOf: 'on.anchor_text' }),
  R('link.valid_href', 'links', 'No unintended empty or invalid href values', A, 'medium', 'No empty / # / javascript: hrefs', 'See “Anchor elements have valid href values”.', 'Give every link a real href.', { aliasOf: 'html.anchor_href' }),
  R('link.redirects', 'links', 'No unintended redirect chains', A, 'low', 'Links point at final URLs', 'Internal links do not bounce through redirects.', 'Update each link to the final URL it redirects to.'),
  R('link.orphan', 'links', 'Important pages are not orphaned', A, 'medium', 'Linked from other pages', 'Pages with no internal links in are hard to find.', 'Link the page from relevant pages and the navigation.'),
  R('link.nav_accessible', 'links', 'Navigation links are accessible', A, 'low', 'Every nav link has a readable name', 'Menu links have text or an accessible label.', 'Give icon-only links an aria-label or visible text.'),
  R('link.outbound_relevant', 'links', 'Outbound links are contextually relevant', M, 'low', 'Outbound links add value', 'External links are relevant and trustworthy.', 'Remove irrelevant or low-quality outbound links.'),
  R('link.rel_security', 'links', 'Links opening in a new tab use appropriate security attributes', A, 'low', 'rel="noopener" on target=_blank', 'New-tab links cannot control the opener.', 'Add rel="noopener noreferrer" to links with target="_blank".'),

  // ── Structured Data & Schema (8) ────────────────────────────────────────────────────────────
  R('schema.detected', 'schema', 'Structured data is detected where expected', A, 'medium', 'JSON-LD present on this page type', 'The page carries structured data.', 'Add JSON-LD describing the page (Article, Organization, Product, …).'),
  R('schema.json_valid', 'schema', 'JSON-LD parses correctly', A, 'high', 'Valid JSON', 'Every JSON-LD block is well-formed.', 'Fix the JSON syntax error reported.'),
  R('schema.type_matches', 'schema', 'Schema type matches page purpose', A, 'medium', 'A type that fits the page', 'The declared type describes the page.', 'Use the schema type that matches the page (e.g. Article for posts).'),
  R('schema.required_props', 'schema', 'Required properties for the selected type are present', A, 'medium', 'All required properties', 'Mandatory fields for the type are filled.', 'Add the missing properties listed.'),
  R('schema.values_match', 'schema', 'Property values match visible page content', A, 'medium', 'Headline/name match the page', 'Markup agrees with what visitors see.', 'Make the schema headline/name match the visible H1 or title.'),
  R('schema.breadcrumb', 'schema', 'Breadcrumb schema is correct where applicable', A, 'low', 'Valid BreadcrumbList (if breadcrumbs exist)', 'Breadcrumb markup is complete.', 'Give each BreadcrumbList item a position, name and item URL.'),
  R('schema.organization', 'schema', 'Organization schema is correct where applicable', A, 'low', 'Organization with name and url (homepage)', 'The organisation is described.', 'Add Organization JSON-LD with name, url and logo on the homepage.', { appliesTo: ['homepage', 'company'] }),
  R('schema.appropriate', 'schema', 'Schema is used only when appropriate', A, 'medium', 'No FAQ/Product/etc. markup without matching visible content', 'Markup is truthful and compliant with search-engine guidelines.', 'Remove schema types that do not match visible content (this does not imply rich-result eligibility).'),
];

export const RULE_BY_KEY = new Map(RULE_CATALOG.map((r) => [r.key, r]));
