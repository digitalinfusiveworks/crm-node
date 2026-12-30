/**
 * Plain, dependency-free test data builders — shared by the Jest suites AND
 * the Playwright specs (e2e/), so both automation layers send identical,
 * valid payloads. Keep this file free of Mongoose/app imports.
 */
let seq = 0;
// Random part: two Playwright workers can start in the same millisecond and would otherwise generate the same emails.
const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export const DEFAULT_PASSWORD = 'Passw0rd!123';

export function uniqueEmail(prefix = 'user'): string {
  seq += 1;
  return `${prefix}.${runId}.${seq}@example.test`;
}

export function uniqueName(prefix: string): string {
  seq += 1;
  return `${prefix} ${runId}-${seq}`;
}

export const registerPayload = (overrides: Record<string, any> = {}) => ({
  name: 'Riya Sharma',
  jobTitle: 'Founder',
  email: uniqueEmail('signup'),
  password: DEFAULT_PASSWORD,
  phone: '9812345067', // sign-up refuses placeholder numbers such as 9876543210 (utils/phone.ts, strict)
  countryIso: 'IN',
  // The register endpoint requires explicit acceptance (src/utils/registrationValidation.ts); a test that wants the refusal passes acceptedTerms: undefined.
  acceptedTerms: true,
  ...overrides,
});

export const companyPayload = (overrides: Record<string, any> = {}) => ({
  companyName: 'Acme Pvt Ltd',
  website: 'https://acme.example',
  industry: 'IT / SaaS', // must be one of config/registrationOptions.ts
  size: '11-50',
  ...overrides,
});

export const businessPayload = (overrides: Record<string, any> = {}) => ({
  legalEntity: 'LLC', // must be one of config/registrationOptions.ts
  taxId: '29ABCDE1234F1Z5',
  country: 'India',
  zip: '201206',
  address: '1 MG Road',
  city: 'Ghaziabad',
  state: 'Uttar Pradesh',
  ...overrides,
});

export const leadPayload = (overrides: Record<string, any> = {}) => ({
  name: 'Aarav Mehta',
  email: uniqueEmail('lead'),
  phone: '9811122233',
  countryIso: 'IN',
  company: 'Globex Industries',
  title: 'CTO',
  status: 'Not Contacted',
  source: 'Google Ads',
  value: '$25,000',
  tags: ['inbound'],
  ...overrides,
});

export const dealPayload = (overrides: Record<string, any> = {}) => ({
  dealName: 'Globex — CRM rollout',
  company: 'Globex Industries',
  value: '$40,000',
  contactName: 'Aarav Mehta',
  contactEmail: uniqueEmail('deal'),
  ...overrides,
});
