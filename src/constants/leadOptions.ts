// Single source of truth for Lead.status / Lead.source values — mirrors the
// dropdown options in CRM-Frontend/src/data/crmData.jsx (LEAD_STATUS_OPTIONS /
// LEAD_SOURCE_OPTIONS). The Lead create/edit form posts these strings verbatim,
// so the backend enum must match the frontend list exactly or every value
// outside the old narrow set 400s. Keep both lists in sync by hand until the
// frontend can fetch these from an API instead of hardcoding them.

export const LEAD_STATUS_OPTIONS = [
  'Assigned', 'Not Contacted', 'Attempted to Contact', 'Contacted',
  'Follow-up Scheduled', 'Contact in Future', 'Interested', 'Pre-Qualified',
  'Qualified', 'Not Qualified', 'Duplicate', 'Junk Lead', 'Lost Lead', 'Converted',
] as const;
export type LeadStatus = typeof LEAD_STATUS_OPTIONS[number];

// A freshly created lead already has an owner (explicit, or defaulted to the
// workspace owner / auto-assigned) — "Assigned" reflects that it has landed
// with someone but hasn't been worked yet, matching the frontend's own
// first-listed status.
export const DEFAULT_LEAD_STATUS: LeadStatus = 'Assigned';

export const LEAD_SOURCE_OPTIONS = [
  'Website (Organic)', 'Website (Direct)', 'Contact Form', 'Google Ads',
  'Meta Ads', 'LinkedIn Ads', 'YouTube Ads', 'Facebook', 'Instagram',
  'LinkedIn', 'WhatsApp', 'Chat / Live Chat', 'SEO (Organic Search)',
  'Email Marketing', 'Cold Call', 'Cold Email', 'Business Development',
  'Walk-in Customer', 'Customer Referral', 'Employee Referral', 'Partner Referral',
  'Trade Show / Expo', 'Seminar / Webinar', 'Offline Advertisement',
  'Public Relations', 'Web Research', 'Purchased Database', 'Data Import',
  'Online Store', 'Marketplace', 'Existing Customer', 'Other',
] as const;
export type LeadSource = typeof LEAD_SOURCE_OPTIONS[number];

/** How likely the lead is to buy. Empty = "Not assessed". Shared by leads and deals. */
export const LEAD_TEMPERATURE_OPTIONS = ['Hot', 'Warm', 'Cold'] as const;
export type LeadTemperature = typeof LEAD_TEMPERATURE_OPTIONS[number];
