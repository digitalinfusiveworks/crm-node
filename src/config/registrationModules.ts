// Registration-time module catalog — the 5 solution categories shown on the
// "choose your modules" step of signup (between Company and Business/Legal).
//
// Deliberately NOT the same thing as the `Module` collection / config/modules.ts
// (that catalog backs Team permissions — Role, PermissionMatrix, etc. — and is
// left untouched). This is a much coarser, marketing-facing grouping used only
// to record what a new workspace says it's interested in at signup time. The
// `features` array per category is purely display copy shown on the card; the
// user picks a CATEGORY (`key`), never an individual feature, and only the
// picked category keys are ever sent to / stored by the backend.
export interface RegistrationModuleCategory {
  key: string;
  label: string;
  tagline: string;
  features: string[];
}

export const REGISTRATION_MODULE_CATEGORIES: RegistrationModuleCategory[] = [
  {
    key: 'crm_sales',
    label: 'CRM & Sales',
    tagline: 'Everything to capture, work and close a deal',
    features: [
      'Leads & Contacts Management',
      'Lead Auto-Assignment',
      'Duplicate Detection & Merge',
      'Deals & Sales Pipeline',
      'Follow-up Manager',
      'Activity Timeline',
      'Custom Fields',
      'Sales Targets',
      'Field Sales Tracking',
    ],
  },
  {
    key: 'finance',
    label: 'Finance',
    tagline: 'Quote, sign and get paid without leaving the CRM',
    features: [
      'Product / Service Catalog',
      'Quotations & E-Signature',
      'Invoicing & Payment Links',
    ],
  },
  {
    key: 'lead_capture',
    label: 'Lead Capture & Integrations',
    tagline: 'Turn traffic and ads into leads, automatically',
    features: [
      'Website Forms Builder',
      'Appointment Booking Forms',
      'Popup Forms',
      'QR Code Lead Forms',
      'Meta Lead Ads Sync',
    ],
  },
  {
    key: 'projects_tasks',
    label: 'Projects & Tasks',
    tagline: 'Plan, track and deliver client and internal work',
    features: [
      'Project Workspaces',
      'Kanban / Sprint / Gantt Views',
      'Task Management',
      'My Tasks',
      'Time Tracking',
      'Comments & Mentions',
      'File Attachments',
    ],
  },
  {
    key: 'hr_operations',
    label: 'HR & Operations',
    tagline: 'Run people operations end to end',
    features: [
      'Employee Directory',
      'Attendance',
      'Leave Management',
      'Payroll & Payslips',
      'Recruitment (ATS)',
      'Performance & Appraisals',
      'Work From Home',
      'Shifts',
      'Policies Management',
      'Expense Management',
      'Employee Onboarding',
    ],
  },
];

export const REGISTRATION_MODULE_KEYS = REGISTRATION_MODULE_CATEGORIES.map((c) => c.key);