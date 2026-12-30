import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedIp, validateUrl } from '../src/services/seo/ssrf';
import { parseRobots, robotsAllows } from '../src/services/seo/robots';
import { parseHtml, fleschReadingEase, sameUrl } from '../src/services/seo/parse';
import { computeScore } from '../src/services/seo/scoring';
import { computeNextRun, sanitizeSchedule, isValidTimezone } from '../src/services/seo/schedule';
import { canTransition, ISSUE_TRANSITIONS, ISSUE_STATUSES, SEVERITY_WEIGHT } from '../src/services/seo/constants';
import { RULE_CATALOG, RULE_BY_KEY } from '../src/services/seo/ruleCatalog';
import { EVALUATORS } from '../src/services/seo/evaluators';
import { evaluateRules, pickProbeTargets, boundEvidence, MAX_EVIDENCE_BYTES } from '../src/services/seo/auditEngine';
import { sanitizeStaticPages } from '../src/services/seo/pages';
import { sanitizeSettingsUpdate, resolveBaseUrl, auditHosts } from '../src/services/seo/settings';
import { toCsv, csvCell } from '../src/services/seo/reports';
import { parsePsiResponse, runPageSpeed, resetPagespeedPause, pagespeedPausedUntil, friendlyPagespeedError } from '../src/services/seo/pagespeed';
import { mock } from 'node:test';
import { parseSitemapXml, sitemapKey } from '../src/services/seo/sitemap';
import { detectPageType } from '../src/services/seo/pageTypes';
import mongoose from 'mongoose';
import '../src/models/SeoPage'; import '../src/models/SeoAuditRun'; import '../src/models/SeoIssue'; import '../src/models/SeoChecklistTemplate'; import '../src/models/SeoChecklistRule'; import '../src/models/SeoAuditJob'; import '../src/models/SeoAuditSchedule';

// ── the catalogue ─────────────────────────────────────────────────────────────────────────────
describe('rule catalogue', () => {
  test('has the 110 checks of the spec, split 25/30/15/12/10/10/8', () => {
    const by: Record<string, number> = {};
    for (const r of RULE_CATALOG) by[r.category] = (by[r.category] || 0) + 1;
    assert.equal(RULE_CATALOG.length, 110);
    assert.deepEqual(by, { technical: 25, onpage: 30, html: 15, content: 12, images: 10, links: 10, schema: 8 });
  });
  test('keys are unique, aliases point at a real primary rule, and no alias chains', () => {
    assert.equal(new Set(RULE_CATALOG.map((r) => r.key)).size, RULE_CATALOG.length);
    for (const r of RULE_CATALOG.filter((x) => x.aliasOf)) {
      const p = RULE_BY_KEY.get(r.aliasOf!);
      assert.ok(p, `${r.key} -> ${r.aliasOf}`);
      assert.ok(!p!.aliasOf, `${r.key} chains through ${p!.key}`);
    }
  });
  test('every automated rule can be decided: it has an evaluator, or aliases one', () => {
    for (const r of RULE_CATALOG) {
      const target = RULE_BY_KEY.get(r.aliasOf || r.key)!;
      if (target.method === 'automated') assert.ok(EVALUATORS[target.key], `${r.key} has no evaluator`);
    }
  });
  test('manual rules never have an evaluator that could pretend to decide them', () => {
    for (const r of RULE_CATALOG.filter((x) => x.method === 'manual')) assert.equal(EVALUATORS[r.key], undefined, r.key);
  });
});

// ── SSRF ──────────────────────────────────────────────────────────────────────────────────────
describe('ssrf guard', () => {
  test('blocks private, loopback, link-local and metadata addresses (v4 and v6)', () => {
    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.9.9', '192.168.1.20', '169.254.169.254', '0.0.0.0', '100.64.1.1', '224.0.0.1', '::1', '::', 'fe80::1', 'fc00::5', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:10.1.1.1', '64:ff9b::7f00:1']) {
      assert.equal(isBlockedIp(ip), true, ip);
    }
  });
  test('allows ordinary public addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isBlockedIp(ip), false, ip);
  });
  test('rejects what is not an IP at all', () => assert.equal(isBlockedIp('not-an-ip'), true));
  test('validateUrl refuses odd schemes, credentials, odd ports and internal names', () => {
    for (const u of ['ftp://example.com/', 'file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@example.com/', 'https://example.com:8443/', 'http://localhost/', 'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/', 'http://printer.local/', 'not a url']) {
      assert.equal(validateUrl(u).ok, false, u);
    }
  });
  test('validateUrl enforces the audited-host allow-list on every URL it is given', () => {
    assert.equal(validateUrl('https://example.com/a', { allowedHosts: ['example.com'] }).ok, true);
    assert.equal(validateUrl('https://evil.com/a', { allowedHosts: ['example.com'] }).ok, false);
    assert.equal(validateUrl('https://sub.example.com/a', { allowedHosts: ['example.com'] }).ok, false);
    assert.equal(validateUrl('https://EXAMPLE.com/a', { allowedHosts: ['example.com'] }).ok, true);
  });
  test('private hosts are only reachable in development with the explicit switch — never in production', () => {
    const prevEnv = process.env.NODE_ENV; const prevFlag = process.env.SEO_AUDIT_ALLOW_PRIVATE_HOSTS;
    try {
      process.env.SEO_AUDIT_ALLOW_PRIVATE_HOSTS = 'true';
      process.env.NODE_ENV = 'development';
      assert.equal(validateUrl('http://localhost:5173/x').ok, true);
      process.env.NODE_ENV = 'production';
      assert.equal(validateUrl('http://localhost:5173/x').ok, false);
    } finally { process.env.NODE_ENV = prevEnv; if (prevFlag === undefined) delete process.env.SEO_AUDIT_ALLOW_PRIVATE_HOSTS; else process.env.SEO_AUDIT_ALLOW_PRIVATE_HOSTS = prevFlag; }
  });
});

// ── robots.txt, sitemap ───────────────────────────────────────────────────────────────────────
describe('robots.txt', () => {
  const robots = parseRobots(`
    User-agent: *
    Disallow: /admin
    Disallow: /private/
    Allow: /private/public
    Disallow: /*.pdf$
    Sitemap: https://x.com/sitemap.xml

    User-agent: BadBot
    Disallow: /
  `);
  test('longest match wins and allow beats disallow on a tie', () => {
    assert.equal(robotsAllows(robots, '/admin/users').allowed, false);
    assert.equal(robotsAllows(robots, '/private/secret').allowed, false);
    assert.equal(robotsAllows(robots, '/private/public/page').allowed, true);
    assert.equal(robotsAllows(robots, '/blog').allowed, true);
  });
  test('supports * and $ patterns and per-agent groups', () => {
    assert.equal(robotsAllows(robots, '/files/a.pdf').allowed, false);
    assert.equal(robotsAllows(robots, '/files/a.pdf?x=1').allowed, true);
    assert.equal(robotsAllows(robots, '/anything', 'badbot').allowed, false);
    assert.equal(robotsAllows(robots, '/anything', 'googlebot').allowed, true);
  });
  test('reads sitemap lines; an empty Disallow allows everything', () => {
    assert.deepEqual(robots.sitemaps, ['https://x.com/sitemap.xml']);
    assert.equal(robotsAllows(parseRobots('User-agent: *\nDisallow:'), '/x').allowed, true);
  });
});

describe('sitemap', () => {
  test('parses urlsets and indexes; keys ignore www, trailing slash and case of host', () => {
    assert.deepEqual(parseSitemapXml('<urlset><url><loc>https://x.com/a</loc></url><url><loc>https://x.com/b/</loc></url></urlset>').urls, ['https://x.com/a', 'https://x.com/b/']);
    assert.deepEqual(parseSitemapXml('<sitemapindex><sitemap><loc>https://x.com/s1.xml</loc></sitemap></sitemapindex>').children, ['https://x.com/s1.xml']);
    assert.equal(sitemapKey('https://WWW.x.com/b/'), sitemapKey('https://x.com/b'));
  });
});

// ── parsing ───────────────────────────────────────────────────────────────────────────────────
const GOOD = `<!doctype html><html lang="en"><head>
<title>Field sales CRM software for teams that visit customers</title>
<meta name="description" content="Field sales CRM that tracks visits, routes and follow-ups for teams on the road, with live location and offline notes.">
<link rel="canonical" href="https://x.com/industries/field-sales"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta property="og:title" content="Field sales CRM"><meta property="og:description" content="d"><meta property="og:image" content="https://x.com/i.png">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"Field sales CRM"}</script>
</head><body><header><nav><a href="/">Home</a><a href="/pricing">Pricing</a></nav></header><main>
<h1>Field sales CRM</h1><h2>Plan routes</h2><p>${'Field sales teams plan visits and log every call. '.repeat(40)}</p>
<h2>Follow up</h2><p>${'Reps close more when follow ups are never missed. '.repeat(20)}</p>
<a href="/pricing">See pricing</a> <a href="/demo">Book a demo</a> <a href="/products/crm">our CRM product</a>
<img src="/img/route-map.webp" alt="Route map" width="800" height="400">
</main><footer>f</footer></body></html>`;

describe('parseHtml', () => {
  const s = parseHtml(GOOD, 'https://x.com/industries/field-sales');
  test('reads metadata, headings, links, images and JSON-LD', () => {
    assert.equal(s.title.startsWith('Field sales CRM software'), true);
    assert.equal(s.lang, 'en');
    assert.equal(s.canonicals[0], 'https://x.com/industries/field-sales');
    assert.deepEqual(s.h1s, ['Field sales CRM']);
    assert.equal(s.headings.filter((h) => h.level === 2).length, 2);
    assert.equal(s.links.filter((l) => l.internal).length, 5);
    assert.equal(s.links.find((l) => l.text === 'Pricing')!.inNav, true);
    assert.equal(s.images[0].alt, 'Route map');
    assert.deepEqual(s.jsonLd[0].types, ['WebPage']);
    assert.equal(s.semantic.main, 1);
  });
  test('content text excludes navigation and counts words', () => {
    assert.ok(s.wordCount > 300);
    assert.ok(!s.contentText.includes('Pricing Home'));
    assert.equal(s.spaShell, false);
  });
  test('recognises an empty JavaScript shell', () => {
    const shell = parseHtml('<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/assets/index.js"></script></body></html>', 'https://x.com/');
    assert.equal(shell.spaShell, true);
    assert.equal(shell.wordCount, 0);
  });
  test('reports invalid JSON-LD instead of throwing', () => {
    const p = parseHtml('<html><head><script type="application/ld+json">{bad json</script></head><body></body></html>', 'https://x.com/');
    assert.ok(p.jsonLd[0].error);
  });
  test('finds mixed content only on https pages', () => {
    const html = '<html><body><img src="http://cdn.x.com/a.png"></body></html>';
    assert.equal(parseHtml(html, 'https://x.com/').mixedContent.length, 1);
    assert.equal(parseHtml(html, 'http://x.com/').mixedContent.length, 0);
  });
  test('sameUrl ignores www, trailing slash; flags a different path', () => {
    assert.equal(sameUrl('https://www.x.com/a/', 'https://x.com/a'), true);
    assert.equal(sameUrl('https://x.com/a', 'https://x.com/b'), false);
  });
  test('readability needs enough text and ranks plain text above dense text', () => {
    assert.equal(fleschReadingEase('Too short.'), null);
    const plain = 'We help teams work. It is easy to use. You can start in a day. Our team is here to help you. '.repeat(12);
    const dense = 'Notwithstanding organisational heterogeneity, interdepartmental synchronisation necessitates comprehensive operationalisation methodologies. '.repeat(12);
    assert.ok(fleschReadingEase(plain)! > fleschReadingEase(dense)!);
  });
});

// ── scoring ───────────────────────────────────────────────────────────────────────────────────
describe('scoring', () => {
  test('weights pass fully, warnings at half credit, fail at zero', () => {
    const s = computeScore([
      { status: 'pass', weight: 4 }, { status: 'fail', weight: 4 }, { status: 'warning', weight: 2 }, { status: 'pass', weight: 2 },
    ]);
    assert.equal(s.evaluatedWeight, 12);
    assert.equal(s.passedWeight, 7); // 4 + 1 + 2
    assert.equal(s.score, 58);
    assert.deepEqual([s.passed, s.failed, s.warnings], [2, 1, 1]);
  });
  test('N/A, not checked and manual review never count as a pass, and do not lower the score', () => {
    const a = computeScore([{ status: 'pass', weight: 5 }]);
    const b = computeScore([{ status: 'pass', weight: 5 }, { status: 'not_applicable', weight: 5 }, { status: 'not_checked', weight: 5 }, { status: 'manual_review', weight: 5 }]);
    assert.equal(a.score, 100);
    assert.equal(b.score, 100);
    assert.deepEqual([b.notApplicable, b.notChecked, b.manualReviews, b.evaluated], [1, 1, 1, 1]);
  });
  test('rows that repeat another check count in the tallies but not in the score', () => {
    const s = computeScore([{ status: 'fail', weight: 4 }, { status: 'fail', weight: 4, aliasOf: 'x' }, { status: 'pass', weight: 4 }]);
    assert.equal(s.failed, 2);
    assert.equal(s.evaluated, 2);
    assert.equal(s.score, 50);
  });
  test('no evaluated checks means no score (null), never zero or 100', () => {
    assert.equal(computeScore([{ status: 'not_checked', weight: 5 }]).score, null);
    assert.equal(computeScore([]).score, null);
  });
  test('uses the spec weights 5/4/2/1', () => assert.deepEqual(SEVERITY_WEIGHT, { critical: 5, high: 4, medium: 2, low: 1 }));
});

// ── workflow ──────────────────────────────────────────────────────────────────────────────────
describe('issue workflow', () => {
  test('follows Open → Assigned → In progress → Ready for review → Verified', () => {
    assert.equal(canTransition('open', 'assigned', 'reviewer'), true);
    assert.equal(canTransition('assigned', 'in_progress', 'developer'), true);
    assert.equal(canTransition('in_progress', 'ready_for_review', 'developer'), true);
    assert.equal(canTransition('ready_for_review', 'verified', 'reviewer'), true);
  });
  test('a developer can never verify, reject, assign, close or reopen', () => {
    for (const from of ISSUE_STATUSES) for (const to of ['verified', 'rejected', 'assigned', 'wont_fix', 'reopened'] as const) {
      if (to === 'assigned' && false) continue;
      assert.equal(canTransition(from, to, 'developer'), false, `${from} -> ${to}`);
    }
  });
  test('verified and closed issues can only leave by being reopened, by a reviewer', () => {
    assert.deepEqual(ISSUE_TRANSITIONS.verified.map((t) => t.to), ['reopened']);
    assert.deepEqual(ISSUE_TRANSITIONS.wont_fix.map((t) => t.to), ['reopened']);
    assert.equal(canTransition('verified', 'in_progress', 'reviewer'), false);
  });
  test('every status has transitions defined', () => { for (const s of ISSUE_STATUSES) assert.ok(ISSUE_TRANSITIONS[s]); });
});

// ── schedules ─────────────────────────────────────────────────────────────────────────────────
describe('schedule maths', () => {
  const mondayKolkata = { frequency: 'weekly' as const, dayOfWeek: 1, dayOfMonth: 1, intervalDays: 7, hour: 2, timezone: 'Asia/Kolkata' };
  test('weekly lands on the chosen weekday and hour in the schedule\'s own timezone, strictly in the future', () => {
    const from = new Date('2026-11-28T10:00:00Z'); // a Saturday
    const next = computeNextRun(mondayKolkata, from);
    assert.equal(next.toISOString(), '2026-11-29T20:30:00.000Z'); // Mon 30 Nov 02:00 IST = Sun 29 Nov 20:30 UTC
    assert.ok(next > from);
  });
  test('if this week\'s slot has passed it moves to next week', () => {
    const from = new Date('2026-11-29T21:00:00Z');
    assert.equal(computeNextRun(mondayKolkata, from).toISOString(), '2026-12-06T20:30:00.000Z');
  });
  test('monthly uses the day of month, rolling to next month when passed', () => {
    const s = { ...mondayKolkata, frequency: 'monthly' as const, dayOfMonth: 15, hour: 9, timezone: 'UTC' };
    assert.equal(computeNextRun(s, new Date('2026-11-10T00:00:00Z')).toISOString(), '2026-11-15T09:00:00.000Z');
    assert.equal(computeNextRun(s, new Date('2026-11-20T00:00:00Z')).toISOString(), '2026-12-15T09:00:00.000Z');
  });
  test('custom runs every N days at the hour', () => {
    const s = { ...mondayKolkata, frequency: 'custom' as const, intervalDays: 3, hour: 6, timezone: 'UTC' };
    assert.equal(computeNextRun(s, new Date('2026-11-28T08:00:00Z')).toISOString(), '2026-12-01T06:00:00.000Z');
  });
  test('an unknown timezone falls back to UTC instead of crashing', () => {
    assert.ok(computeNextRun({ ...mondayKolkata, timezone: 'Mars/Phobos' }, new Date('2026-11-28T00:00:00Z')) instanceof Date);
    assert.equal(isValidTimezone('Mars/Phobos'), false);
  });
  test('payload validation rejects bad frequency, hour and timezone', () => {
    const ok = { name: 'Weekly', frequency: 'weekly', scope: 'all', hour: 3, timezone: 'UTC' };
    assert.ok('value' in sanitizeSchedule(ok));
    for (const bad of [{ ...ok, name: '' }, { ...ok, frequency: 'daily' }, { ...ok, hour: 25 }, { ...ok, timezone: 'Nope/Nope' }, { ...ok, scope: 'category' }, { ...ok, scope: 'pages', pageIds: [] }]) {
      assert.ok('error' in sanitizeSchedule(bad), JSON.stringify(bad));
    }
  });
});

// ── input sanitising ──────────────────────────────────────────────────────────────────────────
describe('input sanitising', () => {
  test('static page sync keeps real paths and drops patterns, traversal and junk', () => {
    const { pages, rejected } = sanitizeStaticPages([
      { path: '/pricing', title: 'Pricing', category: 'Conversion' }, { path: '/blog/:slug', title: 'x' }, { path: '/a/../b', title: 'x' },
      { path: 'pricing', title: 'x' }, { path: '/ok?x=1', title: 'x' }, { path: '/x', title: '' }, { path: '/pricing', title: 'dup' }, { path: '/p', title: 'P', kind: 'pattern' },
    ]);
    assert.deepEqual(pages.map((p) => p.path), ['/pricing']);
    assert.equal(rejected.length, 6);
  });
  test('settings updates are clamped, typed and cannot smuggle credentials or bad hosts', () => {
    const r = sanitizeSettingsUpdate({ concurrency: 99, requestTimeoutMs: 1, checkExternalLinks: 0, allowedHosts: ['A.com', 'a.com', 'b.org'], recurrenceMode: 'reopen' }) as any;
    assert.equal(r.set.concurrency, 5);
    assert.equal(r.set.requestTimeoutMs, 3000);
    assert.equal(r.set.checkExternalLinks, false);
    assert.deepEqual(r.set.allowedHosts, ['a.com', 'b.org']);
    assert.ok('error' in sanitizeSettingsUpdate({ baseUrl: 'https://user:pw@x.com' }));
    assert.ok('error' in sanitizeSettingsUpdate({ allowedHosts: ['bad host/../'] }));
    assert.ok('error' in sanitizeSettingsUpdate({ recurrenceMode: 'bogus' }));
    assert.ok('error' in sanitizeSettingsUpdate({ nothing: 1 }));
  });
  test('the audited hosts include www and the bare domain of the website address', () => {
    const s: any = { baseUrl: 'https://cubigent.com/', allowedHosts: ['cdn.cubigent.com'] };
    assert.equal(resolveBaseUrl(s), 'https://cubigent.com');
    assert.deepEqual(auditHosts(s).sort(), ['cdn.cubigent.com', 'cubigent.com', 'www.cubigent.com']);
  });
  test('csv cells neutralise spreadsheet formulas and escape quotes', () => {
    assert.equal(csvCell('=SUM(A1)'), `"'=SUM(A1)"`);
    assert.equal(csvCell('+1'), `"'+1"`);
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(toCsv([['a', undefined, null, new Date('2026-01-02T00:00:00Z')]]), '"a","","","2026-01-02T00:00:00.000Z"');
  });
  test('page type is detected from the path and source', () => {
    assert.equal(detectPageType('/'), 'homepage'); assert.equal(detectPageType('/pricing'), 'pricing');
    assert.equal(detectPageType('/industries/real-estate'), 'industry'); assert.equal(detectPageType('/legal/privacy-policy'), 'legal');
    assert.equal(detectPageType('/blog/x', 'blog'), 'blog'); assert.equal(detectPageType('/glossary/x', 'glossary'), 'glossary');
    assert.equal(detectPageType('/blog'), 'category'); assert.equal(detectPageType('/zzz'), 'custom');
  });
});

describe('PageSpeed response parsing', () => {
  test('reads lab and field data separately and invents nothing that is missing', () => {
    const r = parsePsiResponse('mobile', {
      lighthouseResult: { categories: { performance: { score: 0.87 } }, audits: { 'largest-contentful-paint': { numericValue: 2300 }, 'cumulative-layout-shift': { numericValue: 0.04 } }, lighthouseVersion: '12.0' },
      loadingExperience: { overall_category: 'FAST', metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2100 }, CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5 } } },
    });
    assert.equal(r.score, 87); assert.equal(r.lab.lcpMs, 2300); assert.equal(r.field.lcpMs, 2100); assert.equal(r.field.cls, 0.05);
    assert.equal(r.field.inpMs, undefined); assert.equal(r.lab.tbtMs, undefined);
    assert.equal(parsePsiResponse('desktop', {}).ok, false);
  });
});

// ── evaluators on whole pages ─────────────────────────────────────────────────────────────────
const rules: any[] = RULE_CATALOG.map((r, i) => ({
  _id: `r${i}`, ruleKey: r.key, name: r.name, category: r.category, description: r.description, checkMethod: r.method, severity: r.severity, weight: SEVERITY_WEIGHT[r.severity],
  applicabilityConditions: r.appliesTo || [], evaluationConfiguration: r.config || {}, expectedValue: r.expected, recommendedFixTemplate: r.fix, aliasOf: r.aliasOf || null, isEnabled: true, isCustom: false, version: 1,
}));

function audit(html: string, over: Record<string, any> = {}, status = 200, pageType: any = 'industry') {
  const url = over.url || 'https://x.com/industries/field-sales';
  const snap = status === 200 ? parseHtml(html, url) : null;
  const ctx: any = {
    page: { path: '/industries/field-sales', title: 'Field sales', pageType, source: 'static', targetKeyword: over.keyword, secondaryKeywords: over.secondary || [] },
    url, pageUrl: url, fetch: { ok: true, status, headers: over.headers || {}, body: html, bytes: html.length, truncated: false, finalUrl: url, redirects: over.redirects || [], timeMs: 20, contentType: 'text/html' },
    snap, rawSnap: null, jsDependent: !!snap?.spaShell, modeUsed: 'html',
    robots: over.robots || { checked: true, status: 404 }, sitemap: over.sitemap ?? null, psi: over.psi || {},
    site: over.site || { compared: 0, titles: new Map(), descriptions: new Map(), bodies: new Map(), keywords: new Map() },
    internalLinks: over.internalLinks ?? [], externalLinks: over.externalLinks ?? [], images: over.images ?? [], variant: over.variant || { checked: false }, now: new Date('2026-11-28T00:00:00Z'),
  };
  const out = evaluateRules({ rules, ctx, html, templateVersion: 1, runId: 'run' as any, pageId: 'page' as any, evaluationMethod: 'html' });
  const by = new Map(out.map((r: any) => [r.ruleKey, r]));
  return { out, get: (k: string) => by.get(k) as any, score: computeScore(out as any) };
}

describe('evaluators: a well-built page', () => {
  const a = audit(GOOD, { keyword: 'field sales crm' });
  test('passes the head, heading and structure basics', () => {
    for (const k of ['html.title_exists', 'on.title_length', 'on.meta_present', 'on.meta_length', 'on.single_h1', 'tech.canonical', 'tech.mobile_responsive', 'html.lang', 'html.open_graph', 'html.twitter_card', 'tech.robots_meta', 'tech.indexability', 'html.semantic']) {
      assert.equal(a.get(k).status, 'pass', `${k}: ${a.get(k).finding}`);
    }
  });
  test('keyword checks run once a keyword is assigned', () => {
    assert.equal(a.get('on.h1_keyword').status, 'pass');
    assert.equal(a.get('on.primary_keyword').status, 'pass');
  });
  test('rows that repeat another check carry the same result and are flagged as aliases', () => {
    assert.equal(a.get('html.h1_exists').status, a.get('on.single_h1').status);
    assert.equal(a.get('html.h1_exists').aliasOf, 'on.single_h1');
  });
  test('manual checks come back as manual review, never pass', () => {
    for (const r of rules.filter((x) => x.checkMethod === 'manual')) assert.equal(a.get(r.ruleKey).status, 'manual_review', r.ruleKey);
  });
  test('checks that need data the audit does not have are "not checked", not passed', () => {
    for (const k of ['tech.perf_mobile', 'tech.perf_desktop', 'tech.lcp', 'tech.cls', 'tech.inp', 'tech.crawl_depth', 'link.orphan', 'tech.sitemap_inclusion']) {
      assert.equal(a.get(k).status, 'not_checked', k);
    }
  });
  test('page-type rules that do not apply say so', () => {
    assert.equal(a.get('on.freshness').status, 'not_applicable'); // blog/resource only
    assert.equal(a.get('on.external_linking').status, 'not_applicable');
  });
  test('the score is reproducible from the rows and is a number', () => {
    assert.equal(typeof a.score.score, 'number');
    assert.ok(a.score.score! >= 70, `score ${a.score.score}`);
    assert.equal(a.score.total, 110);
  });
});

describe('evaluators: a badly-built page', () => {
  const BAD = `<html><head><title>Hi</title></head><body><h1>One</h1><h1>Two</h1><h3>Skipped</h3><p>Short.</p><a href="#">click here</a><a href="javascript:void(0)">x</a><a href="/missing">Read more</a><img src="/IMG_1234.jpg"><img src="/b.png" alt="Photo"><script type="application/ld+json">{oops</script></body></html>`;
  const a = audit(BAD, { keyword: 'field sales crm', internalLinks: [{ url: 'https://x.com/missing', status: 404, finalUrl: 'https://x.com/missing', redirects: 0 }] });
  test('flags the missing metadata and the heading problems', () => {
    assert.equal(a.get('on.title_length').status, 'fail');
    assert.equal(a.get('on.meta_present').status, 'fail');
    assert.equal(a.get('tech.canonical').status, 'fail');
    assert.equal(a.get('tech.mobile_responsive').status, 'fail');
    assert.equal(a.get('html.lang').status, 'fail');
    assert.equal(a.get('on.single_h1').status, 'fail');
    assert.match(a.get('on.single_h1').finding, /2 H1/);
    assert.equal(a.get('on.h3_hierarchy').status, 'warning');
  });
  test('flags thin content, missing keyword placement, bad links and images', () => {
    assert.equal(a.get('on.content_depth').status, 'fail');
    assert.equal(a.get('on.h1_keyword').status, 'fail');
    assert.equal(a.get('html.anchor_href').status, 'fail');
    assert.equal(a.get('on.anchor_text').status, 'fail');
    assert.equal(a.get('html.img_alt').status, 'fail');
    assert.equal(a.get('img.filenames').status, 'warning');
    assert.equal(a.get('tech.broken_internal').status, 'fail');
    assert.match(a.get('tech.broken_internal').finding, /404/);
  });
  test('reports invalid JSON-LD with the parse error', () => {
    assert.equal(a.get('schema.json_valid').status, 'fail');
  });
  test('a worse page scores lower than a good one', () => {
    assert.ok(a.score.score! < audit(GOOD, { keyword: 'field sales crm' }).score.score!);
  });
});

describe('evaluators: server-level findings', () => {
  const html = GOOD;
  test('a 404 fails the status check, and content checks are "not checked" with the reason — never failed', () => {
    const a = audit('', {}, 404);
    assert.equal(a.get('tech.http_status').status, 'fail');
    assert.equal(a.get('tech.indexability').status, 'fail');
    assert.equal(a.get('on.title_length').status, 'not_checked');
    assert.match(a.get('on.title_length').finding, /404/);
  });
  test('noindex in the meta tag or the header fails the critical checks', () => {
    const noindex = GOOD.replace('<meta name="viewport"', '<meta name="robots" content="noindex, follow"><meta name="viewport"');
    assert.equal(audit(noindex).get('tech.robots_meta').status, 'fail');
    assert.equal(audit(noindex).get('tech.indexability').status, 'fail');
    assert.equal(audit(html, { headers: { 'x-robots-tag': 'noindex' } }).get('tech.x_robots_tag').status, 'fail');
  });
  test('a robots.txt block fails robots and crawlability', () => {
    const robots = { checked: true, status: 200, parsed: parseRobots('User-agent: *\nDisallow: /industries') };
    const a = audit(html, { robots });
    assert.equal(a.get('tech.robots_txt').status, 'fail');
    assert.equal(a.get('tech.crawlability').status, 'fail');
  });
  test('unreadable robots.txt is "not checked", not a pass', () => {
    assert.equal(audit(html, { robots: { checked: true, status: 500, error: 'robots.txt answered 500' } }).get('tech.robots_txt').status, 'not_checked');
  });
  test('redirect chains: one hop is fine, three fail', () => {
    const hop = (n: number) => Array.from({ length: n }, (_, i) => ({ from: `https://x.com/${i}`, to: `https://x.com/${i + 1}`, status: 301 }));
    assert.equal(audit(html, { redirects: hop(1) }).get('tech.redirects').status, 'pass');
    assert.equal(audit(html, { redirects: hop(2) }).get('tech.redirects').status, 'warning');
    assert.equal(audit(html, { redirects: hop(3) }).get('tech.redirects').status, 'fail');
  });
  test('an http page fails HTTPS', () => {
    assert.equal(audit(html, { url: 'http://x.com/industries/field-sales' }).get('tech.https').status, 'fail');
    assert.equal(audit(html).get('tech.https').status, 'pass');
  });
  test('sitemap inclusion: listed passes, missing fails, no sitemap is not checked', () => {
    const listed = { urls: new Set([sitemapKey('https://x.com/industries/field-sales')]), sources: ['s'], truncated: false };
    assert.equal(audit(html, { sitemap: listed }).get('tech.sitemap_inclusion').status, 'pass');
    assert.equal(audit(html, { sitemap: { urls: new Set(['x.com/other']), sources: ['s'], truncated: false } }).get('tech.sitemap_inclusion').status, 'fail');
    assert.equal(audit(html).get('tech.sitemap_inclusion').status, 'not_checked');
  });
  test('duplicate title and body against another audited page fail; unique passes', () => {
    const s = parseHtml(GOOD, 'https://x.com/a');
    const dupe = { compared: 1, titles: new Map([[s.titleHash, ['/other']]]), descriptions: new Map([[s.descHash, ['/other']]]), bodies: new Map([[s.bodyHash, ['/other']]]), keywords: new Map([['field sales crm', ['/other']]]) };
    const a = audit(GOOD, { site: dupe, keyword: 'field sales crm' });
    assert.equal(a.get('on.unique_title').status, 'fail');
    assert.equal(a.get('html.meta_unique').status, 'fail');
    assert.equal(a.get('on.duplicate_content').status, 'fail');
    assert.equal(a.get('on.cannibalization').status, 'warning');
    const unique = audit(GOOD, { site: { compared: 3, titles: new Map(), descriptions: new Map(), bodies: new Map(), keywords: new Map() }, keyword: 'field sales crm' });
    assert.equal(unique.get('on.unique_title').status, 'pass');
    assert.equal(unique.get('on.cannibalization').status, 'pass');
  });
  test('duplicate evidence is bounded: the true count is kept, only a sample of paths is stored', () => {
    const s = parseHtml(GOOD, 'https://x.com/a');
    const many = Array.from({ length: 600 }, (_, i) => `/glossary/some-long-term-name-${i}`);
    const site = { compared: 600, titles: new Map([[s.titleHash, many]]), descriptions: new Map([[s.descHash, many]]), bodies: new Map([[s.bodyHash, many]]), keywords: new Map([['field sales crm', many]]) };
    const a = audit(GOOD, { site, keyword: 'field sales crm' });
    for (const key of ['on.unique_title', 'html.meta_unique', 'on.duplicate_content']) {
      const ev = a.get(key).evidence.duplicates;
      assert.equal(a.get(key).status, 'fail');
      assert.equal(ev.count, 600, `${key} keeps the real count`);
      assert.equal(ev.sample.length, 10, `${key} stores only 10 paths`);
      assert.ok(JSON.stringify(a.get(key).evidence).length < 1000, `${key} evidence stays small`);
    }
    const kw = a.get('on.cannibalization').evidence.pages;
    assert.equal(kw.count, 600); assert.equal(kw.sample.length, 10);
    // the sentence people read still names the first few pages and says how many more
    assert.match(a.get('on.unique_title').finding, /\+596 more/);
  });
  test('boundEvidence leaves normal evidence alone and replaces anything oversized', () => {
    assert.deepEqual(boundEvidence({ a: 1 }), { a: 1 });
    assert.equal(boundEvidence(undefined), undefined);
    const huge = { items: Array.from({ length: 2000 }, (_, i) => `https://example.com/page-${i}`) };
    const out: any = boundEvidence(huge);
    assert.equal(out.truncated, true);
    assert.ok(out.originalBytes > MAX_EVIDENCE_BYTES);
    // the real 25-item caps used elsewhere in the engine fit comfortably
    const typical = { broken: Array.from({ length: 25 }, (_, i) => ({ url: `https://example.com/some/path/${i}`, status: 404, finalUrl: `https://example.com/some/path/${i}`, redirects: 0 })) };
    assert.deepEqual(boundEvidence(typical), typical);
  });
  test('without a keyword, keyword checks ask for a human instead of guessing', () => {
    const a = audit(GOOD);
    for (const k of ['on.h1_keyword', 'on.primary_keyword', 'on.keyword_placement', 'on.url_keyword', 'on.cannibalization']) assert.equal(a.get(k).status, 'manual_review', k);
  });
  test('PageSpeed numbers decide performance checks; lab and field are labelled', () => {
    const good = { ok: true, strategy: 'mobile', score: 95, lab: { lcpMs: 1800, cls: 0.02 }, field: { lcpMs: 4500, inpMs: 650 }, meta: {}, fetchedAt: 'x' };
    const a = audit(GOOD, { psi: { mobile: good } });
    assert.equal(a.get('tech.perf_mobile').status, 'pass');
    assert.equal(a.get('tech.lcp').status, 'fail');            // field (4.5 s) beats the better lab number
    assert.match(a.get('tech.lcp').actualValue, /field/);
    assert.equal(a.get('tech.inp').status, 'fail');
    assert.equal(a.get('tech.cls').status, 'pass');
    assert.match(a.get('tech.cls').actualValue, /lab/);
  });
});

describe('evaluators: pages built by JavaScript', () => {
  const SHELL = '<!doctype html><html lang="en"><head><title>Cubigent</title><meta name="viewport" content="width=device-width"></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>';
  const a = audit(SHELL, { keyword: 'crm' }, 200, 'homepage');
  test('content checks are "not checked" with the reason, not failed', () => {
    for (const k of ['on.single_h1', 'on.content_depth', 'html.img_alt', 'on.internal_linking', 'html.anchor_href']) {
      assert.equal(a.get(k).status, 'not_checked', k);
      assert.match(a.get(k).finding, /JavaScript/);
    }
  });
  test('a tag missing from server HTML is "not checked" (it may be added by scripts), not failed', () => {
    assert.equal(a.get('on.meta_present').status, 'not_checked');
    assert.equal(a.get('tech.canonical').status, 'not_checked');
    assert.equal(a.get('html.open_graph').status, 'not_checked');
  });
  test('the page itself is reported as relying on JavaScript', () => {
    assert.equal(a.get('tech.js_content').status, 'fail');
    assert.match(a.get('tech.js_content').finding, /empty shell/);
  });
  test('what the server does say is still evaluated (viewport, title, headers)', () => {
    assert.equal(a.get('tech.mobile_responsive').status, 'pass');
    assert.equal(a.get('html.title_exists').status, 'pass');
    assert.equal(a.get('tech.x_robots_tag').status, 'pass');
  });
});

describe('evaluators: structured data', () => {
  const page = (jsonld: string, type: any = 'blog', extra = '') => audit(`<html lang="en"><head><title>A post about field sales</title>${jsonld ? `<script type="application/ld+json">${jsonld}</script>` : ''}</head><body><main><h1>A post about field sales</h1>${extra}<p>${'word '.repeat(50)}</p></main></body></html>`, {}, 200, type);
  test('Article missing required properties fails with the names', () => {
    const a = page('{"@context":"https://schema.org","@type":"Article","headline":"A post about field sales"}');
    assert.equal(a.get('schema.required_props').status, 'fail');
    assert.match(a.get('schema.required_props').finding, /author/);
    assert.equal(a.get('schema.type_matches').status, 'pass');
  });
  test('a complete Article passes, and a mismatched headline warns', () => {
    const ok = '{"@context":"https://schema.org","@type":"BlogPosting","headline":"A post about field sales","author":{"@type":"Person","name":"A"},"datePublished":"2026-01-01"}';
    assert.equal(page(ok).get('schema.required_props').status, 'pass');
    assert.equal(page(ok).get('schema.values_match').status, 'pass');
    assert.equal(page(ok.replace('A post about field sales', 'Totally unrelated words here')).get('schema.values_match').status, 'warning');
  });
  test('FAQPage markup without a visible FAQ is flagged, and never claims rich-result eligibility', () => {
    const a = page('{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[{"@type":"Question","name":"q"}]}', 'faq');
    assert.equal(a.get('schema.appropriate').status, 'warning');
    assert.match(a.get('schema.appropriate').limitations, /rich-result/);
  });
  test('no structured data: not applicable for the detail checks, a warning for "detected"', () => {
    const a = page('');
    assert.equal(a.get('schema.detected').status, 'warning');
    assert.equal(a.get('schema.json_valid').status, 'not_applicable');
    assert.equal(a.get('schema.required_props').status, 'not_applicable');
  });
});

describe('link probing targets', () => {
  const s = parseHtml(`<html><body><nav><a href="/nav-only">n</a></nav><a href="/a#x">a</a><a href="/a">dup</a><a href="/b">b</a><a href="https://ext.com/x">e</a><a href="mailto:a@b.c">m</a><a href="/secret/x">s</a></body></html>`, 'https://x.com/p');
  test('internal: content before navigation, de-duplicated, minus the page itself and robots-blocked paths, capped', () => {
    const t = pickProbeTargets(s, 'https://x.com/p', 'internal', 10, (u) => u.includes('/secret'));
    assert.deepEqual(t, ['https://x.com/a', 'https://x.com/b', 'https://x.com/nav-only']);
    assert.equal(pickProbeTargets(s, 'https://x.com/p', 'internal', 1, () => false).length, 1);
  });
  test('external links are separate and only http(s)', () => assert.deepEqual(pickProbeTargets(s, 'https://x.com/p', 'external', 10, () => false), ['https://ext.com/x']));
});

// ── database compatibility ─────────────────────────────────────────────────────────────────────
describe('index definitions work on older MongoDB servers', () => {
  // Older servers only accept these in a partial index condition; "$in", "$or", "$ne"… are refused (error 67, "unsupported
  // expression in partial index"). An earlier version used $in and failed to build on a MongoDB 5 server.
  const ALLOWED = new Set(['$exists', '$gt', '$gte', '$lt', '$lte', '$type', '$and']);
  const operatorsIn = (v: any, out: string[] = []): string[] => {
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k.startsWith('$')) out.push(k); operatorsIn(x, out); }
    return out;
  };
  test('every partial index condition in the SEO models uses only universally supported operators', () => {
    const seen: string[] = [];
    for (const name of mongoose.modelNames().filter((n) => n.startsWith('Seo'))) {
      for (const [, options] of mongoose.model(name).schema.indexes() as Array<[any, any]>) {
        if (!options?.partialFilterExpression) continue;
        seen.push(`${name}:${options.name || JSON.stringify(options.partialFilterExpression)}`);
        for (const op of operatorsIn(options.partialFilterExpression)) assert.ok(ALLOWED.has(op), `${name} partial index uses "${op}", which older MongoDB refuses`);
        assert.ok(!/"\$exists":false/.test(JSON.stringify(options.partialFilterExpression)), `${name}: $exists:false is not allowed in a partial index`);
      }
    }
    assert.ok(seen.length >= 3, `expected at least 3 partial indexes, found ${seen.join(', ')}`);
  });
  test('the two duplicate-prevention indexes are keyed on plain true/false flags', () => {
    const find = (model: string, name: string) => (mongoose.model(model).schema.indexes() as Array<[any, any]>).find(([, o]) => o?.name === name)?.[1];
    assert.deepEqual(find('SeoAuditRun', 'one_active_run_per_page_v2')?.partialFilterExpression, { isActive: true });
    assert.deepEqual(find('SeoIssue', 'one_open_issue_per_page_rule_v2')?.partialFilterExpression, { isOpen: true });
  });
});

describe('evaluators: duplicate URL variants (trailing slash)', () => {
  const url = 'https://x.com/industries/field-sales';
  const twin = { checked: true, url: url + '/', status: 200, finalUrl: url + '/' }; // both addresses answer 200, neither redirects
  const get = (a: any) => a.get('tech.duplicate_urls');
  test('two addresses that declare the SAME canonical are fine: search engines treat them as one page', () => {
    const a = audit(GOOD, { variant: { ...twin, canonical: url } });
    assert.equal(get(a).status, 'pass');
    assert.match(get(a).finding, /both declare .* as the canonical/);
  });
  test('two addresses with no shared canonical is a real duplicate-content risk', () => {
    assert.equal(get(audit(GOOD, { variant: { ...twin, canonical: undefined } })).status, 'fail');
    assert.equal(get(audit(GOOD, { variant: { ...twin, canonical: 'https://x.com/somewhere-else' } })).status, 'fail');
  });
  test('on a JavaScript-built page whose canonical is not in the server HTML it is "not checked", not failed (the tag may be added in the browser)', () => {
    const SHELL = '<!doctype html><html lang="en"><head><title>App</title></head><body><div id="root"></div><script type="module" src="/a.js"></script></body></html>';
    const a = audit(SHELL, { variant: { ...twin, canonical: undefined } }, 200, 'blog');
    assert.equal(get(a).status, 'not_checked');
    assert.match(get(a).finding, /JavaScript/);
  });
  test('the other outcomes are unchanged: a redirect or a 404 on the other form is fine', () => {
    assert.equal(get(audit(GOOD, { variant: { checked: true, url: url + '/', status: 404, finalUrl: url + '/' } })).status, 'pass');
    assert.equal(get(audit(GOOD, { variant: { checked: true, url: url + '/', status: 200, finalUrl: url } })).status, 'pass');
    assert.equal(get(audit(GOOD, { variant: { checked: false } })).status, 'not_checked');
  });
});

describe('PageSpeed free-quota handling', () => {
  const GOOGLE_429 = { error: { message: "Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service 'pagespeedonline.googleapis.com' for consumer 'project_number:583797351490'." } };
  const respond = (status: number, body: any) => async () => ({ ok: status < 400, status, json: async () => body }) as any;
  const prevKey = process.env.PAGESPEED_API_KEY;
  test('a quota error becomes a plain-language message (no internal project number), and PageSpeed is paused instead of being hammered', async () => {
    delete process.env.PAGESPEED_API_KEY; resetPagespeedPause();
    const f = mock.method(globalThis, 'fetch', respond(429, GOOGLE_429));
    try {
      const first = await runPageSpeed('https://x.com/a', 'mobile');
      assert.equal(first.ok, false);
      assert.match(first.error!, /PAGESPEED_API_KEY/);
      assert.doesNotMatch(first.error!, /project_number|pagespeedonline\.googleapis/);
      assert.ok(pagespeedPausedUntil() > Date.now(), 'paused for a while');
      const calls = f.mock.callCount();
      const second = await runPageSpeed('https://x.com/b', 'desktop');          // an audit of 143 pages must not call Google 286 times
      assert.equal(f.mock.callCount(), calls, 'no further request while paused');
      assert.equal(second.ok, false); assert.match(second.error!, /PAGESPEED_API_KEY/);
    } finally { f.mock.restore(); resetPagespeedPause(); }
  });
  test('after the pause is cleared it tries Google again', async () => {
    resetPagespeedPause();
    const f = mock.method(globalThis, 'fetch', respond(429, GOOGLE_429));
    try { await runPageSpeed('https://x.com/a', 'mobile'); resetPagespeedPause(); await runPageSpeed('https://x.com/a', 'mobile'); assert.equal(f.mock.callCount(), 2); }
    finally { f.mock.restore(); resetPagespeedPause(); }
  });
  test('with your own key the message says your key\'s quota is used up, not to add a key', async () => {
    process.env.PAGESPEED_API_KEY = 'AIza-test-key-123'; resetPagespeedPause();
    const f = mock.method(globalThis, 'fetch', respond(429, GOOGLE_429));
    try {
      const r = await runPageSpeed('https://x.com/a', 'mobile');
      assert.match(r.error!, /your .*key/i); assert.doesNotMatch(r.error!, /Add your own/i);
      assert.doesNotMatch(r.error!, /AIza-test-key/, 'the key itself is never shown');
    } finally { f.mock.restore(); resetPagespeedPause(); if (prevKey === undefined) delete process.env.PAGESPEED_API_KEY; else process.env.PAGESPEED_API_KEY = prevKey; }
  });
  test('any other failure is reported as it is and does NOT pause PageSpeed', async () => {
    delete process.env.PAGESPEED_API_KEY; resetPagespeedPause();
    const f = mock.method(globalThis, 'fetch', respond(500, { error: { message: 'Lighthouse returned error: FAILED_DOCUMENT_REQUEST' } }));
    try {
      const r = await runPageSpeed('https://x.com/a', 'mobile');
      assert.equal(r.ok, false); assert.match(r.error!, /FAILED_DOCUMENT_REQUEST/);
      assert.equal(pagespeedPausedUntil(), 0);
    } finally { f.mock.restore(); resetPagespeedPause(); }
  });
});

describe('stored PageSpeed errors are shown in plain language', () => {
  const RAW = "Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service 'pagespeedonline.googleapis.com' for consumer 'project_number:583797351490'.";
  const prev = process.env.PAGESPEED_API_KEY;
  test('an old raw quota message saved in the database is rewritten when it is read', () => {
    delete process.env.PAGESPEED_API_KEY;
    const out = friendlyPagespeedError(RAW);
    assert.match(out, /PAGESPEED_API_KEY/); assert.doesNotMatch(out, /project_number|googleapis/);
    if (prev !== undefined) process.env.PAGESPEED_API_KEY = prev;
  });
  test('other messages are kept, but shortened and never leak a key', () => {
    assert.equal(friendlyPagespeedError('PageSpeed did not answer in time'), 'PageSpeed did not answer in time');
    assert.doesNotMatch(friendlyPagespeedError('failed: https://x?key=AIzaSECRET123&url=1'), /AIzaSECRET123/);
    assert.ok(friendlyPagespeedError('x'.repeat(900)).length <= 300);
    assert.equal(friendlyPagespeedError(''), '');
  });
});
