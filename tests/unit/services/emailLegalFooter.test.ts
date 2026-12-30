import { renderEmailLayout } from '../../../src/services/emailLayout';

const envKeys = ['EMAIL_PRIVACY_URL', 'EMAIL_TERMS_URL'] as const;
const original = envKeys.map(key => process.env[key]);
const options = { brandName: 'Cubigent', bodyHtml: '<p>Test email</p>' };

beforeEach(() => {
  for (const key of envKeys) delete process.env[key];
});

afterEach(() => {
  envKeys.forEach((key, index) => {
    const value = original[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

it('links to the public Cubigent legal pages by default', () => {
  const html = renderEmailLayout(options);
  expect(html).toContain('href="https://cubigent.com/legal/privacy-policy"');
  expect(html).toContain('href="https://cubigent.com/legal/terms-of-service"');
  expect(html).toContain('>Terms &amp; Conditions</a>');
});

it('uses valid configured links and falls back for invalid overrides', () => {
  process.env.EMAIL_PRIVACY_URL = 'https://example.com/privacy';
  process.env.EMAIL_TERMS_URL = '/relative';
  const html = renderEmailLayout(options);
  expect(html).toContain('href="https://example.com/privacy"');
  expect(html).toContain('href="https://cubigent.com/legal/terms-of-service"');
});

it('keeps workspace-branded legal links opt-in', () => {
  const html = renderEmailLayout({ ...options, brandName: 'Workspace', external: true });
  expect(html).not.toContain('https://cubigent.com/legal/');
});
