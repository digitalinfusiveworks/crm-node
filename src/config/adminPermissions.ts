/**
 * Permission catalogue for the platform admin panel (CRM-Admin).
 *
 * This is the single source of truth: the staff form in CRM-Admin fetches it from
 * GET /api/superadmin/staff/meta, and every route guard reads from the same place.
 * To open a new admin module to staff, add it here, then protect its routes with
 * requireAdminPermission('<key>', '<action>') (see middleware/adminAccess.ts).
 *
 * Actions
 *   read    – see lists and details
 *   write   – create new records (for tickets: reply)
 *   update  – edit existing records
 *   delete  – remove records
 *   publish – make content live / schedule / unpublish (blog + glossary), or approve & publish crawler-file changes (seoVisibility)
 *
 * Implications (applied on the server, never trusted from the client):
 *   write   ⇒ read
 *   update  ⇒ write ⇒ read
 *   delete  ⇒ read
 *   publish ⇒ read      (publishing does NOT include editing: a writer can draft, an editor can publish)
 */
export type AdminAction = 'read' | 'write' | 'update' | 'delete' | 'publish';

export const ADMIN_ACTIONS: AdminAction[] = ['read', 'write', 'update', 'delete', 'publish'];

export interface AdminModuleDef {
  key: string;
  label: string;
  description: string;
  group: 'Marketing' | 'Inbox' | 'Support' | 'Billing' | 'Affiliate' | 'Team';
  /** Only the actions that mean something for this module are offered. */
  actions: AdminAction[];
}

export const ADMIN_MODULES: AdminModuleDef[] = [
  // Marketing
  { key: 'blog',            group: 'Marketing', label: 'Blog posts',           description: 'Write and edit posts (incl. AI drafts). Publish is a separate permission', actions: ['read', 'write', 'update', 'delete', 'publish'] },
  { key: 'blogCategories',  group: 'Marketing', label: 'Blog categories',      description: 'Manage blog categories',                                   actions: ['read', 'write', 'update', 'delete'] },
  { key: 'blogAuthors',     group: 'Marketing', label: 'Blog author profiles', description: 'Public author profiles shown on posts',                    actions: ['read', 'write', 'update', 'delete'] },
  { key: 'glossary',        group: 'Marketing', label: 'Glossary',             description: 'Terms and glossary categories. Publish is separate',       actions: ['read', 'write', 'update', 'delete', 'publish'] },
  { key: 'guides',          group: 'Marketing', label: 'Guides & Tutorials',   description: 'Training videos shown on the website gallery. Update = edit, show or hide', actions: ['read', 'write', 'update', 'delete'] },
  { key: 'internalLinks',   group: 'Marketing', label: 'Internal links',       description: 'Link rules and link suggestions',                          actions: ['read', 'write', 'update', 'delete'] },
  { key: 'seoAudit',        group: 'Marketing', label: 'SEO audit',            description: 'See audits and reports. Create = run audits and raise issues. Update = bulk/scheduled audits, assign and verify fixes, checklists, settings', actions: ['read', 'write', 'update', 'delete'] },
  { key: 'seoVisibility',  group: 'Marketing', label: 'SEO & AI visibility',  description: 'robots.txt, llms.txt and sitemaps. Update = edit the draft and regenerate. Publish = approve and publish a change or roll back (staff cannot approve their own draft)', actions: ['read', 'update', 'publish'] },
  { key: 'seoFixes',        group: 'Marketing', label: 'SEO fixes (developer)', description: 'Developers: see SEO issues assigned to them. Create = comment, attach evidence and submit a fix for review', actions: ['read', 'write'] },
  // Inbox
  { key: 'notifications',    group: 'Inbox', label: 'Send notifications', description: 'Read = sent history, Create = send platform announcements', actions: ['read', 'write'] },
  { key: 'contactInquiries', group: 'Inbox', label: 'Contact inquiries',  description: 'Website contact-form messages',                             actions: ['read', 'delete'] },
  { key: 'demoRequests',     group: 'Inbox', label: 'Demo requests',      description: 'Demo bookings from the website',                            actions: ['read', 'delete'] },
  { key: 'womenApplications', group: 'Inbox', label: 'Women program applications', description: 'Applications to the Women Entrepreneurs support program', actions: ['read', 'delete'] },
  // Support
  { key: 'knowledgeBase', group: 'Support', label: 'Knowledge Base articles', description: 'Read, write, update and publish platform help articles', actions: ['read', 'write', 'update', 'publish'] },
  { key: 'knowledgeBaseAuthor', group: 'Support', label: 'Knowledge Base author scope', description: 'Restrict Knowledge Base editing to the staff member’s own drafts', actions: ['read'] },
  { key: 'knowledgeBaseTaxonomy', group: 'Support', label: 'Knowledge Base taxonomy', description: 'Manage categories, subcategories and tags', actions: ['read', 'update'] },
  { key: 'supportTickets', group: 'Support', label: 'Support tickets', description: 'Customer tickets. Create = reply, Update = change status/priority/assignee', actions: ['read', 'write', 'update', 'delete'] },
  { key: 'hireServices',   group: 'Support', label: 'Hire services',   description: 'Hire-service requests. Create = reply, Update = change status/priority',     actions: ['read', 'write', 'update', 'delete'] },
  // Billing
  { key: 'pricing',       group: 'Billing', label: 'Pricing',        description: 'Seat, module and tier prices, calculator funnel. Update = change prices', actions: ['read', 'update'] },
  { key: 'salesRequests', group: 'Billing', label: 'Sales requests', description: 'Enterprise / custom-plan requests from the calculator',                   actions: ['read', 'update'] },
  { key: 'coupons',       group: 'Billing', label: 'Coupons',        description: 'Discount codes. Update also covers releasing redemptions',                actions: ['read', 'write', 'update', 'delete'] },
  // Affiliate
  { key: 'affiliate',        group: 'Affiliate', label: 'Affiliate program', description: 'Overview, partners, clicks, signups, commissions. Update = approve/reject', actions: ['read', 'update'] },
  { key: 'affiliatePayouts', group: 'Affiliate', label: 'Affiliate payouts', description: 'See and process partner payouts (moves money — grant carefully)',         actions: ['read', 'update'] },
  // Team
  { key: 'accountManagers', group: 'Team', label: 'Account managers', description: 'Account manager profiles shown to customers', actions: ['read', 'write', 'update', 'delete'] },
];

export type PermissionMap = Record<string, Partial<Record<AdminAction, boolean>>>;

const MODULE_BY_KEY = new Map(ADMIN_MODULES.map((m) => [m.key, m]));

export function isAdminModule(key: string): boolean {
  return MODULE_BY_KEY.has(key);
}

/** Expand implied actions, then drop anything the module does not offer. */
export function applyImplications(
  granted: Partial<Record<AdminAction, boolean>>,
  available: AdminAction[],
): Partial<Record<AdminAction, boolean>> {
  // Ignore actions this module doesn't offer *before* expanding, so an unsupported
  // action can never be turned into real access through an implication.
  const has = (a: AdminAction) => available.includes(a) && !!granted[a];
  const out: Partial<Record<AdminAction, boolean>> = {};
  const update = has('update');
  const write = has('write') || update;
  const del = has('delete');
  const publish = has('publish');
  const read = has('read') || write || del || publish;
  const resolved: Record<AdminAction, boolean> = { read, write, update, delete: del, publish };
  for (const a of available) if (resolved[a]) out[a] = true;
  return out;
}

/**
 * Turn whatever the client sent into a clean permission map:
 * unknown modules and actions are dropped, implications are applied,
 * and modules that end up with no access are omitted.
 */
export function normalizePermissions(input: unknown): PermissionMap {
  const result: PermissionMap = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result;
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const def = MODULE_BY_KEY.get(key);
    if (!def || !raw || typeof raw !== 'object') continue;
    const granted: Partial<Record<AdminAction, boolean>> = {};
    for (const a of ADMIN_ACTIONS) granted[a] = (raw as Record<string, unknown>)[a] === true;
    const resolved = applyImplications(granted, def.actions);
    if (Object.keys(resolved).length > 0) result[key] = resolved;
  }
  return result;
}

export function hasAdminPermission(perms: PermissionMap | undefined | null, module: string, action: AdminAction): boolean {
  return !!perms?.[module]?.[action];
}
