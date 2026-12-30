/**
 * Pure rules behind website popups (src/config/popupForms.ts): ReDoS-safe
 * field patterns, webhook SSRF guards, content-block normalisation, trigger
 * validation, page / UTM targeting, origin allow-lists, phone parsing and
 * lead-source attribution.
 */
import * as P from '../../../src/config/popupForms';

describe('config/popupForms — field patterns', () => {
  it.each([
    ['', ''], ['^[A-Za-z ]+$', ''], ['^\\d{6}$', ''], ['(?:ab)?c', ''],
    ['(?<year>\\d{4})-\\d{2}', ''], ['[(+*)]+', ''], ['(a|b)?', ''],
  ])('TC-UNIT-POPUPR-001 safe pattern %j is accepted', (pattern, reason) => {
    expect(P.unsafePatternReason(pattern)).toBe(reason);
    expect(P.safePattern(pattern)).toBe(pattern);
  });

  it.each([
    ['(a+)+', /repeats a group/], ['(a|aa)*', /repeats a group/], ['((ab)*){2,}', /repeats a group/],
    ['(x{2})+', /repeats a group/], ['(a)\\1', /Back-references/], ['([', /valid regular expression/], ['a'.repeat(301), /too long/],
  ])('TC-UNIT-POPUPR-002 dangerous pattern %j is refused', (pattern, reason) => {
    expect(P.unsafePatternReason(pattern)).toMatch(reason);
    expect(P.safePattern(pattern)).toBe('');
  });

  it('TC-UNIT-POPUPR-003 non-string patterns are treated as empty', () => {
    expect(P.safePattern(42)).toBe('');
    expect(P.safePattern(undefined)).toBe('');
  });
});

describe('config/popupForms — webhook SSRF guards', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '192.0.0.5', '198.18.0.1', '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '[::1]'])(
    'TC-UNIT-POPUPR-010 %s is private', (ip) => expect(P.isPrivateAddress(ip)).toBe(true));

  it.each(['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', 'example.com', ''])(
    'TC-UNIT-POPUPR-011 %j is not private', (ip) => expect(P.isPrivateAddress(ip)).toBe(false));

  it.each([
    ['not a url', /not a valid address/], ['http://hooks.example.com/x', /https/], ['https://u:p@hooks.example.com', /username or password/],
    ['https://localhost/x', /internal/], ['https://svc.internal/x', /internal/], ['https://printer.local/x', /internal/],
    ['https://intranet/x', /internal/], ['https://10.0.0.5/x', /private or internal IP/], ['https://[::1]/x', /private or internal IP/],
  ])('TC-UNIT-POPUPR-012 webhook %s is refused', (url, msg) => expect(P.webhookUrlProblem(url)).toMatch(msg));

  it('TC-UNIT-POPUPR-013 a public https webhook is allowed', () => {
    expect(P.webhookUrlProblem('https://hooks.zapier.com/abc')).toBe('');
  });
});

describe('config/popupForms — content blocks', () => {
  const norm = (raw: any, allowHtml = false) => P.normalizeBlock(raw, { allowHtml });

  it('TC-UNIT-POPUPR-020 every block type is normalised with safe defaults', () => {
    expect(norm({ type: 'heading', text: 'Hi', size: 999, color: 'red' })).toMatchObject({ type: 'heading', size: 64, color: '' });
    expect(norm({ type: 'text', text: 'Body', align: 'left' })).toMatchObject({ align: 'left', size: 15 });
    expect(norm({ type: 'image', url: 'javascript:alert(1)', link: '/pricing', width: 5 })).toMatchObject({ url: '', link: '/pricing', width: 10 });
    expect(norm({ type: 'video', url: 'https://cdn.test/v.mp4', autoplay: true })).toMatchObject({ autoplay: true });
    expect(norm({ type: 'icon', icon: 'skull' })).toMatchObject({ icon: 'gift' });
    expect(norm({ type: 'divider', thickness: 20 })).toMatchObject({ color: '#e4e6ef', thickness: 8 });
    expect(norm({ type: 'form', consentRequired: true })).toMatchObject({ submitText: 'Submit', consentRequired: false });
    expect(norm({ type: 'form', consentRequired: true, consentText: 'I agree' })).toMatchObject({ consentRequired: true });
    expect(norm({ type: 'button', action: 'teleport', url: '//evil.test' })).toMatchObject({ text: 'Learn more', action: 'url', url: '' });
    expect(norm({ type: 'countdown', endAt: 'not a date' })).toMatchObject({ endAt: '', expiredText: 'This offer has ended' });
    expect(norm({ type: 'countdown', endAt: '2030-01-01T00:00:00Z' }).endAt).toBe('2030-01-01T00:00:00.000Z');
  });

  it('TC-UNIT-POPUPR-021 custom HTML blocks require the workspace opt-in', () => {
    expect(norm({ type: 'html', html: '<b>x</b>' })).toBeNull();
    expect(norm({ type: 'html', html: '<b>x</b>' }, true)).toMatchObject({ html: '<b>x</b>' });
    expect(norm(null)).toBeNull();
    expect(norm('text')).toBeNull();
  });

  it('TC-UNIT-POPUPR-022 safeUrl only allows http(s) and site-relative paths', () => {
    expect(P.safeUrl('https://a.test')).toBe('https://a.test');
    expect(P.safeUrl('/x')).toBe('/x');
    expect(P.safeUrl('/x', false)).toBe('');
    expect(P.safeUrl('data:text/html,1')).toBe('');
    expect(P.safeUrl(5)).toBe('');
    expect(P.safeUrl('   ')).toBe('');
  });
});

describe('config/popupForms — triggers', () => {
  const rules = (trigger: string, triggerConfig: any) => P.normalizeDisplayRules({ trigger, triggerConfig });
  const issues = (trigger: string, tc: any, max = 3600) => P.validateTriggerConfig(rules(trigger, tc), max).map((i) => i.message);

  it('TC-UNIT-POPUPR-030 trigger configs are normalised per type', () => {
    expect(rules('exit_intent', { minTimeOnPage: -5, mobileFallback: 'nope' }).triggerConfig).toMatchObject({ desktop: true, minTimeOnPage: 0, mobileFallback: 'scroll_up' });
    expect(rules('button_click', { mode: 'element_id', value: ' cta ' }).triggerConfig).toMatchObject({ mode: 'element_id', value: 'cta', preventDefault: true });
    expect(rules('element_click', { selector: '.x' }).triggerConfig).toMatchObject({ selector: '.x', preventDefault: false });
    expect(rules('scroll_depth', { percentage: '50' }).triggerConfig).toEqual({ percentage: 50 });
    expect(P.normalizeDisplayRules(null).trigger).toBe(P.defaultDisplayRules().trigger);
  });

  it('TC-UNIT-POPUPR-031 delay, scroll and click triggers are validated', () => {
    expect(issues('time_delay', { value: 'x' })).toEqual(['Delay must be a number']);
    expect(issues('time_delay', { value: 1.5 })).toEqual([expect.stringMatching(/whole number/)]);
    expect(issues('time_delay', { value: 0 })).toEqual(['Delay must be greater than 0']);
    expect(issues('time_delay', { value: 2, unit: 'minutes' }, 60)).toEqual(["Delay can't be longer than 1 minute"]);
    expect(issues('time_delay', { value: 10 })).toEqual([]);
    expect(issues('scroll_depth', { percentage: 150 })).toHaveLength(1);
    expect(issues('button_click', { mode: 'element_id', value: '' })).toEqual([expect.stringMatching(/element ID/)]);
    expect(issues('button_click', { mode: 'css_selector', value: '' })).toEqual([expect.stringMatching(/CSS selector/)]);
    expect(issues('button_click', { mode: 'css_selector', value: 'a[href' })).toEqual([expect.stringMatching(/valid CSS selector/)]);
    expect(issues('button_click', { mode: 'data_attribute' })).toEqual([]);
    expect(issues('element_click', { selector: '' })).toHaveLength(1);
    expect(issues('element_click', { selector: 'div{}' })).toHaveLength(1);
    expect(issues('element_click', { selector: "a[title='x']" })).toEqual([]);
    expect(issues('exit_intent', {})).toEqual([]);
  });

  it('TC-UNIT-POPUPR-032 formatSeconds picks the largest whole unit', () => {
    expect(P.formatSeconds(3600)).toBe('1 hour');
    expect(P.formatSeconds(7200)).toBe('2 hours');
    expect(P.formatSeconds(120)).toBe('2 minutes');
    expect(P.formatSeconds(45)).toBe('45 seconds');
  });
});

describe('config/popupForms — targeting', () => {
  const pages = (match: 'any' | 'all', rules: any[]) => ({ mode: 'rules', match, rules } as any);

  it('TC-UNIT-POPUPR-040 page rules: equals / starts_with / contains; exclusions always apply', () => {
    const url = 'https://acme.test/pricing/';
    expect(P.matchesPages({ mode: 'all', match: 'any', rules: [] } as any, url)).toBe(true);
    expect(P.matchesPages(pages('any', [{ operator: 'equals', value: '/pricing' }]), url)).toBe(true);
    expect(P.matchesPages(pages('any', [{ operator: 'starts_with', value: '/pri' }]), url)).toBe(true);
    expect(P.matchesPages(pages('any', [{ operator: 'equals', value: 'https://acme.test/pricing/' }]), url)).toBe(true);
    expect(P.matchesPages(pages('all', [{ operator: 'contains', value: 'pricing' }, { operator: 'equals', value: '/blog' }]), url)).toBe(false);
    expect(P.matchesPages(pages('any', [{ operator: 'contains', value: 'pricing' }, { operator: 'not_contains', value: 'acme' }]), url)).toBe(false);
    expect(P.matchesPages(pages('any', [{ operator: 'not_contains', value: '/admin' }]), url)).toBe(true);
    expect(P.matchesPages(pages('any', [{ operator: 'equals', value: 'not a url' }]), 'not a url')).toBe(true);
    expect(P.matchPageRule({ operator: 'weird', value: 'x' }, null, 'x')).toBe(false);
  });

  it('TC-UNIT-POPUPR-041 UTM rules support equals / not_equals / contains with any/all', () => {
    const utm = (match: string, rules: any[]) => ({ match, rules } as any);
    const params = { utm_source: 'Google', utm_medium: 'cpc' };
    expect(P.matchesUtm(utm('all', []), params)).toBe(true);
    expect(P.matchesUtm(utm('all', [{ param: 'utm_source', operator: 'equals', value: 'google' }, { param: 'utm_medium', operator: 'contains', value: 'c' }]), params)).toBe(true);
    expect(P.matchesUtm(utm('all', [{ param: 'utm_source', operator: 'not_equals', value: 'google' }]), params)).toBe(false);
    expect(P.matchesUtm(utm('any', [{ param: 'utm_campaign', operator: 'equals', value: 'x' }, { param: 'utm_source', operator: 'equals', value: 'google' }]), params)).toBe(true);
  });

  it('TC-UNIT-POPUPR-042 origin allow-list supports exact hosts, www and wildcards', () => {
    expect(P.isOriginAllowed('https://evil.test', [])).toBe(true);
    expect(P.isOriginAllowed(undefined, ['acme.test'])).toBe(false);
    expect(P.isOriginAllowed('garbage', ['acme.test'])).toBe(false);
    expect(P.isOriginAllowed('https://www.acme.test', ['acme.test'])).toBe(true);
    expect(P.isOriginAllowed('https://shop.acme.test', ['*.acme.test'])).toBe(true);
    expect(P.isOriginAllowed('https://acme.test', ['*.acme.test'])).toBe(true);
    expect(P.isOriginAllowed('https://acme.test.evil.io', ['*.acme.test'])).toBe(false);
    expect(P.isOriginAllowed('https://acme.test:8443', ['acme.test:8443'])).toBe(true);
  });

  it('TC-UNIT-POPUPR-043 referrer host strips www and ignores the site itself', () => {
    expect(P.referrerHost('')).toBe('');
    expect(P.referrerHost('https://www.google.com/search?q=x')).toBe('google.com');
    expect(P.referrerHost('https://www.acme.test/a', 'acme.test')).toBe('');
    expect(P.referrerHost('::nonsense::')).toBe('');
  });

  it('TC-UNIT-POPUPR-044 device / browser / bot detection from the user agent', () => {
    expect(P.detectDevice('Mozilla/5.0 (iPad; CPU OS 17_0)')).toBe('tablet');
    expect(P.detectDevice('Mozilla/5.0 (iPhone) Mobile')).toBe('mobile');
    expect(P.detectDevice('')).toBe('desktop');
    expect(P.detectBrowser('Mozilla/5.0 Chrome/120 Edg/120')).toBe('Edge');
    expect(P.detectBrowser('Mozilla/5.0 OPR/100')).toBe('Opera');
    expect(P.detectBrowser('SamsungBrowser/23')).toBe('Samsung Internet');
    expect(P.detectBrowser('Firefox/121')).toBe('Firefox');
    expect(P.detectBrowser('Chrome/120 Safari/537')).toBe('Chrome');
    expect(P.detectBrowser('Version/17 Safari/605')).toBe('Safari');
    expect(P.detectBrowser('Googlebot/2.1')).toBe('Bot');
    expect(P.detectBrowser('Lynx')).toBe('Other');
    expect(P.isLikelyBot('')).toBe(true);
    expect(P.isLikelyBot('python-requests/2.31')).toBe(true);
    expect(P.isLikelyBot('Mozilla/5.0 Chrome/120')).toBe(false);
  });
});

describe('config/popupForms — phone, identity & attribution', () => {
  it('TC-UNIT-POPUPR-050 parsePhone understands +, 00 and the default country', () => {
    expect(P.parsePhone('+91 98765 43210')).toEqual({ iso: 'IN', national: '9876543210' });
    expect(P.parsePhone('0091 98765 43210')).toEqual({ iso: 'IN', national: '9876543210' });
    expect(P.parsePhone('098765 43210', 'IN')).toEqual({ iso: 'IN', national: '9876543210' });
    expect(P.parsePhone('98765', 'IN')).toBeNull();
    expect(P.parsePhone('98765 43210')).toBeNull();
    expect(P.parsePhone('+999 1')).toBeNull();
    expect(P.parsePhone('')).toBeNull();
    expect(P.parsePhone('call me')).toBeNull();
  });

  it.each([
    ['Referral', {}, 'Referral'],
    ['auto', { utmSource: 'facebook', utmMedium: 'cpc' }, 'Meta Ads'],
    ['auto', { utmSource: 'fb' }, 'Facebook'],
    ['auto', { utmSource: 'ig', utmMedium: 'paid' }, 'Meta Ads'],
    ['auto', { utmSource: 'instagram' }, 'Instagram'],
    ['auto', { utmSource: 'linkedin', utmMedium: 'ads' }, 'LinkedIn Ads'],
    ['auto', { utmSource: 'linkedin' }, 'LinkedIn'],
    ['auto', { utmSource: 'youtube' }, 'YouTube Ads'],
    ['auto', { utmSource: 'google', utmMedium: 'ppc' }, 'Google Ads'],
    ['auto', { utmSource: 'google' }, 'SEO (Organic Search)'],
    ['auto', { utmSource: 'newsletter' }, 'Email Marketing'],
    ['auto', { utmSource: 'partner' }, 'Other'],
    ['auto', {}, 'Website (Direct)'],
    ['auto', { referrerHost: 'duckduckgo.com' }, 'SEO (Organic Search)'],
    ['auto', { referrerHost: 'facebook.com' }, 'Facebook'],
    ['auto', { referrerHost: 'instagram.com' }, 'Instagram'],
    ['auto', { referrerHost: 'lnkd.in' }, 'LinkedIn'],
    ['auto', { referrerHost: 'blog.partner.test' }, 'Website (Organic)'],
  ])('TC-UNIT-POPUPR-051 lead source %s %j → %s', (configured, t, expected) => {
    expect(P.resolveLeadSource(configured, t)).toBe(expected);
  });

  it('TC-UNIT-POPUPR-052 identity is pulled from CRM mappings, falling back to field types and the email prefix', () => {
    const fields = [
      { id: 'f1', type: 'first_name', crmField: 'name.first' }, { id: 'f2', type: 'last_name' },
      { id: 'f3', type: 'email', crmField: 'email' }, { id: 'f4', type: 'phone', defaultCountry: 'IN' },
      { id: 'f5', type: 'company' },
    ];
    expect(P.extractIdentity(fields, { f1: 'Asha', f2: 'Rao', f3: 'ASHA@X.TEST', f4: '+91 98765 43210', f5: 'Acme' })).toEqual({
      name: 'Asha Rao', email: 'asha@x.test', phone: '+91 98765 43210', phoneDefaultCountry: 'IN', company: 'Acme',
    });
    expect(P.extractIdentity(fields, { f3: 'solo@x.test' }).name).toBe('solo');
    expect(P.extractIdentity([{ id: 'n', type: 'text', crmField: 'name.full' }], { n: ['Full', 'Name'] }).name).toBe('Full, Name');
  });

  it('TC-UNIT-POPUPR-053 conversion rate is a capped percentage', () => {
    expect(P.conversionRate(0, 5)).toBe(0);
    expect(P.conversionRate(200, 7)).toBe(3.5);
    expect(P.conversionRate(3, 9)).toBe(100);
  });
});
