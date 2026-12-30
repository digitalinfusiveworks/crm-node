import { sitemapKey } from '../sitemap';
import { robotsAllows } from '../robots';
import { sameUrl } from '../parse';
import { allowPrivateHosts } from '../ssrf';
import { PsiResult } from '../pagespeed';
import { Evaluator, EvalContext, Outcome } from './types';
import { absent, cfg, fail, list, na, notChecked, pass, pathOf, plural, seconds, warn } from './helpers';

const noindexed = (v: string[]) => v.some((x) => /\b(noindex|none)\b/.test(x));

function robotsVerdict(ctx: EvalContext): { known: boolean; allowed: boolean; rule?: string; note?: string } {
  const r = ctx.robots;
  if (r.parsed) {
    const v = robotsAllows(r.parsed, pathOf(ctx.pageUrl));
    return { known: true, allowed: v.allowed, rule: v.rule };
  }
  if (r.checked && r.status === 404) return { known: true, allowed: true, note: 'There is no robots.txt, so nothing restricts crawling.' };
  return { known: false, allowed: true, note: r.error || 'robots.txt could not be read.' };
}

function psiPick(ctx: EvalContext, strategy: 'mobile' | 'desktop'): PsiResult | undefined {
  return ctx.psi[strategy];
}

function vitals(ctx: EvalContext): { psi?: PsiResult; label: string } {
  const p = ctx.psi.mobile?.ok ? ctx.psi.mobile : ctx.psi.desktop?.ok ? ctx.psi.desktop : undefined;
  return { psi: p, label: p ? `${p.strategy}` : '' };
}

const psiMissing = (ctx: EvalContext): Outcome => {
  const reasons = [ctx.psi.mobile?.error, ctx.psi.desktop?.error, ctx.psi.note].filter(Boolean);
  return notChecked(`No PageSpeed data for this page${reasons.length ? ` (${reasons[0]})` : ''}. Performance is not scored until a measurement is available.`, {
    limitation: 'PageSpeed Insights could not measure this address. Public, reachable URLs only.',
  });
};

function perfEvaluator(strategy: 'mobile' | 'desktop'): Evaluator {
  return {
    needs: 'none',
    run: (ctx) => {
      const p = psiPick(ctx, strategy);
      if (!p || !p.ok || p.score === undefined) return psiMissing(ctx);
      const good = cfg(ctx, 'good', 90);
      const poor = cfg(ctx, 'poor', 50);
      const actual = `${p.score}/100 (${strategy}, lab)`;
      const ev = { strategy, score: p.score, lab: p.lab, measuredAt: p.fetchedAt };
      if (p.score >= good) return pass(actual, `Lighthouse scored this page ${p.score} on a ${strategy} profile.`, { evidence: ev });
      if (p.score >= poor) return warn(actual, `Lighthouse scored ${p.score}; aim for ${good}+.`, { evidence: ev });
      return fail(actual, `Lighthouse scored only ${p.score} on a ${strategy} profile.`, { evidence: ev });
    },
  };
}

export const technicalEvaluators: Record<string, Evaluator> = {
  'tech.http_status': {
    needs: 'none',
    run: (ctx) => {
      const f = ctx.fetch;
      if (f.error?.type === 'redirect_blocked') {
        const last = f.redirects[f.redirects.length - 1];
        return warn(`${last?.status ?? f.status} redirect`, `The page redirects to ${last?.to ?? 'another address'}, which is outside the audited domains, so it was not followed.`, { evidence: { redirects: f.redirects } });
      }
      const s = f.status;
      const via = f.redirects.length ? ` after ${plural(f.redirects.length, 'redirect')}` : '';
      if (s === 200) return pass(`200${via}`, `The page answers 200 OK${via}.`, { evidence: { status: s, redirects: f.redirects } });
      if (s === 404 || s === 410) return fail(String(s), `The page was not found (${s}).`, { evidence: { status: s } });
      if (s >= 500) return fail(String(s), `The server returned an error (${s}).`, { evidence: { status: s } });
      if (s === 401 || s === 403) return fail(String(s), `Access was refused (${s}); search engines cannot read this page.`, { evidence: { status: s } });
      if (s >= 300 && s < 400) return fail(String(s), `The redirect did not resolve to a page (status ${s}).`, { evidence: { status: s } });
      return warn(String(s), `The page answered with status ${s} rather than 200.`, { evidence: { status: s } });
    },
  },

  'tech.https': {
    needs: 'none',
    run: (ctx) => {
      let u: URL;
      try { u = new URL(ctx.pageUrl); } catch { return notChecked('The address could not be read.'); }
      if (u.protocol === 'https:') return pass('https', 'The page is served over HTTPS.');
      if (allowPrivateHosts() && /^(localhost|127\.|\[?::1)/i.test(u.hostname)) return notChecked('This is a local development address, which is served over http.');
      return fail('http', 'The page is served over plain http.');
    },
  },

  'tech.url_structure': {
    needs: 'none',
    run: (ctx) => {
      let path = ctx.page.path;
      try { path = new URL(ctx.pageUrl).pathname + new URL(ctx.pageUrl).search; } catch { /* use stored path */ }
      const issues: string[] = [];
      if (/[A-Z]/.test(path)) issues.push('contains capital letters');
      if (path.includes('_')) issues.push('uses underscores');
      if (path.includes('?')) issues.push('has a query string');
      if (path.includes('//')) issues.push('has a double slash');
      if (path.length > 115) issues.push(`is ${path.length} characters long`);
      if (path.split('/').filter(Boolean).length > 5) issues.push('is nested more than five levels');
      if (!issues.length) return pass(path, 'The URL is short, lower-case and parameter-free.');
      return warn(path, `The URL ${list(issues)}.`, { evidence: { issues } });
    },
  },

  'tech.canonical': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      const distinct = [...new Set(s.canonicals.filter(Boolean))];
      if (s.canonicals.length === 0) return absent(ctx, 'none', 'There is no canonical tag');
      if (distinct.length > 1) return fail(list(distinct, 3), `The page declares ${distinct.length} different canonical URLs.`, { evidence: { canonicals: distinct } });
      if (s.canonicals.length > 1) return warn(distinct[0], 'The canonical tag appears more than once.', { evidence: { canonicals: s.canonicals } });
      const c = distinct[0];
      let abs: URL;
      try { abs = new URL(c); } catch {
        try { abs = new URL(c, ctx.pageUrl); return warn(c, 'The canonical URL is relative; use the full absolute address.', { evidence: { canonical: c } }); } catch { return fail(c, 'The canonical URL is not a valid address.'); }
      }
      if (new URL(ctx.pageUrl).protocol !== abs.protocol) return fail(c, `The canonical uses ${abs.protocol.replace(':', '')} but the page is served over ${new URL(ctx.pageUrl).protocol.replace(':', '')}.`);
      if (!sameUrl(c, ctx.pageUrl)) return fail(c, `The canonical points to a different address, so this page will not be indexed on its own.`, { evidence: { canonical: c, page: ctx.pageUrl } });
      return pass(c, 'The page has one absolute, self-referencing canonical.');
    },
  },

  'tech.robots_meta': {
    needs: 'snap',
    run: (ctx) => {
      const v = ctx.snap!.robotsMeta;
      if (noindexed(v)) return fail(v.join('; '), 'A robots meta tag tells search engines not to index this page.', { evidence: { robotsMeta: v } });
      if (v.some((x) => /\bnofollow\b/.test(x))) return warn(v.join('; '), 'A robots meta tag tells search engines not to follow links on this page.', { evidence: { robotsMeta: v } });
      return pass(v.length ? v.join('; ') : 'none (default: index, follow)', 'Nothing in the robots meta tag blocks indexing.');
    },
  },

  'tech.x_robots_tag': {
    needs: 'none',
    run: (ctx) => {
      const h = ctx.fetch.headers['x-robots-tag'];
      if (h && noindexed([h.toLowerCase()])) return fail(h, 'The X-Robots-Tag response header tells search engines not to index this page.', { evidence: { header: h } });
      return pass(h || 'not set', 'The response headers do not block indexing.');
    },
  },

  'tech.sitemap_inclusion': {
    needs: 'none',
    run: (ctx) => {
      if (!ctx.sitemap) return notChecked('No XML sitemap could be read for this site, so inclusion could not be checked.', { limitation: 'Looked in robots.txt and /sitemap.xml.' });
      const canonicalElsewhere = ctx.snap?.canonicals.length && ctx.snap.canonicals[0] && !sameUrl(ctx.snap.canonicals[0], ctx.pageUrl);
      if (canonicalElsewhere) return na('This page canonicalises to another address, which is the one that belongs in the sitemap.');
      const inMap = ctx.sitemap.urls.has(sitemapKey(ctx.pageUrl)) || ctx.sitemap.urls.has(sitemapKey(ctx.url));
      const ev = { sitemaps: ctx.sitemap.sources, urlsInSitemap: ctx.sitemap.urls.size };
      if (inMap) return pass('listed', 'The page is listed in the XML sitemap.', { evidence: ev });
      return fail('not listed', `The page is not in the sitemap (${ctx.sitemap.urls.size} URLs were read).`, { evidence: ev, limitation: ctx.sitemap.truncated ? 'The sitemap was very large and only partly read.' : undefined });
    },
  },

  'tech.robots_txt': {
    needs: 'none',
    run: (ctx) => {
      const v = robotsVerdict(ctx);
      if (!v.known) return notChecked(v.note || 'robots.txt could not be read.');
      if (!v.allowed) return fail(v.rule || 'Disallowed', `robots.txt blocks crawlers from this path (${v.rule}).`, { evidence: { rule: v.rule } });
      return pass(v.rule || 'allowed', v.note || 'robots.txt allows crawlers to fetch this page.');
    },
  },

  'tech.mobile_responsive': {
    needs: 'snap',
    run: (ctx) => {
      const v = ctx.snap!.viewport;
      const limitation = 'Checks the viewport tag only; layout on real devices is not tested.';
      if (!v) return absent(ctx, 'no viewport tag', 'There is no viewport meta tag');
      if (/width\s*=\s*device-width/i.test(v)) return pass(v, 'The viewport tag sets width=device-width.', { limitation });
      return warn(v, 'The viewport tag does not set width=device-width.', { limitation });
    },
  },

  'tech.perf_mobile': perfEvaluator('mobile'),
  'tech.perf_desktop': perfEvaluator('desktop'),

  'tech.lcp': {
    needs: 'none',
    run: (ctx) => {
      const { psi } = vitals(ctx);
      if (!psi) return psiMissing(ctx);
      const field = psi.field.lcpMs;
      const value = field ?? psi.lab.lcpMs;
      if (value === undefined) return notChecked('PageSpeed did not report an LCP value for this page.');
      const source = field !== undefined ? 'field — real visitors' : 'lab — simulated';
      const good = cfg(ctx, 'goodMs', 2500);
      const poor = cfg(ctx, 'poorMs', 4000);
      const actual = `${seconds(value)} (${source}, ${psi.strategy})`;
      const ev = { source: field !== undefined ? 'field' : 'lab', ms: Math.round(value), strategy: psi.strategy };
      if (value <= good) return pass(actual, 'The main content appears quickly.', { evidence: ev });
      if (value <= poor) return warn(actual, `LCP is ${seconds(value)}; aim for ${seconds(good)} or less.`, { evidence: ev });
      return fail(actual, `LCP is ${seconds(value)}, which Google rates as poor.`, { evidence: ev });
    },
  },

  'tech.inp': {
    needs: 'none',
    run: (ctx) => {
      const { psi } = vitals(ctx);
      const inp = psi?.field.inpMs ?? ctx.psi.desktop?.field.inpMs;
      if (inp === undefined) return notChecked('INP is measured only from real visitors, and Google has no field data for this page yet. Lab tests cannot measure it.', { limitation: 'Field data requires enough Chrome traffic to the URL.' });
      const good = cfg(ctx, 'goodMs', 200);
      const poor = cfg(ctx, 'poorMs', 500);
      const actual = `${Math.round(inp)} ms (field)`;
      if (inp <= good) return pass(actual, 'The page responds quickly to interactions.', { evidence: { ms: inp } });
      if (inp <= poor) return warn(actual, `INP is ${Math.round(inp)} ms; aim for ${good} ms or less.`, { evidence: { ms: inp } });
      return fail(actual, `INP is ${Math.round(inp)} ms, which Google rates as poor.`, { evidence: { ms: inp } });
    },
  },

  'tech.cls': {
    needs: 'none',
    run: (ctx) => {
      const { psi } = vitals(ctx);
      if (!psi) return psiMissing(ctx);
      const field = psi.field.cls;
      const value = field ?? psi.lab.cls;
      if (value === undefined) return notChecked('PageSpeed did not report a CLS value for this page.');
      const good = cfg(ctx, 'good', 0.1);
      const poor = cfg(ctx, 'poor', 0.25);
      const actual = `${value.toFixed(3)} (${field !== undefined ? 'field' : 'lab'}, ${psi.strategy})`;
      const ev = { source: field !== undefined ? 'field' : 'lab', cls: value };
      if (value <= good) return pass(actual, 'The layout is stable while loading.', { evidence: ev });
      if (value <= poor) return warn(actual, `CLS is ${value.toFixed(2)}; aim for ${good} or less.`, { evidence: ev });
      return fail(actual, `CLS is ${value.toFixed(2)}, which Google rates as poor.`, { evidence: ev });
    },
  },

  'tech.crawlability': {
    needs: 'none',
    run: (ctx) => {
      const v = robotsVerdict(ctx);
      if (ctx.fetch.status !== 200) return fail(`status ${ctx.fetch.status}`, `Crawlers cannot read the page: it answered ${ctx.fetch.status}.`);
      if (!v.allowed) return fail(v.rule || 'blocked', `robots.txt blocks crawlers (${v.rule}).`);
      if (!v.known) return warn('reachable', `The page is reachable, but robots.txt could not be read to confirm crawlers are allowed. ${v.note || ''}`.trim());
      return pass('crawlable', 'The page is reachable and not blocked by robots.txt.');
    },
  },

  'tech.indexability': {
    needs: 'none',
    run: (ctx) => {
      const reasons: string[] = [];
      if (ctx.fetch.status !== 200) reasons.push(`status ${ctx.fetch.status}`);
      if (ctx.snap && noindexed(ctx.snap.robotsMeta)) reasons.push('noindex in the robots meta tag');
      const xr = ctx.fetch.headers['x-robots-tag'];
      if (xr && noindexed([xr.toLowerCase()])) reasons.push('noindex in the X-Robots-Tag header');
      const c = ctx.snap?.canonicals.find(Boolean);
      if (c && !sameUrl(c, ctx.pageUrl)) reasons.push('canonical points to a different address');
      if (reasons.length) return fail(list(reasons, 4), `The page cannot be indexed: ${list(reasons, 4)}.`, { evidence: { reasons } });
      return pass('indexable', 'No directive stops this page being indexed.', ctx.jsDependent ? { limitation: 'Server HTML only; directives added by JavaScript are not seen.' } : {});
    },
  },

  'tech.redirects': {
    needs: 'none',
    run: (ctx) => {
      const f = ctx.fetch;
      if (f.error?.type === 'redirect_loop') return fail('loop', 'The redirects loop back on themselves.', { evidence: { redirects: f.redirects } });
      if (f.error?.type === 'too_many_redirects') return fail(`${f.redirects.length}+ hops`, 'The address goes through too many redirects.', { evidence: { redirects: f.redirects } });
      const n = f.redirects.length;
      if (n === 0) return pass('no redirects', 'The address answers directly.');
      const ev = { redirects: f.redirects };
      if (n === 1) return pass('1 redirect', `The address redirects once, to ${f.finalUrl}.`, { evidence: ev });
      if (n === 2) return warn('2 redirects', 'The address goes through two redirects; point it straight at the final URL.', { evidence: ev });
      return fail(`${n} redirects`, `The address goes through ${n} redirects before reaching the page.`, { evidence: ev });
    },
  },

  'tech.broken_internal': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      if (!ctx.internalLinks) return notChecked('Internal link checking is switched off in the audit settings.');
      const probes = ctx.internalLinks;
      if (!probes.length) return pass('no links to check', 'The page has no internal links to check.');
      const bad = probes.filter((p) => p.status === 0 || p.status >= 400);
      const total = new Set(ctx.snap!.links.filter((l) => l.internal && l.abs).map((l) => l.abs)).size;
      const limitation = total > probes.length ? `Checked ${probes.length} of ${total} internal links.` : undefined;
      if (!bad.length) return pass(`${probes.length} links OK`, `All ${probes.length} internal links checked respond.`, { limitation });
      return fail(plural(bad.length, 'broken link'), `Broken internal links: ${list(bad.map((b) => `${b.url} (${b.status || b.error || 'no response'})`), 4)}.`, { evidence: { broken: bad.slice(0, 25) }, limitation });
    },
  },

  'tech.broken_external': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      if (!ctx.externalLinks) return notChecked('Outbound link checking is switched off in the audit settings.');
      const probes = ctx.externalLinks;
      if (!probes.length) return pass('no outbound links', 'The page has no outbound links to check.');
      const dead = probes.filter((p) => p.status === 404 || p.status === 410);
      const flaky = probes.filter((p) => !dead.includes(p) && (p.status === 0 || p.status >= 400) && p.status !== 403 && p.status !== 429 && p.status !== 999);
      const total = new Set(ctx.snap!.links.filter((l) => !l.internal && l.kind === 'http' && l.abs).map((l) => l.abs)).size;
      const limitation = total > probes.length ? `Checked ${probes.length} of ${total} outbound links. Some sites refuse automated requests.` : 'Some sites refuse automated requests.';
      if (dead.length) return fail(plural(dead.length, 'dead link'), `Outbound links that no longer exist: ${list(dead.map((d) => d.url), 4)}.`, { evidence: { dead: dead.slice(0, 25), unreliable: flaky.slice(0, 25) }, limitation });
      if (flaky.length) return warn(plural(flaky.length, 'unreliable link'), `Some outbound links did not answer cleanly: ${list(flaky.map((d) => `${d.url} (${d.status || d.error || 'no response'})`), 4)}.`, { evidence: { unreliable: flaky.slice(0, 25) }, limitation });
      return pass(`${probes.length} links OK`, `All ${probes.length} outbound links checked respond.`, { limitation });
    },
  },

  'tech.crawl_depth': {
    needs: 'none',
    run: () => notChecked('Click depth needs a crawl of the whole site, which this audit does not perform.', { limitation: 'Only the audited page is fetched; no site-wide link graph is available.' }),
  },

  'tech.js_content': {
    needs: 'snap',
    run: (ctx) => {
      const s = ctx.snap!;
      if (ctx.modeUsed === 'rendered' && ctx.rawSnap) {
        const raw = ctx.rawSnap.wordCount;
        const rendered = s.wordCount;
        const ev = { rawWords: raw, renderedWords: rendered };
        if (rendered < 30) return warn(`${rendered} words rendered`, 'Very little text appears even after JavaScript runs.', { evidence: ev });
        if (raw < rendered * 0.5) return fail(`${raw} of ${rendered} words in server HTML`, `Most of the content (${rendered - raw} of ${rendered} words) only appears after JavaScript runs.`, { evidence: ev });
        return pass(`${raw} of ${rendered} words in server HTML`, 'The main content is already in the server HTML.', { evidence: ev });
      }
      if (ctx.jsDependent) {
        return fail(`${s.wordCount} words in server HTML`, `The server HTML is an empty shell (${s.wordCount} words); the content is added by JavaScript after the page loads.`, {
          evidence: { words: s.wordCount, scripts: s.scriptCount },
          limitation: 'Googlebot can render JavaScript, but other crawlers and AI assistants often cannot. Pre-render the page, or run a rendered audit to inspect it.',
        });
      }
      return pass(`${s.wordCount} words in server HTML`, 'The content is present in the server HTML.', { evidence: { words: s.wordCount } });
    },
  },

  'tech.duplicate_urls': {
    needs: 'none',
    run: (ctx) => {
      const v = ctx.variant;
      if (!v.checked || !v.url) return notChecked(v.error || 'The alternate address was not checked.');
      if (v.error) return notChecked(`The alternate address (${v.url}) could not be fetched: ${v.error}`);
      const canonical = ctx.snap?.canonicals.find(Boolean);
      if (v.status && v.status >= 400) return pass('single address', `${v.url} is not served, so the page has one address.`);
      if (v.finalUrl && sameUrl(v.finalUrl, ctx.pageUrl) && v.finalUrl === ctx.pageUrl) return pass('redirects', `${v.url} redirects to the preferred address.`);
      if (canonical && sameUrl(canonical, ctx.pageUrl) && v.finalUrl && !sameUrl(v.finalUrl, ctx.pageUrl) && v.status !== 200) return warn('differs', `${v.url} resolves elsewhere (${v.finalUrl}).`);
      if (v.status === 200 && v.finalUrl && v.finalUrl !== ctx.pageUrl) {
        // Both addresses serve the page. That is harmless when they declare the same canonical (search engines then treat them as one).
        if (canonical && v.canonical && sameUrl(canonical, v.canonical)) {
          return pass('same canonical', `Both addresses serve the page, and both declare ${canonical} as the canonical, so search engines treat them as one.`, { evidence: { variant: v, canonical } });
        }
        // A page built by JavaScript may only get its canonical tag in the browser, so its absence here proves nothing.
        if (ctx.jsDependent && !canonical) {
          return notChecked(`Both ${ctx.pageUrl} and ${v.finalUrl} serve the page. Whether they declare a shared canonical cannot be seen without running JavaScript — run a rendered audit to be sure.`, {
            limitation: 'Server HTML only; a canonical tag added by JavaScript is not seen.', evidence: { variant: v },
          });
        }
        return fail('two addresses', `Both ${ctx.pageUrl} and ${v.finalUrl} serve the page without one redirecting to the other${canonical ? `, and ${v.canonical ? `their canonicals differ (${v.canonical})` : 'the other address has no canonical'}` : ', and neither declares a canonical'}.`, { evidence: { variant: v, canonical } });
      }
      return pass('single address', 'The alternate form resolves to the same address.');
    },
  },

  'tech.hreflang': {
    needs: 'snap',
    run: (ctx) => {
      const tags = ctx.snap!.hreflang;
      if (!tags.length) return na('The page declares no hreflang alternates (a single-language page).');
      const problems: string[] = [];
      for (const t of tags) {
        if (!/^(x-default|[a-z]{2,3}(-[a-z0-9]{2,8})*)$/i.test(t.lang)) problems.push(`invalid code "${t.lang}"`);
        if (!/^https?:\/\//i.test(t.href)) problems.push(`"${t.lang}" is not an absolute URL`);
      }
      if (!tags.some((t) => /^https?:/i.test(t.href) && sameUrl(t.href, ctx.pageUrl))) problems.push('no self-referencing entry');
      if (new Set(tags.map((t) => t.lang.toLowerCase())).size !== tags.length) problems.push('a language is listed twice');
      if (problems.length) return fail(plural(problems.length, 'problem'), `hreflang problems: ${list(problems)}.`, { evidence: { tags, problems } });
      return pass(`${tags.length} alternates`, 'The hreflang annotations are valid and self-referencing.', { evidence: { tags }, limitation: 'Return links from each alternate page are not verified.' });
    },
  },

  'tech.mixed_content': {
    needs: 'snap',
    run: (ctx) => {
      if (!/^https:/i.test(ctx.pageUrl)) return na('The page is not served over HTTPS, so mixed content does not apply.');
      const m = ctx.snap!.mixedContent;
      if (!m.length) return pass('none', 'No insecure resources are loaded on this page.');
      return fail(plural(m.length, 'insecure resource'), `Insecure (http://) resources on a secure page: ${list(m, 3)}.`, { evidence: { resources: m } });
    },
  },

  'tech.image_perf': {
    needs: 'snap',
    needsRendered: true,
    run: (ctx) => {
      const imgs = ctx.snap!.images.filter((i) => i.src);
      if (!imgs.length) return na('The page has no images.');
      const noDims = imgs.filter((i) => !(i.width && i.height) && !i.hasAspectRatio && i.ext !== 'svg').length;
      const legacy = imgs.filter((i) => ['jpg', 'jpeg', 'png', 'gif', 'bmp'].includes(i.ext) && !i.inPicture).length;
      const eager = imgs.slice(3).filter((i) => i.loading !== 'lazy').length;
      const parts: string[] = [];
      if (noDims) parts.push(`${noDims} without width/height`);
      if (legacy > imgs.length / 2) parts.push(`${legacy} in older formats`);
      if (eager > 2) parts.push(`${eager} below the fold not lazy-loaded`);
      if (!parts.length) return pass(`${imgs.length} images`, 'Images are dimensioned, lazy-loaded where useful and in suitable formats.');
      return warn(list(parts), `Image loading can be improved: ${list(parts)}.`, { evidence: { images: imgs.length, noDims, legacy, eager } });
    },
  },
};
