import { PendingProviderInfo } from './types';

/**
 * Integrations that need PROVIDER APPROVAL before they can be used. Each has an adapter built to the provider's documented
 * API, but none is verified against the live service, so each stays OFF (config/marketing.ts › providerEnabled) until an
 * administrator sets MARKETING_PROVIDER_<NAME>=true AND the app credentials, after the provider has approved the app.
 */
/** Approval prerequisites and docs for each integration (shown in the directory and in the unavailable-reason response). */
export const PROVIDER_INFO: PendingProviderInfo[] = [
  { provider: 'linkedin', summary: 'Organisation page publishing and analytics.', docs: 'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/',
    prerequisites: ['LinkedIn developer app linked to the legal organisation', 'Community Management API product access (review lead time)', 'Verified Page administrator', 'Minimum required scopes approved'] },
  { provider: 'tiktok', summary: 'Direct post or upload-as-draft.', docs: 'https://developers.tiktok.com/products/content-posting-api',
    prerequisites: ['Content Posting API access', 'App audit (unaudited clients are restricted)', 'Creator consent and media-transfer flow implemented'] },
  { provider: 'youtube', summary: 'Video upload and channel data.', docs: 'https://developers.google.com/youtube/v3/docs/videos/insert',
    prerequisites: ['Google Cloud project with YouTube Data API v3', 'OAuth consent screen verification', 'Quota allocation', 'Resumable upload flow built'] },
  { provider: 'x', summary: 'Post publishing.', docs: 'https://developer.x.com/en/docs',
    prerequisites: ['Confirm API access tier and pricing first', 'Write access approved for the app'] },
  { provider: 'google_analytics', summary: 'Website sessions and conversions for attribution.', docs: 'https://developers.google.com/analytics/devguides/reporting/data/v1',
    prerequisites: ['Google Cloud project with Analytics Data API', 'Customer authorises a GA4 property', 'Property selection UI'] },
];


/** Nothing is "pending" any more: every listed provider has an adapter. Kept so older imports still compile. */
export const PENDING_PROVIDERS: PendingProviderInfo[] = [];
