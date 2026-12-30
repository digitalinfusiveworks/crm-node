import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateTriggerConfig, validateForPublish, normalizeDisplayRules, normalizeTargeting, normalizeFields,
  normalizeContent, normalizeSettings, defaultSettings, matchesPages, matchesUtm, validateSubmission,
  parsePhone, resolveLeadSource, isOriginAllowed, detectDevice, detectBrowser, isLikelyBot, referrerHost,
  extractIdentity, safeUrl, systemTemplateSeeds, normalizeCrm, normalizeFrequency, istDateKey, conversionRate,
  unsafePatternReason, safePattern, LIMITS, isPrivateAddress, webhookUrlProblem,
} from '../src/config/popupForms';
import { sanitizeCustomHtml, isCampaignLive, buildPublicPopup, contentHash } from '../src/services/popupFormService';
import { isAppOrigin } from '../src/controllers/publicPopupForms';
import { uniqueFieldHeaders } from '../src/controllers/popupSubmissions';

const delay = (value: unknown, unit = 'seconds') => normalizeDisplayRules({ trigger: 'time_delay', triggerConfig: { value, unit } });

// ─── Time delay (handover §9.2 + acceptance criteria) ───────────────────────

test('time delay accepts any positive whole number of seconds or minutes', () => {
  for (const v of [5, 10, 12, 15, 30, 60]) assert.deepEqual(validateTriggerConfig(delay(v), 3600), []);
  assert.deepEqual(validateTriggerConfig(delay(2, 'minutes'), 3600), []);
});

test('time delay rejects decimals, zero, negatives, non-numbers and values over the limit', () => {
  const msg = (r: any) => validateTriggerConfig(r, 3600).map((i) => i.message).join('|');
  assert.match(msg(delay(12.5)), /whole number/);
  assert.match(msg(delay(0)), /greater than 0/);
  assert.match(msg(delay(-3)), /greater than 0/);
  assert.match(msg(delay('abc')), /must be a number/);
  assert.match(msg(delay(61, 'minutes')), /can't be longer than 1 hour/);
  // the workspace limit is configurable
  assert.deepEqual(validateTriggerConfig(delay(90, 'minutes'), 7200), []);
});

test('scroll depth must be 1–100 and click triggers need a selector', () => {
  const sd = (p: unknown) => validateTriggerConfig(normalizeDisplayRules({ trigger: 'scroll_depth', triggerConfig: { percentage: p } }), 3600);
  assert.equal(sd(50).length, 0);
  assert.equal(sd(0).length, 1);
  assert.equal(sd(101).length, 1);
  assert.equal(sd(33.3).length, 1);
  const btn = (mode: string, value = '') => validateTriggerConfig(normalizeDisplayRules({ trigger: 'button_click', triggerConfig: { mode, value } }), 3600);
  assert.equal(btn('data_attribute').length, 0); // slug-based, nothing to type
  assert.equal(btn('element_id').length, 1);
  assert.equal(btn('css_selector', '.cta').length, 0);
  assert.equal(btn('css_selector', 'a[href="x"').length, 1); // unbalanced
  const el = (selector: string) => validateTriggerConfig(normalizeDisplayRules({ trigger: 'element_click', triggerConfig: { selector } }), 3600);
  assert.equal(el('').length, 1);
  assert.equal(el('#hero img').length, 0);
});

// ─── Publish validation (handover §35) ──────────────────────────────────────

function validPopup(): any {
  return {
    name: 'Exit intent demo',
    content: normalizeContent({ blocks: [{ type: 'heading', text: 'Wait!' }, { type: 'form', submitText: 'Go' }] }, { allowHtml: false }),
    fields: normalizeFields([{ type: 'first_name', label: 'Name', required: true }, { type: 'email', label: 'Email', required: true }]),
    displayRules: delay(10),
    targeting: normalizeTargeting({}),
    success: { action: 'message', message: 'Thanks' },
    crm: normalizeCrm({}),
    notifications: {},
  };
}

test('a complete popup passes publish validation', () => {
  assert.deepEqual(validateForPublish(validPopup(), { maxDelaySeconds: 3600 }), []);
});

test('publish validation catches every missing piece', () => {
  const sections = (p: any) => validateForPublish(p, { maxDelaySeconds: 3600 }).map((i) => i.section);
  const p1 = validPopup(); p1.name = '  ';
  assert.ok(sections(p1).includes('basic'));
  const p2 = validPopup(); p2.content = { blocks: [] }; p2.fields = [];
  assert.ok(sections(p2).includes('content'));
  const p3 = validPopup(); p3.fields = [];
  assert.ok(sections(p3).includes('content'));
  const p4 = validPopup(); p4.fields = p4.fields.map((f: any) => ({ ...f, required: false }));
  assert.ok(sections(p4).includes('content'));
  const p5 = validPopup(); p5.displayRules = delay(0);
  assert.ok(sections(p5).includes('display'));
  const p6 = validPopup(); p6.success = { action: 'redirect', redirectUrl: '' };
  assert.ok(sections(p6).includes('publish'));
  const p7 = validPopup(); p7.fields = normalizeFields([{ type: 'message', label: 'Msg', required: true }]);
  assert.ok(sections(p7).includes('crm')); // CRM on but no email/phone/name mapping
  const p8 = validPopup(); p8.crm = normalizeCrm({ assignment: { mode: 'user' } });
  assert.ok(sections(p8).includes('crm'));
  const p9 = validPopup(); p9.targeting = normalizeTargeting({ pages: { mode: 'rules', rules: [] } });
  assert.ok(sections(p9).includes('display'));
});

// ─── Page / UTM targeting (handover §10, §12) ───────────────────────────────

test('page targeting operators', () => {
  const t = (rules: any[], match = 'any') => normalizeTargeting({ pages: { mode: 'rules', match, rules } }).pages;
  assert.equal(matchesPages(t([{ operator: 'equals', value: '/pricing' }]), 'https://a.com/pricing/'), true);
  assert.equal(matchesPages(t([{ operator: 'equals', value: '/pricing' }]), 'https://a.com/pricing/team'), false);
  assert.equal(matchesPages(t([{ operator: 'starts_with', value: '/services' }]), 'https://a.com/services/seo'), true);
  assert.equal(matchesPages(t([{ operator: 'contains', value: 'pricing' }]), 'https://a.com/plans?ref=pricing'), true);
  assert.equal(matchesPages(t([{ operator: 'not_contains', value: 'checkout' }]), 'https://a.com/checkout'), false);
  // "not contains" is always an exclusion, even under "any"
  const combo = t([{ operator: 'contains', value: 'pricing' }, { operator: 'not_contains', value: 'admin' }], 'any');
  assert.equal(matchesPages(combo, 'https://a.com/admin/pricing'), false);
  assert.equal(matchesPages(combo, 'https://a.com/pricing'), true);
  assert.equal(matchesPages(normalizeTargeting({}).pages, 'https://a.com/anything'), true);
});

test('UTM targeting', () => {
  const u = (rules: any[], match = 'all') => normalizeTargeting({ utm: { match, rules } }).utm;
  assert.equal(matchesUtm(u([{ param: 'utm_source', operator: 'equals', value: 'facebook' }]), { utm_source: 'Facebook' }), true);
  assert.equal(matchesUtm(u([{ param: 'utm_source', operator: 'equals', value: 'facebook' }, { param: 'utm_campaign', operator: 'equals', value: 'summer_offer' }]), { utm_source: 'facebook' }), false);
  assert.equal(matchesUtm(u([{ param: 'utm_source', operator: 'equals', value: 'facebook' }, { param: 'utm_source', operator: 'equals', value: 'google' }], 'any'), { utm_source: 'google' }), true);
  assert.equal(matchesUtm(u([{ param: 'utm_medium', operator: 'not_equals', value: 'cpc' }]), {}), true);
});

// ─── Submissions (handover §33) ─────────────────────────────────────────────

test('submission validation cleans input and rejects bad values', () => {
  const fields = normalizeFields([
    { id: 'f1', type: 'first_name', label: 'Name', required: true },
    { id: 'f2', type: 'email', label: 'Email', required: true },
    { id: 'f3', type: 'dropdown', label: 'Size', options: ['1-10', '11-50'] },
    { id: 'f4', type: 'checkbox', label: 'Interests', options: ['SEO', 'Ads'] },
    { id: 'f5', type: 'custom', label: 'Code', validation: { pattern: '^[A-Z]{3}$', patternMessage: 'Three capitals' } },
  ]);
  const ok = validateSubmission(fields, { f1: '  Priya\u0000 ', f2: 'PRIYA@Acme.co', f3: '1-10', f4: ['SEO'], extra: 'dropped' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.clean, { f1: 'Priya', f2: 'priya@acme.co', f3: '1-10', f4: ['SEO'] });
  const bad = validateSubmission(fields, { f2: 'nope', f3: 'Other', f4: ['Hacking'], f5: 'abc' });
  assert.equal(bad.ok, false);
  assert.deepEqual(Object.keys(bad.errors).sort(), ['f1', 'f2', 'f3', 'f4', 'f5']);
  assert.equal(bad.errors.f5, 'Three capitals');
  const blocked = validateSubmission(fields, { f1: 'x', f2: 'a@mailinator.com' }, { blockedEmailDomains: ['mailinator.com'] });
  assert.ok(blocked.errors.f2);
});

test('identity + phone parsing for the CRM', () => {
  const fields = normalizeFields([
    { id: 'a', type: 'first_name', label: 'First' }, { id: 'b', type: 'last_name', label: 'Last' },
    { id: 'c', type: 'email', label: 'Email' }, { id: 'd', type: 'phone', label: 'Phone', defaultCountry: 'IN' },
  ]);
  const id = extractIdentity(fields, { a: 'Rahul', b: 'Verma', c: 'R@X.IN', d: '98765 43210' });
  assert.deepEqual({ name: id.name, email: id.email }, { name: 'Rahul Verma', email: 'r@x.in' });
  assert.deepEqual(parsePhone('+91 98765 43210'), { iso: 'IN', national: '9876543210' });
  assert.deepEqual(parsePhone('098765 43210', 'IN'), { iso: 'IN', national: '9876543210' });
  assert.equal(parsePhone('12345', 'IN'), null);
});

test('lead source from UTM / referrer', () => {
  assert.equal(resolveLeadSource('auto', { utmSource: 'facebook', utmMedium: 'cpc' }), 'Meta Ads');
  assert.equal(resolveLeadSource('auto', { utmSource: 'google', utmMedium: 'cpc' }), 'Google Ads');
  assert.equal(resolveLeadSource('auto', { utmSource: 'linkedin' }), 'LinkedIn');
  assert.equal(resolveLeadSource('auto', { referrerHost: 'google.com' }), 'SEO (Organic Search)');
  assert.equal(resolveLeadSource('auto', {}), 'Website (Direct)');
  assert.equal(resolveLeadSource('Contact Form', { utmSource: 'facebook' }), 'Contact Form');
});

test('security helpers: origins, bots, URLs, HTML', () => {
  assert.equal(isOriginAllowed('https://evil.com', []), true); // no list = any
  assert.equal(isOriginAllowed('https://www.acme.com', ['acme.com']), true);
  assert.equal(isOriginAllowed('https://shop.acme.com', ['*.acme.com']), true);
  assert.equal(isOriginAllowed('https://acme.com.evil.io', ['acme.com']), false);
  assert.equal(isOriginAllowed(undefined, ['acme.com']), false);
  assert.equal(isLikelyBot('Mozilla/5.0 HeadlessChrome/141'), true);
  assert.equal(isLikelyBot('Mozilla/5.0 (Windows NT 10.0) Chrome/141 Safari/537.36'), false);
  assert.equal(detectDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile/15E148'), 'mobile');
  assert.equal(detectDevice('Mozilla/5.0 (iPad; CPU OS 17_0)'), 'tablet');
  assert.equal(detectBrowser('Mozilla/5.0 Chrome/141 Safari/537.36 Edg/141'), 'Edge');
  assert.equal(referrerHost('https://www.google.com/search?q=x'), 'google.com');
  assert.equal(referrerHost('https://acme.com/a', 'www.acme.com'), ''); // internal navigation = direct
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('//evil.com'), '');
  assert.equal(safeUrl('/thank-you'), '/thank-you');
  const html = sanitizeCustomHtml('<p onclick="x()">Hi</p><script>alert(1)</script><a href="javascript:1">x</a><iframe src="//e"></iframe><style>@import url(x);p{color:red}</style>');
  assert.ok(!/script|onclick|javascript|iframe|@import/i.test(html), html);
  assert.ok(html.includes('<p>Hi</p>'));
});

test('custom HTML blocks are dropped unless the workspace allows them', () => {
  const blocks = [{ type: 'html', html: '<b>x</b>' }, { type: 'form' }, { type: 'form' }];
  assert.equal(normalizeContent({ blocks }, { allowHtml: false }).blocks.length, 1); // html dropped, second form dropped
  assert.equal(normalizeContent({ blocks }, { allowHtml: true }).blocks.length, 2);
});

test('settings keep the CAPTCHA secret when a blank one is posted', () => {
  const current = normalizeSettings({ spam: { captcha: { enabled: true, siteKey: 's', secretKey: 'SECRET' } } }, defaultSettings());
  const next = normalizeSettings({ spam: { captcha: { secretKey: '' } } }, current);
  assert.equal(next.spam.captcha.secretKey, 'SECRET');
  assert.equal(normalizeSettings({ limits: { maxDelaySeconds: 999999 } }).limits.maxDelaySeconds, 86400);
  assert.deepEqual(normalizeSettings({ publishing: { allowedDomains: ['https://Acme.com/path', 'bad domain', '*.acme.io'] } }).publishing.allowedDomains, ['acme.com', '*.acme.io']);
});

test('campaign windows gate popups', () => {
  const now = new Date('2026-10-01T10:00:00Z');
  assert.equal(isCampaignLive(null, now), true);
  assert.equal(isCampaignLive({ status: 'paused' }, now), false);
  assert.equal(isCampaignLive({ status: 'active', startAt: new Date('2026-10-02') }, now), false);
  assert.equal(isCampaignLive({ status: 'active', endAt: new Date('2026-09-30') }, now), false);
  assert.equal(isCampaignLive({ status: 'active', startAt: new Date('2026-09-01'), endAt: new Date('2026-10-31') }, now), true);
});

test('public config never leaks private settings', () => {
  const pub: any = buildPublicPopup({
    _id: 'x', slug: 's', type: 'custom', version: 2,
    fields: normalizeFields([{ type: 'email', label: 'E', crmField: 'email' }]),
    crm: { tags: ['secret'] }, notifications: { automation: { webhook: { secret: 'k' } } }, workspaceId: 'w',
  } as any);
  for (const k of ['crm', 'notifications', 'workspaceId', 'stats']) assert.equal(k in pub, false, k);
  assert.equal('crmField' in pub.fields[0], false);
});

test('misc: templates, frequency, dedupe hash, IST date key', () => {
  const seeds = systemTemplateSeeds();
  assert.equal(seeds.length, 10);
  assert.deepEqual(seeds.map((s) => s.name), ['Start from Scratch', 'Newsletter Signup', 'Exit Intent', 'Discount / Offer', 'Demo Request', 'Contact Us', 'Download Resource', 'Free Consultation', 'Announcement', 'Lead Capture']);
  assert.equal(normalizeFrequency({ mode: 'after_visits', visits: 0 }).visits, 1);
  assert.equal(contentHash('p', { a: '1', b: '2' }), contentHash('p', { b: '2', a: '1' }));
  assert.equal(istDateKey(new Date('2026-09-29T20:00:00Z')), '2026-09-30'); // 01:30 IST next day

  assert.equal(conversionRate(200, 11), 5.5);
  assert.equal(conversionRate(0, 3), 0);
  assert.equal(conversionRate(1, 2), 100); // capped when a view went unrecorded
});

test('field patterns that can backtrack catastrophically are rejected', () => {
  // Unsafe: a repeated group that itself repeats or alternates, and back-references.
  for (const p of ['^(a+)+$', '^([a-zA-Z]+\\s?)+$', '(a|aa)*b', '(\\w*)*', '^(\\d+){2,}$', '(a+){3}', '(x+x+)+y', '^((ab)*)+$', '(a)\\1', '(?:a+)+']) {
    assert.ok(unsafePatternReason(p), `should reject ${p}`);
    assert.equal(safePattern(p), '');
  }
  // Safe: everyday patterns keep working.
  for (const p of ['^[A-Za-z ]+$', '^[A-Z]{3}\\d{4}$', '^\\d{6}$', '^(\\+91)?[6-9]\\d{9}$', '^[a-z0-9._-]+$', '^(ab)?c+$', '^(a|b)c$', '^([A-Z]{2})-\\d+$', '[(+*)]+', '^(?:https?://)?[a-z.]+$']) {
    assert.equal(unsafePatternReason(p), '', `should accept ${p}`);
    assert.equal(safePattern(p), p);
  }
  assert.match(unsafePatternReason('(a'), /valid regular expression/);
});

test('an unsafe pattern is dropped on save and never run on submit', () => {
  const [f] = normalizeFields([{ type: 'first_name', label: 'Name', required: true, validation: { pattern: '^([a-zA-Z]+\\s?)+$' } }]);
  assert.equal(f.validation.pattern, '');
  // A snapshot stored before the fix still holds it — submit must not hang.
  const legacy = { ...f, validation: { ...f.validation, pattern: '^([a-zA-Z]+\\s?)+$' } };
  const t0 = Date.now();
  const r = validateSubmission([legacy], { [f.id]: 'abcdefghijklmnopqrstuvwxyzabcdefghij1' });
  assert.ok(Date.now() - t0 < 200, 'validation returned quickly');
  assert.equal(r.ok, true);
  // Safe patterns still validate, and very long input is refused instead of scanned.
  const zip = { ...f, validation: { ...f.validation, pattern: '^\\d{6}$', patternMessage: 'Enter a 6-digit PIN' } };
  assert.equal(validateSubmission([zip], { [f.id]: '560001' }).ok, true);
  assert.equal(validateSubmission([zip], { [f.id]: 'abc' }).errors[f.id], 'Enter a 6-digit PIN');
  assert.equal(validateSubmission([zip], { [f.id]: '1'.repeat(LIMITS.maxPatternInputLength + 1) }).ok, false);
  // Publish validation names a bad pattern left in an old draft.
  const issues = validateForPublish({ name: 'x', content: { blocks: [{ type: 'form' }] }, fields: [legacy], displayRules: { trigger: 'page_load', triggerConfig: {} }, targeting: { devices: ['desktop'] } }, { maxDelaySeconds: 3600 });
  assert.ok(issues.some((i) => /repeats a group/.test(i.message)));
});

test('consent cannot be required without consent text', () => {
  const { blocks: [b] } = normalizeContent({ blocks: [{ type: 'form', consentText: '   ', consentRequired: true }] }, { allowHtml: false });
  assert.equal(b.consentRequired, false);
  const { blocks: [b2] } = normalizeContent({ blocks: [{ type: 'form', consentText: 'I agree to the privacy policy', consentRequired: true }] }, { allowHtml: false });
  assert.equal(b2.consentRequired, true);
  // An old draft stored with the bad combination is reported at publish.
  const fields = normalizeFields([{ type: 'email', label: 'Email', required: true }]);
  const issues = validateForPublish({ name: 'x', content: { blocks: [{ type: 'form', consentRequired: true, consentText: '' }] }, fields, displayRules: { trigger: 'page_load', triggerConfig: {} }, targeting: { devices: ['desktop'] }, success: { action: 'message', message: 'ok' }, crm: { enabled: false } }, { maxDelaySeconds: 3600 });
  assert.ok(issues.some((i) => /no consent text/.test(i.message)), JSON.stringify(issues));
});

test('webhooks are refused for private and internal addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '[::1]']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '100.128.0.1', '2606:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  for (const url of ['https://localhost/hook', 'https://127.0.0.1/x', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/x', 'https://10.0.0.5:8443/x', 'https://intranet/x', 'https://db.internal/x', 'https://printer.local/x', 'http://example.com/x', 'https://u:p@example.com/x']) {
    assert.ok(webhookUrlProblem(url), `should refuse ${url}`);
  }
  assert.equal(webhookUrlProblem('https://hooks.zapier.com/hooks/catch/123/abc'), '');
  assert.equal(webhookUrlProblem('https://8.8.8.8/x'), '');
  const base = { name: 'x', content: { blocks: [{ type: 'heading', text: 'Hi' }] }, fields: [], displayRules: { trigger: 'page_load', triggerConfig: {} }, targeting: { devices: ['desktop'] } };
  const bad = validateForPublish({ ...base, notifications: { automation: { webhook: { enabled: true, url: 'https://169.254.169.254/x' } } } }, { maxDelaySeconds: 3600 });
  assert.ok(bad.some((i) => i.section === 'notifications' && /private|internal/.test(i.message)), JSON.stringify(bad));
  const good = validateForPublish({ ...base, notifications: { automation: { webhook: { enabled: true, url: 'https://hooks.example.com/x' } } } }, { maxDelaySeconds: 3600 });
  assert.ok(!good.some((i) => i.section === 'notifications'));
});

test('localhost is only a trusted origin outside production', () => {
  assert.equal(isAppOrigin('http://localhost:3000', { NODE_ENV: 'development' } as any), true);
  assert.equal(isAppOrigin('http://localhost:3000', { NODE_ENV: 'production' } as any), false);
  assert.equal(isAppOrigin('http://127.0.0.1:5173', { NODE_ENV: 'production' } as any), false);
  assert.equal(isAppOrigin('https://app.cubigent.com', { NODE_ENV: 'production', PUBLIC_APP_URL: 'https://app.cubigent.com' } as any), true);
  assert.equal(isAppOrigin('https://crm.keywordsfly.com', { NODE_ENV: 'production' } as any), true);
  assert.equal(isAppOrigin('https://evil.com', { NODE_ENV: 'production', PUBLIC_APP_URL: 'https://app.cubigent.com' } as any), false);
  // A workspace can still allow localhost explicitly.
  assert.equal(isOriginAllowed('http://localhost:3000', normalizeSettings({ publishing: { allowedDomains: ['localhost:3000'] } }).publishing.allowedDomains), true);
});

test('CSV export never repeats a column name', () => {
  const fixed = ['Submitted At', 'Name', 'Email', 'Phone', 'Company', 'Tags'];
  assert.deepEqual(
    uniqueFieldHeaders(['First name', 'Company', 'Phone', 'Email', 'Email', 'Team size', 'company'], fixed),
    ['First name', 'Company (form)', 'Phone (form)', 'Email (form)', 'Email (form 2)', 'Team size', 'company (form 2)'],
  );
});