/**
 * THE one list of the product's modules and their parts (the top bar of the app and the sections of its sidebar).
 * The SuperAdmin can switch a whole module or any single part off for every workspace (Admin → Global modules).
 * Menus, pages, APIs, search and the permission screens all follow this file: add a new page, API or permission
 * here and it appears in the admin panel by itself. tests/unit/guards/globalModulesCoverage.test.ts fails when a
 * permission key or API mount is added without being listed.
 * "Workspace" (Team, Settings, Billing) is core and can never be switched off.
 *
 * permissionKeys: lower case (as stored); a trailing '*' matches a prefix.
 * paths:          pages of the web app; matches the page and everything under it, '=' means that page only.
 * apis:           API prefixes (or patterns) closed when the part is off.
 * keepReadFor:    other parts that look this data up: GET stays open while any of them is on.
 * When a key, page or API is listed under several parts, the most specific entry wins; on a tie it stays
 * available until all of those parts are off.
 */
export interface GlobalPartDef {
  key: string; // "<module>.<part>"
  name: string;
  blurb: string;
  permissionKeys: string[];
  paths: string[];
  apis: Array<string | RegExp>;
  keepReadFor?: string[];
  /** Single pages that can be switched on their own (the third level: "crm.sales.field-sales"). */
  pages?: GlobalPartDef[];
}

export interface GlobalModuleDef {
  key: string;
  name: string;
  blurb: string;
  /** Keys / pages / APIs of the module itself: they stay until the whole module is off. */
  permissionKeys: string[];
  paths: string[];
  routes: string[];
  parts: GlobalPartDef[];
}

const part = (key: string, name: string, blurb: string, permissionKeys: string[], paths: string[], apis: Array<string | RegExp>, keepReadFor?: string[]): GlobalPartDef =>
  ({ key, name, blurb, permissionKeys, paths: paths.map((p) => (p.startsWith('=') ? `=/dashboard/${p.slice(1)}` : `/dashboard/${p}`)), apis, keepReadFor });

export const GLOBAL_MODULES: GlobalModuleDef[] = [
  { key: 'crm', name: 'CRM', blurb: 'Leads, deals, forms and sales tools', permissionKeys: [], paths: ['=/dashboard/crm'], routes: [], parts: [
    part('crm.sales', 'CRM (Sales)', 'Leads, deals, follow-ups, sales targets and field sales',
      ['leads', 'deals', 'salestargets', 'fieldsales', 'contacts', 'campaigns', 'reports'],
      ['=crm', 'leads', 'deals', 'follow-ups', 'sales-targets', 'field-sales', 'campaigns', 'reports'],
      ['/api/leads', '/api/deals', '/api/sales-targets', '/api/field-sales']),
    part('crm.forms', 'Forms', 'Website forms, appointments and popup forms',
      ['forms', 'appointments', 'popupforms'], ['forms', 'appointments', 'popup-forms'],
      ['/api/forms', '/api/appointment-forms', '/api/popup-forms', '/api/v1/popup-forms']),
    part('crm.automation', 'Automation & Engagement', 'Workflows, campaigns and message templates',
      ['crmautomation*'], ['crm/automation'], ['/api/crm-automation']),
  ] },
  { key: 'marketing', name: 'Marketing', blurb: 'Social publishing, inbox, WhatsApp and automation',
    permissionKeys: ['marketing', 'marketingsettings', 'marketing*'], paths: ['=/dashboard/marketing', '/dashboard/marketing/integrations', '/dashboard/marketing/settings'], routes: [], parts: [
    part('marketing.publish', 'Publish', 'Calendar, posts, queue and media library', ['marketing', 'marketingapprovals'],
      ['marketing/calendar', 'marketing/compose', 'marketing/queue', 'marketing/media'],
      ['posts', 'calendar', 'media', 'publishing-queue', 'publishing-jobs'].map((s) => `/api/v1/marketing/${s}`)),
    part('marketing.engage', 'Engage', 'Unified inbox, comments and WhatsApp', ['marketinginbox', 'marketingwhatsapp'],
      ['marketing/inbox', 'marketing/comments', 'marketing/whatsapp'],
      ['conversations', 'comments', 'saved-replies', 'whatsapp'].map((s) => `/api/v1/marketing/${s}`)),
    part('marketing.grow', 'Grow', 'Campaigns, audience, automation and AI studio', ['marketing', 'marketingautomation', 'marketingai'],
      ['marketing/campaigns', 'marketing/audience', 'marketing/automation', 'marketing/ai'],
      ['campaigns', 'audiences', 'contacts', 'automations', 'ai'].map((s) => `/api/v1/marketing/${s}`)),
    part('marketing.measure', 'Measure', 'Marketing analytics', ['marketing'], ['marketing/analytics'], ['/api/v1/marketing/analytics']),
  ] },
  { key: 'projects', name: 'Projects', blurb: 'Projects, tasks and time tracking', permissionKeys: [], paths: ['/dashboard/projects-overview'], routes: [], parts: [
    part('projects.work', 'Projects & Tasks', 'Projects, boards, tasks and mentions', ['projects', 'tasks'],
      ['projects-overview', 'projects', 'my-tasks', 'mentions', 'tasks'], ['/api/projects', '/api/tasks', '/api/sprints', '/api/views']),
    part('projects.time', 'Time Tracking', 'Time log, approvals and utilisation', ['timesheets'], ['timesheet'], ['/api/time-logs']),
  ] },
  { key: 'hrms', name: 'HRMS', blurb: 'People, performance and hiring', permissionKeys: [], paths: ['/dashboard/hrms'], routes: [], parts: [
    part('hrms.employees', 'Employee', 'Directory and onboarding', ['employees', 'onboarding'], ['employees', 'onboarding'],
      ['/api/employees', '/api/onboarding'], ['hrms.attendance', 'hrms.payroll', 'hrms.performance', 'hrms.recruitment', 'projects.work']),
    part('hrms.attendance', 'Attendance & Leave', 'Attendance, leave, holidays, work from home and shifts', [],
      ['attendance', 'leave', 'holidays', 'wfh', 'team/shifts'], ['/api/attendance', '/api/leaves', '/api/holidays', '/api/shifts'], ['hrms.employees', 'hrms.payroll']),
    part('hrms.policy', 'Policy & Compliance', 'Company policies and acknowledgements', [], ['team/policies', 'team/view-policy', 'team/my-policies'], ['/api/policies']),
    part('hrms.payroll', 'Payroll & Payslips', 'Salary, payroll runs, payslips and tax', [], ['payroll', 'payslips'],
      ['/api/payroll', '/api/salary-components', '/api/salary-structures', '/api/employee-salaries', '/api/salary-revisions', '/api/payslips', '/api/loans',
        '/api/tax-declarations', '/api/form16', '/api/reports/payroll', /^\/api\/employees\/[^/]+\/salary(-revisions)?(\/|$)/]),
    part('hrms.performance', 'Performance & Appraisals', 'Goals, reviews and appraisals', ['performance*'], ['performance'], ['/api/performance']),
    part('hrms.recruitment', 'Recruitment', 'Jobs, candidates and offers', ['recruitment*'], ['recruitment'], ['/api/recruitment']),
  ] },
  { key: 'clients', name: 'Clients', blurb: 'Client directory, contracts and brand assets', permissionKeys: [], paths: ['/dashboard/clients-overview'], routes: ['/api/clients', '/api/brand-assets'], parts: [
    part('clients.directory', 'Client Directory', 'Client records and overview', ['clients'], ['clients-overview', 'clients'], ['/api/clients'],
      ['clients.contracts', 'clients.brand', 'finance.billing', 'projects.work']),
    part('clients.contracts', 'Contracts & Proposals', 'Agreements, signing and renewals', ['contractsproposals'], ['client-documents'], ['/api/client-documents']),
    part('clients.brand', 'Brand Assets', 'Logos, brand books and palettes', ['brandassets'], ['brand-assets'], ['/api/brand-assets']),
  ] },
  { key: 'finance', name: 'Finance', blurb: 'Catalogue, quotations, invoices, expenses and banking', permissionKeys: ['financesettings'], paths: ['=/dashboard/finance', '/dashboard/finance/settings'], routes: [], parts: [
    part('finance.billing', 'Quotations & Invoices', 'Service catalog, quotations and invoices', ['catalog', 'quotations', 'invoices'],
      ['settings/catalog', 'quotations', 'invoices'], ['/api/catalog', '/api/quotations', '/api/invoices'], ['finance.payments']),
    part('finance.payments', 'Payments & Collections', 'Transactions, collections, reminders and refunds', ['financepayments', 'financerefunds'],
      ['transactions', 'collections', 'outstanding', 'reminders', 'refunds'].map((s) => `finance/${s}`),
      [/^\/api\/finance\/(transactions|collections|outstanding|reminders|refunds|withholding|invoices)(\/|$)/]),
    part('finance.expenses', 'Expense Management', 'Claims, approvals, vendors and policies', ['expenses', 'expenseall', 'expenseapprovals', 'expensesetup'],
      ['expenses'], ['/api/expenses', '/api/expense-categories', '/api/expense-vendors', '/api/expense-policies']),
    part('finance.banking', 'Banking & Reconciliation', 'Bank accounts, statements and matching', ['banking'], ['finance/banking'], ['/api/finance/banking']),
    part('finance.tax', 'Tax Management', 'Tax rules and simulator', ['financetax'], ['finance/tax'], ['/api/finance/tax']),
    part('finance.reports', 'Financial Reports', 'Revenue, P&L, cash flow and more', ['financereports'], ['finance/reports'], ['/api/finance/reports']),
  ] },
  { key: 'meetings', name: 'Meetings', blurb: 'Scheduling, availability and calendar access', permissionKeys: ['meetings.*'], paths: ['=/dashboard/meetings', '/dashboard/meetings/settings'], routes: ['/api/v1/meetings'], parts: [
    part('meetings.meetings', 'Meetings', 'My meetings, all meetings and calendar', ['meetings.*'],
      ['meetings/my', 'meetings/all', 'meetings/calendar', 'meetings/new'], []),
    part('meetings.scheduling', 'Scheduling', 'Meeting types, availability, booking pages and integrations',
      ['meetings.manage_types*', 'meetings.manage_availability*', 'meetings.manage_booking*', 'meetings.manage_integrations*'],
      ['meetings/types', 'meetings/availability', 'meetings/integrations'],
      ['types', 'availability', 'booking-pages', 'integrations'].map((s) => `/api/v1/meetings/${s}`), ['meetings.meetings']),
    part('meetings.insights', 'Insights', 'Participants and reports', ['meetings.view_reports*', 'meetings.manage_participants*'],
      ['meetings/participants', 'meetings/reports'], ['/api/v1/meetings/participants', '/api/v1/meetings/reports'], ['meetings.meetings']),
  ] },
  { key: 'support', name: 'Customer Support', blurb: 'Support tickets and hire services', permissionKeys: [], paths: [], routes: ['/api/support-tickets', '/api/hire-services'], parts: [
    part('support.tickets', 'Support Tickets', 'Raise and track tickets', ['support'], ['support'], ['/api/support-tickets']),
    part('support.hire', 'Hire Services', 'Service requirement requests', ['hireservices'], ['hire-services'], ['/api/hire-services']),
  ] },
  { key: 'utility', name: 'Utility', blurb: 'To-do, notes and timesheet', permissionKeys: [], paths: ['/dashboard/utility'], routes: ['/api/todos', '/api/notes', '/api/timesheet'], parts: [
    part('utility.tools', 'To-Do, Notes & Timesheet', 'Private to-do list, notes and the hand-filled timesheet', [], [], ['/api/todos', '/api/notes', '/api/timesheet']),
  ] },
];

type PageSpec = [slug: string, name: string, paths: string[], apis?: Array<string | RegExp>, permissionKeys?: string[], keepReadFor?: string[]];
const mk = (s: string) => `/api/v1/marketing/${s}`;
const meet = (s: string) => `/api/v1/meetings/${s}`;
const fin = (s: string) => new RegExp(`^/api/finance/${s}(/|$)`);
const follow = /^\/api\/(leads|deals)\/follow-ups(\/|$)/;

/** Every single page that has its own switch. A page's key, API or permission wins over its section's. */
const PAGES: Record<string, PageSpec[]> = {
  'crm.sales': [
    ['leads', 'Leads', ['leads'], ['/api/leads'], ['leads']],
    ['deals', 'Deals & Pipeline', ['deals'], ['/api/deals'], ['deals']],
    ['follow-ups', 'Follow-ups', ['follow-ups'], [follow]],
    ['sales-targets', 'Sales Targets', ['sales-targets'], ['/api/sales-targets'], ['salestargets']],
    ['field-sales', 'Field Sales Tracking', ['field-sales'], ['/api/field-sales'], ['fieldsales']],
    ['campaigns', 'Campaigns', ['campaigns'], [], ['campaigns']],
    ['reports', 'Sales Reports', ['reports'], [], ['reports']],
  ],
  'crm.forms': [
    ['website-forms', 'Website Forms', ['forms'], ['/api/forms'], ['forms']],
    ['appointments', 'Appointments', ['appointments'], ['/api/appointment-forms'], ['appointments']],
    ['popup-forms', 'Popup Forms', ['popup-forms'], ['/api/popup-forms', '/api/v1/popup-forms'], ['popupforms']],
  ],
  'crm.automation': [
    ['workflows', 'Workflows & Recipes', ['crm/automation/workflows', 'crm/automation/recipes'], ['/api/crm-automation/workflows', '/api/crm-automation/recipes']],
    ['campaigns', 'Email & WhatsApp Campaigns', ['crm/automation/email-campaigns', 'crm/automation/whatsapp-campaigns'], ['/api/crm-automation/campaigns'], ['crmautomationcampaigns']],
    ['templates', 'Message Templates', ['crm/automation/templates'], ['/api/crm-automation/templates'], ['crmautomationtemplates'], ['crm.automation.workflows', 'crm.automation.campaigns']],
    ['history', 'Automation History', ['crm/automation/history'], ['/api/crm-automation/history'], ['crmautomationlogs']],
    ['analytics', 'Analytics & Reports', ['crm/automation/analytics'], ['/api/crm-automation/analytics']],
    ['integrations', 'Channel Integrations', ['crm/automation/integrations'], ['/api/crm-automation/integrations', '/api/crm-automation/suppressions'], ['crmautomationintegrations']],
  ],
  'marketing.publish': [
    ['calendar', 'Content Calendar', ['marketing/calendar'], [mk('calendar')]],
    ['compose', 'Create Post', ['marketing/compose']],
    ['queue', 'Publishing Queue', ['marketing/queue'], [mk('publishing-queue'), mk('publishing-jobs')]],
    ['media', 'Media Library', ['marketing/media'], [mk('media')], [], ['marketing.publish.compose']],
  ],
  'marketing.engage': [
    ['inbox', 'Unified Inbox', ['marketing/inbox'], [mk('conversations'), mk('saved-replies')]],
    ['comments', 'Comments & Replies', ['marketing/comments'], [mk('comments')]],
    ['whatsapp', 'WhatsApp Marketing', ['marketing/whatsapp'], [mk('whatsapp')], ['marketingwhatsapp']],
  ],
  'marketing.grow': [
    ['campaigns', 'Campaigns', ['marketing/campaigns'], [mk('campaigns')]],
    ['audience', 'Audience & Segments', ['marketing/audience'], [mk('audiences'), mk('contacts')], [], ['marketing.grow.campaigns', 'marketing.engage.whatsapp']],
    ['automation', 'Automation', ['marketing/automation'], [mk('automations')], ['marketingautomation']],
    ['ai', 'AI Studio', ['marketing/ai'], [mk('ai')], ['marketingai']],
  ],
  'projects.work': [
    ['projects', 'Projects', ['projects'], ['/api/projects', '/api/sprints', '/api/views'], ['projects']],
    ['my-tasks', 'My Tasks', ['my-tasks']],
    ['mentions', 'Mentions', ['mentions']],
  ],
  'projects.time': [
    ['log', 'Time Log', ['=timesheet']],
    ['approvals', 'Time Approvals', ['timesheet/approvals'], ['/api/time-logs/pending']],
    ['utilisation', 'Utilisation', ['timesheet/utilisation'], ['/api/time-logs/reports']],
  ],
  'hrms.employees': [
    ['directory', 'Employee Directory', ['employees'], ['/api/employees'], ['employees'], ['hrms.attendance', 'hrms.payroll', 'hrms.performance', 'hrms.recruitment', 'projects.work']],
    ['onboarding', 'Onboarding', ['onboarding'], ['/api/onboarding'], ['onboarding']],
  ],
  'hrms.attendance': [
    ['attendance', 'Attendance', ['attendance'], ['/api/attendance'], [], ['hrms.payroll']],
    ['leave', 'Leave', ['leave'], ['/api/leaves'], [], ['hrms.payroll']],
    ['holidays', 'Holidays', ['holidays'], ['/api/holidays'], [], ['hrms.attendance.leave', 'hrms.attendance.wfh', 'hrms.attendance.attendance', 'hrms.payroll']],
    ['wfh', 'Work From Home', ['wfh'], ['/api/attendance/wfh']],
    ['shifts', 'Shifts', ['team/shifts'], ['/api/shifts'], [], ['hrms.employees', 'hrms.attendance.attendance']],
  ],
  'hrms.payroll': [
    ['loans', 'Loans & Advances', ['payroll/loans'], ['/api/loans']],
    ['tax-declarations', 'Tax Declarations', ['payroll/tax-declarations'], ['/api/tax-declarations']],
    ['form16', 'Form 16', ['payroll/form16'], ['/api/form16']],
    ['exports', 'Payroll Exports', ['payroll/exports'], ['/api/payroll/exports']],
    ['payslips', 'Payslips', ['payslips'], ['/api/payslips']],
    ['runs', 'Salary & Payroll Runs', ['=payroll', 'payroll/configuration', 'payroll/components', 'payroll/structures', 'payroll/salaries', 'payroll/runs', 'payroll/revisions', 'payroll/statutory', 'payroll/reports', 'payroll/audit'],
      ['/api/payroll/runs', '/api/salary-components', '/api/salary-structures', '/api/employee-salaries', '/api/salary-revisions']],
  ],
  'finance.billing': [
    ['catalog', 'Service Catalog', ['settings/catalog'], ['/api/catalog'], ['catalog'], ['finance.billing.quotations', 'finance.billing.invoices']],
    ['quotations', 'Quotations', ['quotations'], ['/api/quotations'], ['quotations']],
    ['invoices', 'Invoices', ['invoices'], ['/api/invoices'], ['invoices'], ['finance.payments']],
  ],
  'finance.payments': [
    ['transactions', 'All Transactions', ['finance/transactions'], [fin('transactions')]],
    ['collections', 'Payment Collections', ['finance/collections'], [fin('collections')]],
    ['outstanding', 'Outstanding Payments', ['finance/outstanding'], [fin('outstanding')]],
    ['reminders', 'Payment Reminders', ['finance/reminders'], [fin('reminders')]],
    ['refunds', 'Refunds', ['finance/refunds'], [fin('refunds')], ['financerefunds']],
  ],
  'finance.expenses': [
    ['claims', 'Expense Claims', ['=expenses', 'expenses/all', 'expenses/my', 'expenses/new'], ['/api/expenses'], ['expenses', 'expenseall']],
    ['approvals', 'Approvals', ['expenses/approvals'], [], ['expenseapprovals']],
    ['categories', 'Expense Categories', ['expenses/categories'], ['/api/expense-categories'], [], ['finance.expenses.claims']],
    ['vendors', 'Vendors', ['expenses/vendors'], ['/api/expense-vendors'], [], ['finance.expenses.claims']],
    ['policies', 'Expense Policies', ['expenses/policies'], ['/api/expense-policies'], [], ['finance.expenses.claims']],
  ],
  'meetings.scheduling': [
    ['types', 'Meeting Types', ['meetings/types'], [meet('types')], ['meetings.manage_types*'], ['meetings.meetings']],
    ['availability', 'Availability', ['meetings/availability'], [meet('availability')], ['meetings.manage_availability*'], ['meetings.meetings']],
    ['integrations', 'Integrations', ['meetings/integrations'], [meet('integrations')], ['meetings.manage_integrations*'], ['meetings.meetings']],
    ['booking-pages', 'Booking Pages', [], [meet('booking-pages')], ['meetings.manage_booking*']],
  ],
  'meetings.insights': [
    ['participants', 'Participants', ['meetings/participants'], [meet('participants')], ['meetings.manage_participants*'], ['meetings.meetings']],
    ['reports', 'Reports', ['meetings/reports'], [meet('reports')], ['meetings.view_reports*']],
  ],
};
for (const m of GLOBAL_MODULES) for (const p of m.parts) {
  const specs = PAGES[p.key];
  if (specs) p.pages = specs.map(([slug, name, paths, apis = [], permissionKeys = [], keepReadFor]) => part(`${p.key}.${slug}`, name, '', permissionKeys, paths, apis, keepReadFor));
}

export const GLOBAL_MODULE_KEYS = GLOBAL_MODULES.map((m) => m.key);
const ALL_PARTS = GLOBAL_MODULES.flatMap((m) => m.parts.flatMap((p) => [p, ...(p.pages || [])]));
/** Every section and page key. */
export const GLOBAL_PART_KEYS = ALL_PARTS.map((p) => p.key);

const keyScore = (pattern: string, key: string): number =>
  pattern.endsWith('*') ? (key.startsWith(pattern.slice(0, -1)) ? pattern.length - 1 : -1) : pattern === key ? pattern.length + 1 : -1;

/** The candidates with the best (most specific) score. */
function best<T>(items: T[], score: (item: T) => number): T[] {
  let top = -1;
  let out: T[] = [];
  for (const item of items) {
    const s = score(item);
    if (s > top) { top = s; out = [item]; } else if (s === top && s >= 0) out.push(item);
  }
  if (top < 0) return [];
  // On a tie between a section and one of its own pages, the page decides.
  return out.filter((x) => !out.some((y) => y !== x && (y as any).key?.startsWith(`${(x as any).key}.`)));
}

const partsOfPermission = (k: string) => best(ALL_PARTS, (p) => Math.max(-1, ...p.permissionKeys.map((x) => keyScore(x, k))));

export function globalModuleOfPermission(key: string): string | null {
  const k = String(key || '').toLowerCase();
  const found = partsOfPermission(k)[0];
  if (found) return found.key.split('.')[0];
  return GLOBAL_MODULES.find((m) => m.permissionKeys.some((p) => keyScore(p, k) >= 0))?.key ?? null;
}

/** The module an API path belongs to, for the modules that are not closed through billing routes (clients, meetings, support, utility). */
export function globalModuleForPath(path: string): string | null {
  const p = String(path || '').toLowerCase();
  for (const m of GLOBAL_MODULES) for (const r of m.routes) if (p === r || p.startsWith(r + '/')) return m.key;
  return null;
}

/**
 * Everything that is effectively off for a stored list of switched-off keys: the keys themselves, everything inside
 * them, and a section or module whose contents are all off.
 */
export function expandOff(stored: readonly string[]): string[] {
  const out = new Set(stored);
  for (const m of GLOBAL_MODULES) {
    for (const p of m.parts) {
      if (out.has(m.key)) out.add(p.key);
      if (out.has(p.key)) p.pages?.forEach((g) => out.add(g.key));
      else if (p.pages?.length && p.pages.every((g) => out.has(g.key))) out.add(p.key);
    }
    if (!out.has(m.key) && m.parts.every((p) => out.has(p.key))) out.add(m.key);
  }
  return [...out];
}

/** Is this permission key hidden? `off` is an expanded list. */
export function isPermissionOff(key: string, off: readonly string[]): boolean {
  const k = String(key || '').toLowerCase();
  const moduleKey = globalModuleOfPermission(k);
  if (!moduleKey) return false;
  if (off.includes(moduleKey)) return true;
  const parts = partsOfPermission(k);
  // A key of the module itself (e.g. marketing settings) stays while the module is on.
  const own = GLOBAL_MODULES.find((m) => m.key === moduleKey)!.permissionKeys;
  if (own.includes(k) && !parts.some((p) => p.permissionKeys.includes(k))) return false;
  return parts.length > 0 && parts.every((p) => off.includes(p.key));
}

const apiScore = (pattern: string | RegExp, path: string): number => {
  if (typeof pattern !== 'string') { const m = pattern.exec(path); return m ? m[0].length : -1; }
  return path === pattern || path.startsWith(pattern + '/') ? pattern.length : -1;
};

const SECTIONS = GLOBAL_MODULES.flatMap((m) => m.parts);
/** The section a page belongs to (undefined for a section itself). */
const sectionOf = (key: string) => (key.split('.').length > 2 ? SECTIONS.find((p) => key.startsWith(`${p.key}.`)) : undefined);

/** The switched-off part or module that closes this API call, or null when the call is allowed. */
export function blockedApi(method: string, rawPath: string, off: readonly string[]): { key: string; name: string } | null {
  if (!off.length) return null;
  const path = String(rawPath || '').toLowerCase().replace(/\/+$/, '');
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase());
  // A page inside a switched-off section answers as that section.
  const parts = [...new Set(best(ALL_PARTS, (p) => Math.max(-1, ...p.apis.map((a) => apiScore(a, path)))).map((p) => {
    const section = sectionOf(p.key);
    return section && off.includes(section.key) ? section : p;
  }))];
  if (parts.length) {
    if (!parts.every((p) => off.includes(p.key))) return null;
    const owner = GLOBAL_MODULES.find((m) => m.key === parts[0].key.split('.')[0])!;
    if (off.includes(owner.key)) return { key: owner.key, name: owner.name };
    // Lookups only stay open for a single switched-off part; a whole module off closes everything.
    if (read && parts.some((p) => p.keepReadFor?.some((k) => !off.includes(k)))) return null;
    return { key: parts[0].key, name: parts[0].name };
  }
  // Anything else under a module's own prefix (e.g. /api/v1/meetings) closes with the module.
  const prefixes: Record<string, string[]> = { marketing: ['/api/v1/marketing', '/api/campaigns'], meetings: ['/api/v1/meetings'] };
  const m = GLOBAL_MODULES.find((x) => off.includes(x.key) && (prefixes[x.key] || []).some((r) => apiScore(r, path) >= 0));
  return m ? { key: m.key, name: m.name } : null;
}

/** Pages and permission-key patterns the web app must hide, for an expanded list. */
export function hiddenInApp(off: readonly string[], permissionKeys: readonly string[]): { paths: string[]; permissions: string[] } {
  const paths = new Set<string>();
  for (const m of GLOBAL_MODULES) {
    if (off.includes(m.key)) m.paths.forEach((p) => paths.add(p));
    m.parts.flatMap((p) => [p, ...(p.pages || [])]).filter((p) => off.includes(p.key)).forEach((p) => p.paths.forEach((x) => paths.add(x)));
  }
  const known = [...permissionKeys, ...ALL_PARTS.flatMap((p) => p.permissionKeys.filter((k) => !k.endsWith('*')))];
  return { paths: [...paths], permissions: [...new Set(known.map((k) => k.toLowerCase()).filter((k) => isPermissionOff(k, off)))] };
}

interface Node { key: string; name: string; children: Node[] }
const TREE: Node[] = GLOBAL_MODULES.map((m) => ({
  key: m.key, name: m.name,
  children: m.parts.map((p) => ({ key: p.key, name: p.name, children: (p.pages || []).map((g) => ({ key: g.key, name: g.name, children: [] })) })),
}));

/** The chain from the module down to this key (empty for an unknown key). */
function chain(key: string, nodes: Node[] = TREE): Node[] {
  for (const n of nodes) {
    if (n.key === key) return [n];
    const below = chain(key, n.children);
    if (below.length) return [n, ...below];
  }
  return [];
}
const below = (n: Node): string[] => n.children.flatMap((c) => [c.key, ...below(c)]);

/** "CRM → Forms → Popup Forms" */
export function switchLabel(key: string): string {
  const names = chain(key).map((n) => n.name);
  return names.length ? names.join(' → ') : key;
}

/**
 * The new stored list after switching `keys` on or off (pure).
 * Switching on one thing inside a switched-off module or section leaves its neighbours off, and switching on
 * something whose contents are all off brings the contents back.
 */
export function applySwitch(current: readonly string[], keys: readonly string[], enabled: boolean): string[] {
  const off = new Set(current);
  if (!enabled) { keys.forEach((k) => off.add(k)); return [...off]; }
  for (const key of keys) {
    const path = chain(key);
    const node = path[path.length - 1];
    let wasOff = false; // once something above was off, everything off the way down to this key stays off
    for (const [i, parent] of path.slice(0, -1).entries()) {
      wasOff = off.delete(parent.key) || wasOff;
      if (!wasOff) continue;
      parent.children.filter((c) => c.key !== path[i + 1].key).forEach((c) => off.add(c.key));
    }
    off.delete(key);
    const expanded = expandOff([...off]);
    if (node?.children.length && node.children.every((c) => expanded.includes(c.key))) below(node).forEach((k) => off.delete(k));
  }
  return [...off];
}
