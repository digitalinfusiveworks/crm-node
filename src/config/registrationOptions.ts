import { COUNTRY_CODES } from './countryCodes';

// The choices offered by the sign-up wizard (crm-front: data/crmData.jsx INDUSTRY_OPTIONS and
// data/profileOptions.js COMPANY_SIZES / LEGAL_ENTITIES). The server accepts only these, so an API
// caller can't store a value the Profile editor can't show. If you change a list, change it in BOTH
// projects — tests/registrationValidation.test.ts (here) and utils/registrationValidation.test.js
// (crm-front) pin the same literals so one side can't drift silently.

export const INDUSTRIES = [
  'Real Estate', 'Field Sales / Pharma / FMCG', 'Ecommerce / D2C',
  'Marketing Agencies', 'IT / SaaS', 'Education', 'B2B Manufacturing',
  'Healthcare', 'Telecom / Support-Heavy', 'Finance & Insurance',
  'Automobile', 'Travel & Hospitality', 'Construction', 'Legal Services',
  'HR & Recruitment', 'Events & Entertainment', 'Retail',
  'Logistics & Supply Chain', 'Beauty & Wellness', 'Home Services',
  'Professional Services', 'NGO & Government', 'Agriculture & AgriTech',
  'Others',
] as const;

export const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201+'] as const;

export const LEGAL_ENTITIES = ['LLC', 'C-Corp', 'S-Corp', 'Sole Proprietor', 'Partnership', 'Non-profit'] as const;

/** Same list as the wizard's country dropdown: every phone-country name, then "Other". */
export const BUSINESS_COUNTRIES: string[] = [...COUNTRY_CODES.map((c) => c.country), 'Other'];
