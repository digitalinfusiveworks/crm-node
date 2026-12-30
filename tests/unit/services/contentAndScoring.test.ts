/**
 * Blog SEO head building / injection, AI prompt construction and progress
 * maths, and the performance scoring engine (weights, attainment, calculate).
 */
import { escapeHtml, jsonForScript, absoluteUrl, buildSeoHead, injectSeo } from '../../../src/services/blogSeo';
import { buildSystemPrompt, buildUserPrompt, buildJsonContractText, buildGlossarySystemPrompt, buildGlossaryUserPrompt } from '../../../src/services/blogAi/prompt';
import { midpointWords, expectedWords, expectedChars, approxWords, writingPct, pctFor, throttle, WRITE_START, WRITE_END, WRITE_CEILING, FINISHING_PCT } from '../../../src/services/blogAi/progress';
import { LENGTH_WORDS } from '../../../src/services/blogAi/schema';
import * as S from '../../../src/services/performanceScoring';

describe('services/blogSeo', () => {
  it('TC-UNIT-SEO-001 escaping and script-safe JSON', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(escapeHtml(null)).toBe('');
    const out = jsonForScript({ t: '</script><b>&' + String.fromCharCode(0x2028, 0x2029) });
    expect(out).not.toMatch(new RegExp('[<>&' + String.fromCharCode(0x2028, 0x2029) + ']'));
    expect(JSON.parse(out).t).toContain('</script>');
  });

  it('TC-UNIT-SEO-002 absoluteUrl keeps http(s), fixes protocol-relative and site-relative, drops the rest', () => {
    expect(absoluteUrl('https://cdn.test/a.png', 'https://site.test')).toBe('https://cdn.test/a.png');
    expect(absoluteUrl('//cdn.test/a.png', 'https://site.test')).toBe('https://cdn.test/a.png');
    expect(absoluteUrl('/img/a.png', 'https://site.test')).toBe('https://site.test/img/a.png');
    expect(absoluteUrl('javascript:alert(1)', 'https://site.test')).toBe('');
    expect(absoluteUrl(undefined, 'https://site.test')).toBe('');
  });

  it('TC-UNIT-SEO-003 buildSeoHead emits canonical, OG, Twitter, article and JSON-LD tags', () => {
    const head = buildSeoHead({
      slug: 'hello world', title: 'A very long title '.repeat(8), excerpt: 'Short excerpt', coverImage: { url: '/c.png', alt: 'Cover' },
      author: { name: ' Asha ' }, category: { name: 'Sales' }, tags: ['crm', '', 'leads'],
      publishedAt: '2026-01-01T00:00:00Z', updatedAt: 'not-a-date',
    }, { siteUrl: 'https://site.test/', siteName: 'Cubigent' });
    expect(head.canonical).toBe('https://site.test/blog/hello%20world');
    expect(head.title.length).toBeLessThanOrEqual(70);
    expect(head.title.endsWith('…')).toBe(true);
    for (const tag of ['og:image', 'og:image:alt', 'article:author', 'article:section', 'twitter:card', 'application/ld+json', 'summary_large_image']) expect(head.html).toContain(tag);
    expect(head.html.match(/article:tag/g)).toHaveLength(2);
    const ld = JSON.parse(head.html.match(/ld\+json">(.*)<\/script>/)![1].replace(/\\u003c/g, '<'));
    expect(ld).toMatchObject({ '@type': 'BlogPosting', datePublished: '2026-01-01T00:00:00.000Z', dateModified: '2026-01-01T00:00:00.000Z', articleSection: 'Sales', keywords: 'crm, leads' });

    const bare = buildSeoHead({ slug: 's', title: '', seo: { title: 'SEO title', description: 'SEO desc' } }, { siteUrl: 'https://site.test', siteName: 'Cubigent' });
    expect(bare.title).toBe('SEO title');
    expect(bare.html).toContain('content="summary"');
    expect(bare.html).not.toContain('og:image');
  });

  it('TC-UNIT-SEO-004 injectSeo replaces generic tags and is safe with $ patterns', () => {
    const shell = '<html><head><title>App</title><meta name="description" content="x"><meta property="og:title" content="y"><link rel="canonical" href="/"></head><body></body></html>';
    const head = buildSeoHead({ slug: 'p', title: 'Price $& $1 tips' }, { siteUrl: 'https://s.test', siteName: 'S' });
    const out = injectSeo(shell, head);
    expect(out.match(/<title>/g)).toHaveLength(1);
    expect(out).toContain('Price $&amp; $1 tips');
    expect(out).not.toContain('content="y"');
    expect(() => injectSeo('<html></html>', head)).toThrow('no </head>');
  });
});

describe('services/blogAi prompts & progress', () => {
  it('TC-UNIT-BLOGP-001 prompts include the brief, tone, audience, language, keyword and categories', () => {
    expect(buildSystemPrompt().length).toBeGreaterThan(100);
    expect(buildGlossarySystemPrompt().length).toBeGreaterThan(100);
    const u = buildUserPrompt({ prompt: 'Write about CRM onboarding', tone: 'friendly', audience: 'founders', language: 'Hindi', focusKeyword: 'crm onboarding', length: 'long' }, ['Sales', 'Guides']);
    for (const s of ['CRM onboarding', 'friendly', 'founders', 'Hindi', 'crm onboarding', 'Sales', LENGTH_WORDS.long.target]) expect(u).toContain(s);
    const minimal = buildUserPrompt({ prompt: 'Topic only' }, []);
    expect(minimal).toContain('Topic only');
    const g = buildGlossaryUserPrompt({ prompt: 'Lead scoring', focusKeyword: 'lead score' }, ['Sales']);
    expect(g).toContain('Lead scoring');
    expect(buildGlossaryUserPrompt({ prompt: 'x' }, [])).toContain('x');
    expect(buildJsonContractText()).toMatch(/JSON/);
  });

  it('TC-UNIT-BLOGP-002 progress estimates and bar positions', () => {
    expect(midpointWords('1,000-1,400 words')).toBe(1200);
    expect(midpointWords('about 900 words')).toBe(900);
    expect(midpointWords('lots')).toBe(1000);
    expect(expectedWords(LENGTH_WORDS as any, undefined)).toBe(1200);
    expect(expectedChars(100)).toBeGreaterThan(100);
    expect(approxWords(-5)).toBe(0);
    expect(writingPct(0, 100)).toBe(WRITE_START);
    expect(writingPct(100, 100)).toBe(WRITE_END);
    expect(writingPct(400, 100)).toBe(WRITE_CEILING);
    expect(writingPct(50, 100)).toBeGreaterThan(WRITE_START);
    expect(['connecting', 'finishing', 'done', 'failed'].map((s) => pctFor(s as any))).toEqual([2, FINISHING_PCT, 100, 0]);
    expect(pctFor('writing', 50, 100)).toBe(writingPct(50, 100));
  });

  it('TC-UNIT-BLOGP-003 throttle delivers the latest value on the trailing edge and can be cancelled', () => {
    jest.useFakeTimers();
    const seen: number[] = [];
    const t = throttle((n: number) => seen.push(n), 100);
    t(1); t(2); t(3);
    expect(seen).toEqual([1]);
    jest.advanceTimersByTime(100);
    expect(seen).toEqual([1, 3]);
    t(4); t.cancel();
    jest.advanceTimersByTime(200);
    expect(seen).toEqual([1, 3]);
    jest.advanceTimersByTime(200);
    t(5);
    expect(seen).toEqual([1, 3, 5]);
    jest.useRealTimers();
  });
});

describe('services/performanceScoring', () => {
  it('TC-UNIT-PSCORE-001 finite / rating / goalText validation', () => {
    expect(S.finite('1e2', 'X')).toBe(100);
    expect(() => S.finite('abc', 'X')).toThrow('X: enter a valid number.');
    expect(() => S.finite(5, 'X', 0, 1)).toThrow('X must be between 0 and 1.');
    expect(() => S.rating(6)).toThrow();
    expect(S.goalText('  hi ', 'Title', 10)).toBe('hi');
    expect(() => S.goalText(5, 'Title', 10)).toThrow('must be text');
    expect(() => S.goalText('', 'Title', 10, true)).toThrow('Enter title.');
    expect(() => S.goalText('x'.repeat(11), 'Title', 10)).toThrow('10 characters');
  });

  it('TC-UNIT-PSCORE-002 weights must total (99, 100]; normalisation allocates hundredths deterministically', () => {
    expect(() => S.weights([])).toThrow();
    expect(() => S.weights([60, 50])).toThrow(/Reduce it/);
    expect(() => S.weights([50, 40])).toThrow(/Allocate more/);
    expect(S.normalizedWeights([33.33, 33.33, 33.34])).toEqual([33.33, 33.33, 33.34]);
    expect(() => S.normalizedWeights([99.996, 0.004])).toThrow('at least 0.01%');
  });

  it.each([
    [{ metric: 'HIGHER', baseline: 0, target: 10, current: 5 }, 50],
    [{ metric: 'HIGHER', baseline: 0, target: 10, current: 30 }, 150],
    [{ metric: 'LOWER', baseline: 10, target: 0, current: 5 }, 50],
    [{ metric: 'LOWER', baseline: 10, target: 0, current: 20 }, 0],
    [{ metric: 'BINARY', current: 1 }, 100],
    [{ metric: 'BINARY', current: 0 }, 0],
    [{ metric: 'MILESTONE', milestones: [{ weight: 50, done: true }, { weight: 50, done: false }] }, 50],
    [{ metric: 'MANUAL', manualRating: 3 }, 50],
  ])('TC-UNIT-PSCORE-003 attainment %j = %d', (goal, expected) => expect(S.attainment(goal)).toBeCloseTo(expected));

  it('TC-UNIT-PSCORE-004 invalid goal definitions are rejected', () => {
    expect(() => S.attainment({ metric: 'HIGHER', baseline: 10, target: 5 })).toThrow('must exceed baseline');
    expect(() => S.attainment({ metric: 'LOWER', baseline: 1, target: 5 })).toThrow('baseline must exceed');
    expect(() => S.attainment({ metric: 'VIBES' })).toThrow('Unsupported');
    expect(() => S.attainmentRating(NaN)).toThrow();
    expect(S.attainmentRating(100)).toBe(5);
    expect(S.suggestedGoalRating({ metric: 'MANUAL', manualRating: 4 })).toBe(4);
    expect(S.suggestedGoalRating({ metric: 'BINARY', current: 1 })).toBe(5);
  });

  it('TC-UNIT-PSCORE-005 validateConfig enforces the component rules', () => {
    const ok = { goalWeight: 60, competencyWeight: 40, peerWeight: 0, competencies: ['A'], peerMinimum: 3 };
    expect(() => S.validateConfig(ok)).not.toThrow();
    expect(() => S.validateConfig({ ...ok, goalWeight: 0, competencyWeight: 100 })).toThrow('goal component');
    expect(() => S.validateConfig({ ...ok, competencies: [] })).toThrow('Add competencies');
    expect(() => S.validateConfig({ goalWeight: 80, competencyWeight: 0, peerWeight: 20, competencies: [], peerMinimum: 2 })).toThrow('three respondents');
  });

  const participant = (o: any = {}) => ({
    goals: [{ _id: 'g1', version: 1, weight: 100, metric: 'BINARY', current: 1, agreement: 'APPROVED', verified: true, status: 'COMPLETED' }],
    manager: { status: 'SUBMITTED', goalRatings: { g1: 5 }, competencyRatings: { A: 3 }, goalRatingReasons: {}, ratingPolicyVersion: 2 },
    self: { status: 'SUBMITTED' }, exceptions: [], peers: [], ...o,
  });
  const config = { goalWeight: 60, competencyWeight: 40, peerWeight: 0, competencies: ['A'], peerMinimum: 3, requiredSelf: true, version: 3 };

  it('TC-UNIT-PSCORE-006 calculate blends goal and competency components', () => {
    const r = S.calculate(participant(), config);
    expect(r).toMatchObject({ version: 'performance-v2', configVersion: 3, peerCount: 0, components: { goals: 100, competencies: 50, peers: 0 } });
    expect(r.score).toBeCloseTo(80);
    expect(r.rating).toBeCloseTo(4.2);
    const peers = [3, 4, 5].map((rating) => ({ status: 'SUBMITTED', rating }));
    const withPeers = S.calculate(participant({ peers, manager: { ...participant().manager, ratingPolicyVersion: 1 } }), { ...config, goalWeight: 50, competencyWeight: 30, peerWeight: 20 });
    expect(withPeers.version).toBe('performance-v1');
    expect(withPeers.components.peers).toBeCloseTo(75);
  });

  it('TC-UNIT-PSCORE-007 calculate refuses incomplete appraisals', () => {
    expect(() => S.calculate(participant({ goals: [{ ...participant().goals[0], agreement: 'DRAFT' }] }), config)).toThrow('Approve');
    expect(() => S.calculate(participant({ goals: [{ ...participant().goals[0], verified: false }] }), config)).toThrow('Verify');
    expect(() => S.calculate(participant({ manager: { ...participant().manager, status: 'DRAFT' } }), config)).toThrow('manager assessment');
    expect(() => S.calculate(participant({ self: { status: 'DRAFT' } }), config)).toThrow(/Self assess/);
    expect(() => S.calculate(participant({ self: { status: 'DRAFT' }, exceptions: [{ type: 'SELF_WAIVER' }] }), config)).not.toThrow();
    expect(() => S.calculate(participant({ manager: { ...participant().manager, goalRatings: { g1: 2 } } }), config)).toThrow(/Explain/);
    expect(() => S.calculate(participant(), { ...config, goalWeight: 80, competencyWeight: 0, peerWeight: 20 })).toThrow('peer submissions');
  });
});
