import { normalizeInternalUrl } from '../../../src/utils/internalLinkUrl';

describe('utils/internalLinkUrl — normalizeInternalUrl', () => {
  const original = process.env.SITE_URL;
  beforeEach(() => { process.env.SITE_URL = 'https://cubigent.com'; });
  afterAll(() => { process.env.SITE_URL = original; });

  it.each([
    ['/crm/', '/crm'],
    ['/crm//features///', '/crm/features'],
    ['crm', '/crm'],
    ['/', '/'],
    ['/CRM/Features', '/CRM/Features'], // path case preserved
    ['/pricing?plan=pro#faq', '/pricing?plan=pro'], // fragment dropped, query kept
    ['/a/./b/../c', '/a/c'],
    ['https://cubigent.com/crm/', '/crm'],
    ['HTTPS://CUBIGENT.COM/crm', '/crm'],
  ])('TC-UNIT-ILINK-001 normalizes %p → %p (internal)', (input, normalized) => {
    expect(normalizeInternalUrl(input)).toEqual({ normalized, isExternal: false, isInvalid: false });
  });

  it('TC-UNIT-ILINK-002 flags a different host as external', () => {
    expect(normalizeInternalUrl('https://example.com/crm')).toMatchObject({ normalized: '/crm', isExternal: true });
  });

  it('TC-UNIT-ILINK-003 treats a subdomain as a different (external) host', () => {
    expect(normalizeInternalUrl('https://blog.cubigent.com/x').isExternal).toBe(true);
  });

  it.each(['', '   ', undefined as any, null as any])('TC-UNIT-ILINK-004 empty input %p is invalid', (input) => {
    expect(normalizeInternalUrl(input)).toEqual({ normalized: '', isExternal: false, isInvalid: true });
  });

  it('TC-UNIT-ILINK-005 an unparsable absolute URL is invalid', () => {
    expect(normalizeInternalUrl('http://').isInvalid).toBe(true);
  });

  // KNOWN BUG — `new URL('//evil.com/x', base)` parses as a protocol-relative
  // URL, but the relative branch never records the host, so it is reported as
  // the INTERNAL path "/x". `it.failing` keeps the suite green while the bug
  // exists and turns red (prompting removal of `.failing`) once it's fixed.
  it.failing('TC-UNIT-ILINK-008 [BUG] protocol-relative //other-host/path is treated as external', () => {
    expect(normalizeInternalUrl('//evil.example/landing')).toMatchObject({ isExternal: true });
  });

  it('TC-UNIT-ILINK-006 without SITE_URL every absolute URL is conservatively external', () => {
    delete process.env.SITE_URL;
    expect(normalizeInternalUrl('https://cubigent.com/crm').isExternal).toBe(true);
    expect(normalizeInternalUrl('/crm').isExternal).toBe(false);
  });

  it('TC-UNIT-ILINK-007 an invalid SITE_URL also falls back to external', () => {
    process.env.SITE_URL = 'not a url';
    expect(normalizeInternalUrl('https://cubigent.com/crm').isExternal).toBe(true);
  });
});
