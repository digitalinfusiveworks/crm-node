import Module from '../models/Module';
import { MEETING_MODULE_SEEDS } from '../services/meetingsAccess';
import { FINANCE_MODULE_SEEDS } from './financeModules';
import { MARKETING_MODULE_SEEDS } from './marketing';
import { sameModuleKey } from '../utils/permissionKey';

// Seed data — used only on first run if the modules collection is empty.
// To add a new module to the product, add it here and it will be seeded automatically.
export const MODULE_SEEDS = [
  { key: 'performance', label: 'Performance & Appraisals', description: 'Assigned goals, progress, feedback and review tasks' },
  { key: 'performanceSettings', label: 'Performance Configuration', description: 'Manage cycles, eligibility, templates and deadlines' },
  { key: 'performanceAppraisals', label: 'Performance HR Review', description: 'Read workspace reviews and approve or publish appraisals' },
  { key: 'performanceCalibration', label: 'Performance Calibration', description: 'Review and adjust appraisal ratings' },
  { key: 'performanceCompensation', label: 'Performance Recommendations', description: 'Restricted promotion and compensation proposals' },
  { key: 'performanceReports', label: 'Performance Reports', description: 'Scoped performance analytics' },
  { key: 'performanceExport', label: 'Performance Export', description: 'Export authorized performance summaries' },
  { key: 'performanceAudit', label: 'Performance Audit', description: 'Read scoped performance event history' },

  { key: 'recruitment', label: 'Recruitment', description: 'Jobs, candidates, applications, screening and interviews' },
  { key: 'recruitmentOffers', label: 'Recruitment Offers & Compensation', description: 'Sensitive offers, salary details and candidate communication' },
  { key: 'recruitmentReports', label: 'Recruitment Reports', description: 'Hiring metrics and source performance' },
  { key: 'recruitmentExport', label: 'Recruitment Export', description: 'Export candidate, application and job data' },
  { key: 'recruitmentSettings', label: 'Recruitment Settings', description: 'Pipeline stages, sources and email templates' },
  { key: 'recruitmentAudit', label: 'Recruitment Audit', description: 'Read recruitment activity history' },

  { key: 'brandAssets', label: 'Brand Assets', description: 'Client logos, brand books, typography, palettes and version history' },
  { key: 'contractsProposals', label: 'Contracts & Proposals', description: 'Client agreements, SOW, NDA, signed evidence and renewal reminders' },
  { key: 'crmAutomation', label: 'CRM Automation & Engagement', description: 'View workflows and reports; create, edit, pause and archive workflows' },
  { key: 'crmAutomationActivate', label: 'CRM Automation – Activate', description: 'Activate or resume workflows (starts real messages to contacts)' },
  { key: 'crmAutomationCampaigns', label: 'CRM Automation – Campaigns', description: 'Create and send email and WhatsApp campaigns to CRM contacts' },
  { key: 'crmAutomationTemplates', label: 'CRM Automation – Templates', description: 'Manage reusable email and WhatsApp message templates' },
  { key: 'crmAutomationIntegrations', label: 'CRM Automation – Channels', description: 'View channel status and manage the email suppression list' },
  { key: 'crmAutomationLogs', label: 'CRM Automation – History', description: 'Read message history, workflow runs and lead timelines' },
  { key: 'leads',     label: 'Leads',     description: 'Manage and track incoming leads' },
  { key: 'fieldSales', label: 'Field Sales Tracking', description: 'Customer visits, check-in/out, territories, outcomes and follow-ups' },
  { key: 'salesTargets', label: 'Sales Targets', description: 'Sales targets, allocations, achievement and forecasts' },
  { key: 'deals',     label: 'Deals',     description: 'Pipeline and deal management' },
  { key: 'clients',   label: 'Clients',   description: 'Client Directory — company profile, journey, and (later) billing/invoices' },
  { key: 'forms',     label: 'Forms',     description: 'Website forms builder & captured submissions' },
  { key: 'popupForms', label: 'Popup Forms', description: 'Website popups — builder, targeting, campaigns, submissions and analytics' },
  { key: 'contacts',  label: 'Contacts',  description: 'Contact and account directory' },
  { key: 'appointments', label: 'Appointments', description: 'Public booking pages, availability, and appointment management' },
  { key: 'campaigns', label: 'Campaigns', description: 'Email and marketing campaigns' },
  { key: 'reports',   label: 'Reports',   description: 'Analytics and performance reports' },
  { key: 'team',      label: 'Team',      description: 'Team members and roles' },
  { key: 'employees', label: 'Employee Directory', description: 'Searchable employee directory — profiles, org assignment, reporting hierarchy' },
  { key: 'onboarding', label: 'Employee Onboarding', description: 'Onboarding review queue — verify personal details and identity documents, approve/reject/request correction' },
  { key: 'settings',  label: 'Settings',  description: 'Workspace and account settings' },
  { key: 'billing',   label: 'Billing',   description: 'Subscription and billing management' },
  { key: 'support',   label: 'Support Tickets', description: 'Raise and track support tickets with the KeywordsFly team' },
  { key: 'hireServices', label: 'Hire Services', description: 'Raise and track service requirement requests with the KeywordsFly team' },
  { key: 'catalog',   label: 'Service Catalog', description: 'Manage the workspace service catalog used in quotations' },
  { key: 'projects',   label: 'Projects',   description: 'Project workspaces — boards, milestones, members' },
  { key: 'tasks',      label: 'Tasks',      description: 'Tasks, subtasks and task links inside a project' },
  { key: 'timesheets', label: 'Timesheets', description: 'Time tracking, timesheets and approval' },
  { key: 'expenses',  label: 'Expense Management', description: 'Employee expense claims, company expenses, approvals, and reimbursement/payment tracking' },
  // Meetings — 18 fine-grained keys (a key is "on" when its `read` bit is set). Defined in services/meetingsAccess.ts.
  // Finance — one key per Finance area (see config/financeModules.ts).
  ...FINANCE_MODULE_SEEDS,
  ...MEETING_MODULE_SEEDS,
  // Marketing (social publishing, inbox, WhatsApp, automation, AI) — split so sensitive actions get their own key.
  ...MARKETING_MODULE_SEEDS,
];

// Called once on server start — seeds the DB if modules collection is empty

export async function seedModules(): Promise<void> {
  const existingKeys = new Set((await Module.find().select('key').lean()).map(m => m.key));
  const missing = MODULE_SEEDS.filter(m => !existingKeys.has(m.key));
  if (!missing.length) return;

  try {
    await Module.insertMany(missing, { ordered: false });
    console.log(`Seeded ${missing.length} new module(s): ${missing.map(m => m.key).join(', ')}`);
  } catch (err: any) {
    if (err?.code === 11000) {
      console.warn('[seedModules] Some modules were already present (likely a concurrent restart) — continuing.');
    } else {
      throw err;
    }
  }
}
// Builds full-access permissions from live DB modules
export async function buildFullPermissions() {
  const modules = await Module.find({ isActive: true }).select('key');
  return modules.map(m => ({
    module: m.key,
    permission: { read: true, write: true, update: true, delete: true },
  }));
}

// Fills in missing modules (all-false) so every permission record is always complete
export async function normalizePermissions(
  custom: Array<{ module: string; permission?: { read?: boolean; write?: boolean; update?: boolean; delete?: boolean } }>
) {
  const modules = await Module.find({ isActive: true }).select('key');
  return modules.map(m => {
    const found = custom.find(p => sameModuleKey(p.module, m.key));
    return {
      module: m.key,
      permission: {
        read:   found?.permission?.read   ?? false,
        write:  found?.permission?.write  ?? false,
        update: found?.permission?.update ?? false,
        delete: found?.permission?.delete ?? false,
      },
    };
  });
}