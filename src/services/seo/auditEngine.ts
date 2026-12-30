import mongoose from 'mongoose';
import * as cheerio from 'cheerio';
import SeoAuditRun, { ISeoAuditRun } from '../../models/SeoAuditRun';
import SeoCheckResult, { ISeoCheckResult } from '../../models/SeoCheckResult';
import { purgeOldRunDetails } from './retention';
import { storeRunReport } from './reportStore';
import SeoPage, { ISeoPage } from '../../models/SeoPage';
import { ISeoChecklistRule } from '../../models/SeoChecklistRule';
import { ISeoSettings } from '../../models/SeoSettings';
import { PAGE_TYPE_LABELS, PageType, SCORING_POLICY_VERSION } from './constants';
import { parseHtml, PageSnapshot } from './parse';
import { probeUrl, safeFetch } from './safeFetch';
import { allowPrivateHosts, validateUrl } from './ssrf';
import { parseRobots, robotsAllows } from './robots';
import { loadSitemap } from './sitemap';
import { PsiResult, runPageSpeed } from './pagespeed';
import { renderPage, renderingAvailable } from './render';
import { EVALUATORS, EvalContext, ImageProbe, LinkProbe, Outcome, SiteIndex } from './evaluators';
import { computeScore } from './scoring';
import { auditHosts, getSettings, recordIntegration } from './settings';
import { loadActiveRules } from './templates';
import { RULE_BY_KEY } from './ruleCatalog';
import { syncIssuesForRun, verifyIssuesForRun } from './issues';
import { refreshPageIssueCounts } from './pages';

/** Everything the engine reaches out to, replaceable so tests can run an audit without the network. */
export interface AuditDeps {
  safeFetch: typeof safeFetch;
  probeUrl: typeof probeUrl;
  runPageSpeed: typeof runPageSpeed;
  renderPage: typeof renderPage;
  loadSitemap: typeof loadSitemap;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
}
export const defaultDeps: AuditDeps = {
  safeFetch, probeUrl, runPageSpeed, renderPage, loadSitemap,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => new Date(),
};

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

const stripHash = (u: string) => { try { const x = new URL(u); x.hash = ''; return x.toString(); } catch { return u; } };

/** Pick the links/images to probe: content first, de-duplicated, capped, minus the page itself and anything robots.txt forbids our crawler. */
export function pickProbeTargets(snap: PageSnapshot, pageUrl: string, kind: 'internal' | 'external', cap: number, disallowed: (u: string) => boolean): string[] {
  const seen = new Set<string>([stripHash(pageUrl)]);
  const out: string[] = [];
  const ordered = [...snap.links].sort((a, b) => Number(a.inNav) - Number(b.inNav));
  for (const l of ordered) {
    if (l.kind !== 'http' || !l.abs) continue;
    if ((kind === 'internal') !== l.internal) continue;
    const u = stripHash(l.abs);
    if (seen.has(u)) continue;
    seen.add(u);
    if (kind === 'internal' && disallowed(u)) continue;
    out.push(u);
    if (out.length >= cap) break;
  }
  return out;
}

function toSnapshotSummary(snap: PageSnapshot | null, status: number | undefined) {
  if (!snap) return { statusCode: status };
  return {
    statusCode: status, title: snap.title, metaDescription: snap.metaDescription, canonical: snap.canonicals[0] || '',
    robots: snap.robotsMeta.join('; '), h1: snap.h1s[0] || '', wordCount: snap.wordCount, lang: snap.lang,
    ogTitle: snap.og.title || '', jsonLdTypes: [...new Set(snap.jsonLd.flatMap((j) => j.types))],
    headingCount: snap.headings.length, linkCount: snap.links.length, imageCount: snap.images.length,
  };
}

async function buildSiteIndex(page: ISeoPage): Promise<SiteIndex> {
  const others = await SeoPage.find({ _id: { $ne: page._id }, isActive: true, seoAuditEnabled: true, $or: [{ 'latestSnapshot.titleHash': { $exists: true } }, { targetKeyword: { $exists: true, $ne: '' } }] })
    .select('path latestSnapshot targetKeyword').limit(5000).lean();
  const idx: SiteIndex = { compared: 0, titles: new Map(), descriptions: new Map(), bodies: new Map(), keywords: new Map() };
  const push = (m: Map<string, string[]>, k: string | undefined, path: string) => { if (k) { const a = m.get(k) || []; a.push(path); m.set(k, a); } };
  for (const o of others as any[]) {
    if (o.latestSnapshot?.titleHash || o.latestSnapshot?.bodyHash || o.latestSnapshot?.descHash) idx.compared++;
    push(idx.titles, o.latestSnapshot?.titleHash, o.path);
    push(idx.descriptions, o.latestSnapshot?.descHash, o.path);
    push(idx.bodies, o.latestSnapshot?.bodyHash, o.path);
    if (o.targetKeyword) push(idx.keywords, String(o.targetKeyword).trim().toLowerCase(), o.path);
  }
  return idx;
}

function customRuleOutcome(rule: ISeoChecklistRule, html: string): Outcome {
  const c = rule.evaluationConfiguration || {};
  const selector = String(c.selector || '').trim();
  if (!selector) return { status: 'not_checked', finding: 'This custom check has no selector configured.' };
  let $: cheerio.CheerioAPI;
  try { $ = cheerio.load(html); $(selector); } catch { return { status: 'not_checked', finding: `The selector "${selector}" is not valid.` }; }
  const els = $(selector);
  const n = els.length;
  const value = c.value;
  let ok: boolean; let expected: string;
  switch (c.op) {
    case 'absent': ok = n === 0; expected = `no element matching ${selector}`; break;
    case 'count_gte': ok = n >= Number(value || 1); expected = `at least ${value || 1} × ${selector}`; break;
    case 'count_lte': ok = n <= Number(value || 0); expected = `at most ${value || 0} × ${selector}`; break;
    case 'text_contains': ok = els.toArray().some((e) => $(e).text().toLowerCase().includes(String(value || '').toLowerCase())); expected = `${selector} containing “${value}”`; break;
    default: ok = n > 0; expected = `an element matching ${selector}`;
  }
  return { status: ok ? 'pass' : 'fail', actual: `${n} matching element${n === 1 ? '' : 's'}`, finding: ok ? `Found: ${expected}.` : `Expected ${expected}; found ${n}.`, evidence: { selector, op: c.op || 'exists', count: n } };
}

const trunc = (v: unknown, n: number): string | undefined => (v === undefined || v === null ? undefined : String(v).slice(0, n));

/** Largest evidence object stored on one result row. A safety net: the evaluators already cap their own lists. */
export const MAX_EVIDENCE_BYTES = 8000;

/** Keep a result row's evidence bounded, so one rule can never again make a row 40 KB+. */
export function boundEvidence(evidence: unknown): unknown {
  if (evidence === undefined || evidence === null) return evidence;
  let size = 0;
  try { size = JSON.stringify(evidence).length; } catch { return { truncated: true, reason: 'not serialisable' }; }
  return size > MAX_EVIDENCE_BYTES ? { truncated: true, originalBytes: size } : evidence;
}

export interface EvaluateInput {
  rules: ISeoChecklistRule[];
  ctx: Omit<EvalContext, 'config'>;
  html: string;
  templateVersion: number;
  runId: mongoose.Types.ObjectId;
  pageId: mongoose.Types.ObjectId;
  evaluationMethod: string;
}

/** Decide every rule for one page. Pure apart from reading the context — no network, no database. */
export function evaluateRules(input: EvaluateInput): Array<Omit<ISeoCheckResult, keyof mongoose.Document | 'issueId'> & { ruleId: any }> {
  const { rules, ctx, html } = input;
  const label = PAGE_TYPE_LABELS[ctx.page.pageType] || ctx.page.pageType;
  const now = ctx.now;

  return rules.map((rule) => {
    const base = {
      auditRunId: input.runId, publicPageId: input.pageId, ruleId: rule._id, ruleKey: rule.ruleKey, ruleVersion: rule.version,
      templateVersion: input.templateVersion, category: rule.category, name: rule.name, checkMethod: rule.checkMethod,
      severity: rule.severity, weight: rule.weight, aliasOf: rule.aliasOf || null, expectedValue: rule.expectedValue,
      recommendation: rule.recommendedFixTemplate, evaluationMethod: input.evaluationMethod, checkedAt: now,
    };
    const done = (o: Outcome) => ({ ...base, status: o.status, actualValue: trunc(o.actual, 2000), finding: trunc(o.finding, 2000), evidence: boundEvidence(o.evidence), limitations: trunc(o.limitation, 1000) } as any);

    try {
      if (rule.applicabilityConditions?.length && !rule.applicabilityConditions.includes(ctx.page.pageType as PageType)) {
        return done({ status: 'not_applicable', finding: `This check does not apply to ${label.toLowerCase()}s.` });
      }
      if (rule.isCustom) {
        if (rule.checkMethod === 'manual') return done({ status: 'manual_review', finding: rule.description || 'A person needs to review this.' });
        if (!ctx.snap) return done({ status: 'not_checked', finding: `The page answered ${ctx.fetch.status || 'with no content'}, so its content could not be checked.` });
        return done(customRuleOutcome(rule, html));
      }

      const target = rule.aliasOf || rule.ruleKey;
      const targetDef = RULE_BY_KEY.get(target);
      if (rule.checkMethod === 'manual' || targetDef?.method === 'manual') {
        return done({ status: 'manual_review', finding: `A person needs to judge this: ${rule.description || rule.name}` });
      }
      const ev = EVALUATORS[target];
      if (!ev) return done({ status: 'not_checked', finding: 'No automated check is available for this rule.' });

      if (ev.needs === 'snap' && !ctx.snap) {
        const why = ctx.fetch.status && ctx.fetch.status !== 200
          ? `The page answered ${ctx.fetch.status}, so its content could not be checked.`
          : 'The address did not return an HTML page, so its content could not be checked.';
        return done({ status: 'not_checked', finding: why });
      }
      if (ev.needsRendered && ctx.jsDependent && ctx.modeUsed === 'html') {
        return done({
          status: 'not_checked',
          finding: 'This page’s content is built by JavaScript, so it is not in the server HTML. Run a rendered audit to check it.',
          limitation: 'HTML mode reads only what the server sends before JavaScript runs.',
        });
      }
      return done(ev.run({ ...ctx, config: rule.evaluationConfiguration || {} }));
    } catch (err: any) {
      console.error(`[seo/engine] rule ${rule.ruleKey} threw`, err);
      return done({ status: 'not_checked', finding: 'This check hit an unexpected error and was skipped.' });
    }
  });
}

async function finishFailed(run: ISeoAuditRun, page: ISeoPage | null, type: string, message: string, startedAt: Date, deps: AuditDeps, extra: Partial<ISeoAuditRun> = {}): Promise<ISeoAuditRun> {
  const completedAt = deps.now();
  const updated = await SeoAuditRun.findByIdAndUpdate(run._id, { $set: { status: 'failed', isActive: false, completedAt, durationMs: completedAt.getTime() - startedAt.getTime(), errorDetails: { type, message: message.slice(0, 500) }, ...extra } }, { returnDocument: 'after' });
  if (page) await SeoPage.updateOne({ _id: page._id }, { $set: { auditStatus: 'failed' } });
  return (updated || run) as ISeoAuditRun;
}

/**
 * Run one queued audit end to end. Never throws: any failure becomes a "failed" run with a reason.
 * A page that cannot be fetched is a failed RUN (not an SEO failure); a page that answers 404 is a
 * completed run whose "HTTP status" check fails.
 */
export async function executeAuditRun(runId: string | mongoose.Types.ObjectId, depsOverride: Partial<AuditDeps> = {}): Promise<ISeoAuditRun | null> {
  const deps: AuditDeps = { ...defaultDeps, ...depsOverride };
  const startedAt = deps.now();
  const claimed = await SeoAuditRun.findOneAndUpdate({ _id: runId, status: 'queued' }, { $set: { status: 'running', startedAt } }, { returnDocument: 'after' });
  if (!claimed) return SeoAuditRun.findById(runId); // already taken, or cancelled
  const run = claimed as ISeoAuditRun;
  let page: ISeoPage | null = null;

  try {
    page = await SeoPage.findById(run.publicPageId);
    if (!page) return finishFailed(run, null, 'page_missing', 'The page no longer exists.', startedAt, deps);
    await SeoPage.updateOne({ _id: page._id }, { $set: { auditStatus: 'running' } });

    const settings: ISeoSettings = await getSettings(true);
    const hosts = auditHosts(settings);
    const first = validateUrl(run.url, { allowedHosts: hosts });
    if (!first.ok) return finishFailed(run, page, 'blocked', first.reason || 'This address may not be audited.', startedAt, deps);

    const fetchOpts = { timeoutMs: settings.requestTimeoutMs, maxBytes: settings.maxHtmlBytes, userAgent: settings.userAgent, allowedHosts: hosts };
    const origin = first.url!.origin;
    const limitations: string[] = [];

    // robots.txt first: link probing honours it, and two checks read it.
    const robotsRes = await deps.safeFetch(`${origin}/robots.txt`, { ...fetchOpts, maxBytes: 512 * 1024, accept: 'text/plain,*/*;q=0.5' });
    const robots: EvalContext['robots'] = { checked: true, status: robotsRes.status };
    if (robotsRes.ok && robotsRes.status === 200 && !/<html[\s>]/i.test(robotsRes.body.slice(0, 500))) robots.parsed = parseRobots(robotsRes.body);
    else if (!robotsRes.ok) robots.error = robotsRes.error?.message;
    else if (robotsRes.status !== 404) robots.error = `robots.txt answered ${robotsRes.status}`;
    const uaToken = (settings.userAgent.split(/[\/\s]/)[0] || 'seoaudit').toLowerCase();
    const crawlerAllowed = (u: string) => {
      if (!settings.respectRobotsTxt || !robots.parsed) return true;
      try { const x = new URL(u); return robotsAllows(robots.parsed, x.pathname + x.search, uaToken).allowed; } catch { return false; }
    };

    // The page itself.
    const fetched = await deps.safeFetch(run.url, fetchOpts);
    const hardFail = fetched.error && ['blocked', 'invalid_url', 'timeout', 'network'].includes(fetched.error.type);
    if (hardFail) {
      const snapshot = { statusCode: undefined };
      const r = await finishFailed(run, page, `fetch_${fetched.error!.type}`, fetched.error!.message, startedAt, deps, { snapshot });
      await verifyIssuesForRun(r, [], fetched.error!.message);
      return r;
    }

    let html = fetched.body;
    let modeUsed: 'html' | 'rendered' = 'html';
    let rawSnap: PageSnapshot | null = null;
    const looksHtml = /html|xhtml/i.test(fetched.contentType) || (!fetched.contentType && /<html[\s>]/i.test(html.slice(0, 2000)));
    let snap: PageSnapshot | null = fetched.status === 200 && looksHtml ? parseHtml(html, fetched.finalUrl) : null;

    if (run.auditMode === 'rendered') {
      if (!(settings.renderedModeEnabled && renderingAvailable())) {
        limitations.push('Rendered mode was requested, but no headless browser is enabled on this server, so a standard HTML audit ran instead.');
      } else if (snap) {
        const rendered = await deps.renderPage(run.url, { timeoutMs: Math.max(settings.requestTimeoutMs, 30000), userAgent: settings.userAgent, allowedHosts: hosts });
        if (rendered.ok && rendered.html) {
          rawSnap = snap; html = rendered.html; snap = parseHtml(html, rendered.finalUrl || fetched.finalUrl); modeUsed = 'rendered';
          await recordIntegration('rendering', true);
        } else { await recordIntegration('rendering', false, rendered.error); limitations.push(`Rendered mode failed (${rendered.error || 'unknown error'}); the standard HTML audit ran instead.`); }
      }
    }
    const jsDependent = modeUsed === 'html' && !!snap?.spaShell;
    if (jsDependent) limitations.push('This page builds its content with JavaScript. In HTML mode only what the server sends is audited, so content checks were marked “not checked” rather than failed. Use a rendered audit for a complete result.');

    // Evidence that needs more requests (kept small, polite and capped).
    const pageUrl = fetched.finalUrl;
    const ok200 = fetched.status === 200;
    const sitemapHints = robots.parsed?.sitemaps || [];
    const sitemap = ok200 ? await deps.loadSitemap(origin, sitemapHints, { ...fetchOpts, maxBytes: 8 * 1024 * 1024 }).catch(() => null) : null;
    if (ok200 && !sitemap) limitations.push('No XML sitemap could be read, so sitemap inclusion was not checked.');
    if (!robots.parsed && robots.status !== 404) limitations.push('robots.txt could not be read.');

    const psi: EvalContext['psi'] = {};
    const publicTarget = !allowPrivateHosts() && !/^(localhost|127\.|10\.|192\.168\.)/i.test(first.url!.hostname);
    if (ok200 && settings.pagespeedEnabled && settings.pagespeedStrategies.length) {
      if (!publicTarget) psi.note = 'PageSpeed can only measure public addresses.';
      else {
        const results = await Promise.all(settings.pagespeedStrategies.map((s) => deps.runPageSpeed(pageUrl, s)));
        for (const r of results) psi[r.strategy] = r;
        const bad = results.find((r) => !r.ok);
        await recordIntegration('pagespeed', !bad, bad?.error);
        if (results.some((r) => !r.ok)) limitations.push(`PageSpeed measurement unavailable for ${results.filter((r) => !r.ok).map((r) => r.strategy).join(' and ')}: ${results.find((r) => !r.ok)?.error || 'unknown error'}.`);
      }
    } else if (ok200 && !settings.pagespeedEnabled) psi.note = 'PageSpeed is switched off in the audit settings.';

    let variant: EvalContext['variant'] = { checked: false };
    if (ok200) {
      try {
        const u = new URL(pageUrl);
        if (u.pathname !== '/' && !/\.[a-z0-9]{2,5}$/i.test(u.pathname)) {
          u.pathname = u.pathname.endsWith('/') ? u.pathname.replace(/\/+$/, '') : `${u.pathname}/`;
          // Read the body too: whether the two addresses declare the same canonical decides if this is a problem.
          const v = await deps.safeFetch(u.toString(), fetchOpts);
          const twin = v.ok && v.status === 200 && /html/i.test(v.contentType) ? parseHtml(v.body, v.finalUrl) : null;
          variant = { checked: true, url: u.toString(), status: v.status, finalUrl: v.finalUrl, canonical: twin?.canonicals.find(Boolean) || undefined, error: v.ok ? undefined : v.error?.message };
        }
      } catch { /* variant stays unchecked */ }
    }

    let internalLinks: LinkProbe[] | null = null;
    let externalLinks: LinkProbe[] | null = null;
    let images: ImageProbe[] | null = null;
    const toProbe = (r: Awaited<ReturnType<typeof probeUrl>>, url: string): LinkProbe => ({ url, status: r.status, finalUrl: r.finalUrl, redirects: r.redirects.length, error: r.error?.message });
    if (snap && !jsDependent) {
      const probeOpts = { timeoutMs: Math.min(settings.requestTimeoutMs, 10000), userAgent: settings.userAgent };
      if (settings.checkInternalLinks) {
        const targets = pickProbeTargets(snap, pageUrl, 'internal', settings.maxInternalLinksChecked, (u) => !crawlerAllowed(u));
        internalLinks = await mapLimit(targets, 4, async (u) => { await deps.sleep(settings.requestDelayMs); return toProbe(await deps.probeUrl(u, probeOpts), u); });
      }
      if (settings.checkExternalLinks) {
        const targets = pickProbeTargets(snap, pageUrl, 'external', settings.maxExternalLinksChecked, () => false);
        externalLinks = await mapLimit(targets, 4, async (u) => { await deps.sleep(settings.requestDelayMs); return toProbe(await deps.probeUrl(u, probeOpts), u); });
      }
      const imgTargets = [...new Set(snap.images.map((i) => i.abs).filter((u): u is string => !!u && /^https?:/i.test(u)))].slice(0, settings.maxImagesChecked);
      if (settings.maxImagesChecked > 0) {
        images = await mapLimit(imgTargets, 4, async (u) => {
          await deps.sleep(settings.requestDelayMs);
          const r = await deps.probeUrl(u, { ...probeOpts, accept: 'image/*,*/*;q=0.5' });
          return { url: u, status: r.status, bytes: Number(r.headers['content-length']) || 0, contentType: r.contentType, error: r.error?.message };
        });
      }
    }

    // Decide every rule.
    const { template, rules } = await loadActiveRules(page.pageType);
    const site = await buildSiteIndex(page);
    const ctx: Omit<EvalContext, 'config'> = {
      page: { path: page.path, title: page.title, pageType: page.pageType, source: page.source, targetKeyword: page.targetKeyword, secondaryKeywords: page.secondaryKeywords || [] },
      url: run.url, pageUrl, fetch: fetched, snap, rawSnap, jsDependent, modeUsed, robots, sitemap, psi, site,
      internalLinks, externalLinks, images, variant, now: deps.now(),
    };
    const evaluated = evaluateRules({ rules, ctx, html, templateVersion: template.version, runId: run._id as mongoose.Types.ObjectId, pageId: page._id as mongoose.Types.ObjectId, evaluationMethod: modeUsed });
    const docs = (await SeoCheckResult.insertMany(evaluated)) as unknown as ISeoCheckResult[];
    const summary = computeScore(docs);

    if (internalLinks && snap && new Set(snap.links.filter((l) => l.internal && l.abs).map((l) => stripHash(l.abs!))).size > internalLinks.length) limitations.push(`Only ${internalLinks.length} internal links were checked (the page has more).`);

    const completedAt = deps.now();
    const snapshot = toSnapshotSummary(snap, fetched.status);
    const updated = (await SeoAuditRun.findByIdAndUpdate(run._id, {
      $set: {
        status: 'completed', isActive: false, completedAt, durationMs: completedAt.getTime() - startedAt.getTime(),
        finalUrl: pageUrl, modeUsed, templateId: template._id, templateVersion: template.version, scoringPolicyVersion: SCORING_POLICY_VERSION,
        score: summary.score,
        summary: { evaluated: summary.evaluated, passed: summary.passed, failed: summary.failed, warnings: summary.warnings, manualReviews: summary.manualReviews, notApplicable: summary.notApplicable, notChecked: summary.notChecked, passedWeight: summary.passedWeight, evaluatedWeight: summary.evaluatedWeight, total: summary.total },
        http: { status: fetched.status, redirects: fetched.redirects, timeMs: fetched.timeMs, bytes: fetched.bytes, contentType: fetched.contentType },
        performanceData: { mobile: psi.mobile, desktop: psi.desktop, note: psi.note },
        limitations, snapshot, pageType: page.pageType,
      },
    }, { returnDocument: 'after' })) as ISeoAuditRun;

    await SeoPage.updateOne({ _id: page._id }, {
      $set: {
        latestAuditRunId: run._id, latestSeoScore: summary.score, lastAuditedAt: completedAt, auditStatus: 'completed',
        latestSummary: { evaluated: summary.evaluated, passed: summary.passed, failed: summary.failed, warnings: summary.warnings, manualReviews: summary.manualReviews, notApplicable: summary.notApplicable, notChecked: summary.notChecked },
        latestSnapshot: { statusCode: fetched.status, title: snap?.title, titleHash: snap?.titleHash, metaDescription: snap?.metaDescription, descHash: snap?.descHash, h1: snap?.h1s[0], canonical: snap?.canonicals[0], robots: snap?.robotsMeta.join('; '), wordCount: snap?.wordCount, bodyHash: snap?.bodyHash },
      },
    });

    await syncIssuesForRun(updated, docs, settings);
    await verifyIssuesForRun(updated, docs);
    await refreshPageIssueCounts(page._id as mongoose.Types.ObjectId);
    // Save this audit's full report to S3. Like the purge below, a failure here must never fail the audit.
    try { await storeRunReport(updated, page, docs); } catch (err) { console.error('[seo/report] could not store the report in S3', err); }
    // Keep full results for the newest audits of this page only; a failure here must never fail the audit itself.
    try { await purgeOldRunDetails(page._id as mongoose.Types.ObjectId); } catch (err) { console.error('[seo/retention] could not remove old audit details', err); }
    return updated;
  } catch (err: any) {
    console.error('[seo/engine] audit crashed', err);
    return finishFailed(run, page, 'internal', String(err?.message || err), startedAt, deps);
  }
}
