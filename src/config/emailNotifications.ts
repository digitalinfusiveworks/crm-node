// Email notification catalog — the single source of truth for:
//   1. CATEGORIES  — the rows on the owner's "Notification settings" page
//                    (one row per module, plus the platform rows).
//   2. EMAIL TYPES — each distinct email the system can send. Every email type
//                    belongs to exactly one category, and every workspace-owned
//                    email type has an editable template (subject / body /
//                    button text) with a built-in default defined here.
//
// How an email gets its type: createActivityNotification() (and friends) is
// already called with { module, event } — resolveEmailType() maps that pair to
// an email type below. An event that isn't in this catalog sends NO email (in-app
// only), so adding a new notification never starts emailing people by surprise:
// add an entry here to opt it in.
//
// Channels: only 'email' exists today. Settings are stored per channel
// ({ email: true }) so WhatsApp/SMS can be added later as new keys without a
// data migration.

export const NOTIFICATION_CHANNELS = ['email'] as const;
export type NotificationChannel = typeof NOTIFICATION_CHANNELS[number];

export type CategoryGroup = 'platform' | 'module';

export interface EmailCategory {
  key: string;
  group: CategoryGroup;
  label: string;
  description: string;
  /** Locked rows are always on and can't be switched off by the owner. */
  locked: boolean;
  /** Default for unlocked rows when the owner has never touched the setting. */
  defaultEnabled: boolean;
  /**
   * Whether emails in this category are charged to the workspace's email
   * credits (1 credit per recipient). Platform emails (sent by Cubigent
   * itself) are never charged.
   */
  chargeable: boolean;
  /** Platform rows are delivered to the workspace owner only. */
  ownerOnly: boolean;
}

function mod(key: string, label: string, description: string): EmailCategory {
  return { key, group: 'module', label, description, locked: false, defaultEnabled: true, chargeable: true, ownerOnly: false };
}

export const EMAIL_CATEGORIES: EmailCategory[] = [
  // ─── Platform (Cubigent → workspace owner) ─────────────────────────────
  {
    key: 'subscriptionsPayments', group: 'platform', label: 'Subscriptions and payments',
    description: 'Status, changes and expiry of your subscription, billing and payment updates, and email-credit alerts.',
    locked: true, defaultEnabled: true, chargeable: false, ownerOnly: true,
  },
  {
    key: 'accountSecurity', group: 'platform', label: 'Account and its security',
    description: 'Verification codes, password resets and other important updates about your account.',
    locked: true, defaultEnabled: true, chargeable: false, ownerOnly: true,
  },
  {
    key: 'serviceStatus', group: 'platform', label: 'Service status and changes',
    description: 'Downtime, maintenance and other important information that affects how the service works.',
    locked: true, defaultEnabled: true, chargeable: false, ownerOnly: true,
  },
  {
    key: 'productUpdates', group: 'platform', label: 'Product updates and special offers',
    description: 'New features, updates to existing ones, and offers.',
    locked: false, defaultEnabled: true, chargeable: false, ownerOnly: true,
  },

  // ─── Modules (system → owner / team members, charged to email credits) ────
  mod('leads',          'Leads',               'Lead assigned, converted, and follow-up reminders.'),
  mod('deals',          'Deals',               'Stage changes, won/lost, and follow-up reminders.'),
  mod('supportTickets', 'Support Tickets',     'Status changes and replies on your support tickets.'),
  mod('hireServices',   'Hire Services',       'Status changes and replies on your service requests.'),
  mod('leave',          'Leave',               'Leave requests submitted, approved or rejected.'),
  mod('attendance',     'Attendance & Shifts', 'Attendance correction requests and shift changes.'),
  mod('wfh',            'Work From Home',      'WFH requests submitted, approved or rejected.'),
  mod('team',           'Team & Roles',        'Role, reporting manager and access changes for team members.'),
  mod('onboarding',     'Employee Onboarding', 'Onboarding submitted, approved, rejected or sent back for correction.'),
  mod('policies',       'Policies',            'New or updated policies that need acknowledgment.'),
  mod('projects',       'Projects',            'Added to a project, sprints, mentions and timer alerts.'),
  mod('tasks',          'Tasks',               'Task assigned, completed, commented, due and overdue.'),
  mod('timesheets',     'Timesheets',          'Timesheets submitted, approved or rejected.'),
  mod('todos',          'To-Do',               'Reminders for your own to-dos, when you tick “email me”.'),
  mod('forms',          'Website Forms',       'New submission received on one of your website forms.'),
  mod('formsSubmitter', 'Website Forms — confirmation to submitter',
      'Send a confirmation email to the person who submitted the form (only when the submission includes an email address).'),
  mod('appointments',   'Appointment Forms',   'New appointment booked through one of your appointment forms.'),
  mod('appointmentsSubmitter', 'Appointment Forms — confirmation to submitter',
      'Send a booking confirmation email to the person who booked (only when the booking includes an email address).'),
  mod('appointmentReminders', 'Appointment Forms — reminders to submitter',
      'Remind the person who booked: 8:00 AM on the day of the appointment and 1 hour before it starts (only when the booking includes an email address). Uses 2 email credits per booking.'),
  mod('popupForms',     'Popup Forms',         'New submission received on one of your website popups.'),
  mod('popupFormsSubmitter', 'Popup Forms — auto-response to submitter',
      'Send the popup\'s auto-response email to the visitor who submitted it (only when the popup has auto-response on and the submission includes an email address).'),
  mod('crmAutomation', 'CRM Automation & Engagement',
      'Emails that your CRM workflows and campaigns send to leads and deal contacts. Uses 1 email credit per email. Switching this off stops every automated email (workflow steps are skipped and logged).'),
];

export const CATEGORY_BY_KEY: Record<string, EmailCategory> =
  Object.fromEntries(EMAIL_CATEGORIES.map((c) => [c.key, c]));

// ─── Template variables ─────────────────────────────────────────────────────

export interface TemplateVariable { key: string; description: string; }

/** Available on every notification-driven email. */
const NOTIFICATION_VARS: TemplateVariable[] = [
  { key: 'recipient.name', description: "Recipient's name" },
  { key: 'workspace.name', description: 'Your company / workspace name' },
  { key: 'title',          description: 'Notification title, e.g. "Lead assigned to you"' },
  { key: 'message',        description: 'Notification message with the record details' },
];

const FORM_SUBMITTER_VARS: TemplateVariable[] = [
  { key: 'submitter.name',     description: "Submitter's name (from the form's name field; falls back to \"there\")" },
  { key: 'submitter.email',    description: "Submitter's email address" },
  { key: 'form.name',          description: 'Form title shown to visitors' },
  { key: 'workspace.name',     description: 'Your company / workspace name' },
  { key: 'submission.summary', description: 'Every submitted field as "Label: value" lines' },
  { key: 'submission.date',    description: 'Date and time of the submission' },
];

const APPOINTMENT_SUBMITTER_VARS: TemplateVariable[] = [
  ...FORM_SUBMITTER_VARS,
  { key: 'appointment.date',     description: 'Booked date, e.g. "Monday, 5 October 2026"' },
  { key: 'appointment.time',     description: 'Booked time range, e.g. "10:00 AM – 10:30 AM"' },
  { key: 'appointment.timezone', description: 'Timezone of the booked slot, e.g. "Asia/Kolkata"' },
];

// ─── Email types ────────────────────────────────────────────────────────────

export type EmailTypeSource = 'notification' | 'submitter' | 'system';

export interface EmailTemplateDefaults {
  subject: string;
  body: string;        // plain text with {{variables}}; blank line = new paragraph
  buttonText: string;  // '' = no button
}

export interface EmailType {
  key: string;
  category: string;
  label: string;
  source: EmailTypeSource;
  /** Workspace owner can edit the template. Platform/system emails aren't editable. */
  editable: boolean;
  /** Notification mapping — which { module, event } pairs produce this email. */
  match?: { module?: string; events: string[] };
  variables: TemplateVariable[];
  defaults: EmailTemplateDefaults;
  /** Submitter emails have no CRM record to link to, so the owner may set the button URL. */
  allowButtonUrl?: boolean;
}

const NOTIFICATION_BODY = 'Hi {{recipient.name}},\n\n{{message}}';

function n(
  key: string, category: string, label: string,
  match: { module?: string; events: string[] }, buttonText: string,
): EmailType {
  return {
    key, category, label, source: 'notification', editable: true, match,
    variables: NOTIFICATION_VARS,
    defaults: { subject: '{{title}}', body: NOTIFICATION_BODY, buttonText },
  };
}

function platform(key: string, category: string, label: string, buttonText: string,
  match?: { module?: string; events: string[] }): EmailType {
  return {
    key, category, label, source: 'notification', editable: false, match,
    variables: NOTIFICATION_VARS,
    defaults: { subject: '{{title}}', body: NOTIFICATION_BODY, buttonText },
  };
}

function system(key: string, label: string): EmailType {
  return { key, category: 'accountSecurity', label, source: 'system', editable: false, variables: [],
    defaults: { subject: '', body: '', buttonText: '' } };
}

export const EMAIL_TYPES: EmailType[] = [
  // CRM Automation & Engagement — content comes from the workflow/campaign template, not from this catalog.
  {
    key: 'automation.message', category: 'crmAutomation', label: 'CRM automation / campaign email (to lead)',
    source: 'system', editable: false, variables: [], defaults: { subject: '', body: '', buttonText: '' },
  },
  // Leads
  n('lead.assigned',    'leads', 'Lead assigned',          { module: 'lead', events: ['assigned'] },  'View lead'),
  n('lead.converted',   'leads', 'Lead converted to deal', { module: 'lead', events: ['converted'] }, 'View deal'),
  n('lead.followUpDue', 'leads', 'Lead follow-up due',     { module: 'lead', events: ['follow-up-due', 'scheduled-follow-up-due'] }, 'View lead'),

  // Deals
  n('deal.stageChanged', 'deals', 'Deal stage changed', { module: 'deal', events: ['stage-changed'] }, 'View deal'),
  n('deal.won',          'deals', 'Deal won',           { module: 'deal', events: ['won'] },  'View deal'),
  n('deal.lost',         'deals', 'Deal lost',          { module: 'deal', events: ['lost'] }, 'View deal'),
  n('deal.followUpDue',  'deals', 'Deal follow-up due', { module: 'deal', events: ['follow-up-due', 'scheduled-follow-up-due'] }, 'View deal'),

  // Support tickets / hire services
  n('supportTicket.statusChanged', 'supportTickets', 'Ticket status changed', { module: 'supportTicket', events: ['status-changed'] }, 'View ticket'),
  n('supportTicket.commentAdded',  'supportTickets', 'New reply on ticket',   { module: 'supportTicket', events: ['comment-added'] },  'View ticket'),
  n('hireService.statusChanged', 'hireServices', 'Service request status changed', { module: 'hireService', events: ['status-changed'] }, 'View request'),
  n('hireService.commentAdded',  'hireServices', 'New reply on service request',   { module: 'hireService', events: ['comment-added'] },  'View request'),

  // Leave / attendance / WFH
  n('leave.submitted', 'leave', 'Leave request submitted', { module: 'leaveRequest', events: ['submitted'] }, 'Review request'),
  n('leave.approved',  'leave', 'Leave request approved',  { module: 'leaveRequest', events: ['approved'] },  'View request'),
  n('leave.rejected',  'leave', 'Leave request rejected',  { module: 'leaveRequest', events: ['rejected'] },  'View request'),
  n('attendanceCorrection.submitted', 'attendance', 'Attendance correction submitted', { module: 'attendanceCorrection', events: ['submitted'] }, 'Review request'),
  n('attendanceCorrection.approved',  'attendance', 'Attendance correction approved',  { module: 'attendanceCorrection', events: ['approved'] },  'View request'),
  n('attendanceCorrection.rejected',  'attendance', 'Attendance correction rejected',  { module: 'attendanceCorrection', events: ['rejected'] },  'View request'),
  n('shift.changed', 'attendance', 'Shift changed', { events: ['shift-changed'] }, 'View shift'),
  n('wfh.submitted', 'wfh', 'WFH request submitted', { module: 'wfhRequest', events: ['submitted'] }, 'Review request'),
  n('wfh.approved',  'wfh', 'WFH request approved',  { module: 'wfhRequest', events: ['approved'] },  'View request'),
  n('wfh.rejected',  'wfh', 'WFH request rejected',  { module: 'wfhRequest', events: ['rejected'] },  'View request'),

  // Team / onboarding / policies
  n('team.roleChanged',    'team', 'Role or access changed',      { events: ['role-changed'] },    'Open Cubigent'),
  n('team.managerChanged', 'team', 'Reporting manager changed',   { events: ['manager-changed'] }, 'Open Cubigent'),
  n('team.accessChanged',  'team', 'Access suspended / restored', { events: ['access-suspended', 'access-restored', 'access-activated'] }, 'Open Cubigent'),
  n('onboarding.submitted',          'onboarding', 'Onboarding submitted',        { events: ['onboarding-submitted', 'onboarding-resubmitted'] }, 'Review onboarding'),
  n('onboarding.correctionRequired', 'onboarding', 'Onboarding needs correction', { events: ['onboarding-correction-required'] }, 'Update details'),
  n('onboarding.approved',           'onboarding', 'Onboarding approved',         { events: ['onboarding-approved'] }, 'Open Cubigent'),
  n('onboarding.rejected',           'onboarding', 'Onboarding rejected',         { events: ['onboarding-rejected'] }, 'Open Cubigent'),
  n('policy.published', 'policies', 'New policy published', { events: ['policy-published'] }, 'Read policy'),
  n('policy.updated',   'policies', 'Policy updated',       { events: ['policy-updated'] },   'Read policy'),

  // Projects / tasks / timesheets
  n('project.memberAdded',      'projects', 'Added to a project',     { module: 'project', events: ['project_member_added'] }, 'View project'),
  n('project.sprintStarted',    'projects', 'Sprint started',         { module: 'project', events: ['sprint_started'] },       'View project'),
  n('project.sprintEnding',     'projects', 'Sprint ending soon',     { module: 'project', events: ['sprint_ending'] },        'View project'),
  n('project.timerAutoStopped', 'projects', 'Timer auto-stopped',     { module: 'project', events: ['timer_auto_stopped'] },   'View timesheet'),
  n('project.mentioned',        'projects', 'Mentioned in a comment', { events: ['mentioned'] }, 'View comment'),
  n('task.assigned',        'tasks', 'Task assigned',            { module: 'task', events: ['task_assigned'] },         'View task'),
  n('task.completed',       'tasks', 'Task completed',           { module: 'task', events: ['task_completed'] },        'View task'),
  n('task.commented',       'tasks', 'New comment on task',      { module: 'task', events: ['task_commented'] },        'View task'),
  n('task.attachmentAdded', 'tasks', 'Attachment added to task', { module: 'task', events: ['task_attachment_added'] }, 'View task'),
  n('task.dueTomorrow',     'tasks', 'Task due tomorrow',        { module: 'task', events: ['task_due_tomorrow'] },     'View task'),
  n('task.overdue',         'tasks', 'Tasks overdue',            { module: 'task', events: ['tasks_overdue'] },         'View tasks'),
  n('timesheet.submitted', 'timesheets', 'Timesheet submitted',           { module: 'project', events: ['timesheet_submitted'] }, 'Review timesheet'),
  n('timesheet.reviewed',  'timesheets', 'Timesheet approved / rejected', { module: 'project', events: ['timesheet_approved', 'timesheet_rejected'] }, 'View timesheet'),

  // Forms / appointments — notification to the team
  n('form.submissionReceived',     'forms',        'New form submission',    { module: 'form', events: ['submission-received'] },         'View submission'),
  n('appointment.bookingReceived', 'appointments', 'New appointment booked', { module: 'appointmentForm', events: ['booking-received'] }, 'View booking'),
  n('appointment.reminderTeam',    'appointments', 'Upcoming appointment reminder', { module: 'appointmentForm', events: ['reminder-morning', 'reminder-1h'] }, 'View booking'),
  n('popupForm.submissionReceived', 'popupForms',  'New popup submission',   { module: 'popupForm', events: ['submission-received'] },       'View submission'),

  // Forms / appointments — confirmation to the person who submitted
  {
    key: 'form.submitterConfirmation', category: 'formsSubmitter', label: 'Form submission confirmation (to submitter)',
    source: 'submitter', editable: true, allowButtonUrl: true,
    variables: FORM_SUBMITTER_VARS,
    defaults: {
      subject: 'We received your submission — {{workspace.name}}',
      body: 'Hi {{submitter.name}},\n\nThank you for contacting {{workspace.name}}. We have received your submission for "{{form.name}}" and will get back to you soon.\n\nHere is a copy of what you sent us:\n\n{{submission.summary}}',
      buttonText: '',
    },
  },
  {
    key: 'appointment.submitterConfirmation', category: 'appointmentsSubmitter', label: 'Booking confirmation (to submitter)',
    source: 'submitter', editable: true, allowButtonUrl: true,
    variables: APPOINTMENT_SUBMITTER_VARS,
    defaults: {
      subject: 'Your appointment is confirmed — {{workspace.name}}',
      body: 'Hi {{submitter.name}},\n\nYour appointment with {{workspace.name}} is confirmed.\n\nDate: {{appointment.date}}\nTime: {{appointment.time}} ({{appointment.timezone}})\n\nYour details:\n\n{{submission.summary}}',
      buttonText: '',
    },
  },

  // To-Do reminders — the email deliberately carries no to-do text (jobs/utilityJobs.ts)
  n('todo.reminder', 'todos', 'To-do reminder', { module: 'todo', events: ['todo_reminder'] }, 'Open To-Do'),

  // Appointment reminders — sent by jobs/appointmentReminders.ts, never from a notification event
  {
    key: 'appointment.reminderMorning', category: 'appointmentReminders', label: 'Appointment reminder — morning of the day (to submitter)',
    source: 'submitter', editable: true, allowButtonUrl: true,
    variables: APPOINTMENT_SUBMITTER_VARS,
    defaults: {
      subject: 'Reminder: your appointment is today — {{workspace.name}}',
      body: 'Hi {{submitter.name}},\n\nThis is a reminder that you have an appointment with {{workspace.name}} today.\n\nDate: {{appointment.date}}\nTime: {{appointment.time}} ({{appointment.timezone}})\n\nYour details:\n\n{{submission.summary}}',
      buttonText: '',
    },
  },
  {
    key: 'appointment.reminderOneHour', category: 'appointmentReminders', label: 'Appointment reminder — 1 hour before (to submitter)',
    source: 'submitter', editable: true, allowButtonUrl: true,
    variables: APPOINTMENT_SUBMITTER_VARS,
    defaults: {
      subject: 'Your appointment starts in 1 hour — {{workspace.name}}',
      body: 'Hi {{submitter.name}},\n\nYour appointment with {{workspace.name}} starts in about 1 hour.\n\nDate: {{appointment.date}}\nTime: {{appointment.time}} ({{appointment.timezone}})\n\nYour details:\n\n{{submission.summary}}',
      buttonText: '',
    },
  },

  {
    // Default copy only — each popup's own auto-response (builder →
    // Notifications) overrides subject/body; see queueSubmitterConfirmation.
    key: 'popupForm.submitterConfirmation', category: 'popupFormsSubmitter', label: 'Popup auto-response (to submitter)',
    source: 'submitter', editable: true, allowButtonUrl: true,
    variables: FORM_SUBMITTER_VARS,
    defaults: {
      subject: 'Thanks for contacting {{workspace.name}}',
      body: 'Hi {{submitter.name}},\n\nThanks for contacting us. Our team will get back to you shortly.\n\nHere is a copy of what you sent us:\n\n{{submission.summary}}',
      buttonText: '',
    },
  },

  // Platform emails — sent by Cubigent, not editable by the workspace, never charged
  platform('platform.emailCreditsLow', 'subscriptionsPayments', 'Email credits running low', 'View email credits',
    { module: 'emailCredits', events: ['credits-low', 'credits-exhausted'] }),
  platform('platform.billing.trial', 'subscriptionsPayments', 'Trial started / ending', 'Open billing',
    { module: 'billing', events: ['trial-started', 'trial-ending'] }),
  platform('platform.billing.paymentReceived', 'subscriptionsPayments', 'Payment received', 'View invoice',
    { module: 'billing', events: ['payment-received', 'refund-issued'] }),
  platform('platform.billing.paymentFailed', 'subscriptionsPayments', 'Payment failed / still due', 'Pay now',
    { module: 'billing', events: ['payment-failed', 'payment-reminder'] }),
  platform('platform.billing.planChanged', 'subscriptionsPayments', 'Plan changed / ending / expired', 'Open billing',
    { module: 'billing', events: ['plan-changed', 'plan-change-scheduled', 'plan-cancelled', 'plan-ended', 'plan-expired'] }),
  platform('platform.billing.autopay', 'subscriptionsPayments', 'Auto-pay needs attention', 'Set up auto-pay',
    { module: 'billing', events: ['autopay-required'] }),
  platform('platform.billing.preDebit', 'subscriptionsPayments', 'Upcoming auto-debit / plan renewal', 'Open billing',
    { module: 'billing', events: ['pre-debit-notice', 'renewal-reminder', 'refund-requested', 'refund-request-decided'] }),
  {
    key: 'platform.accountManagerAssigned', category: 'serviceStatus', label: 'Account manager assigned',
    source: 'notification', editable: false, match: { module: 'accountManager', events: ['assigned'] },
    variables: [{ key: 'manager.name', description: 'Name of the assigned Cubigent account manager' }],
    defaults: {
      subject: 'Meet Your Dedicated Cubigent Account Manager',
      body: [
        'Hello,',
        '{{manager.name}} is your dedicated account manager. They have worked with over 100 fantastic clients (just like you!) to help them get the most out of Cubigent.',
        'If you ever need assistance with a demo, setup, customization, upgrades, extensions, or anything else, simply send them a message or give them a call. They’ll be happy to help!',
        'Want to explore Cubigent or need personalized assistance? Schedule a free demo call with our team.',
      ].join('\n\n'),
      buttonText: 'Book a Free Demo Call',
    },
  },
  platform('platform.serviceStatus', 'serviceStatus',  'Service announcement',   'Open Cubigent'),
  platform('platform.productUpdate', 'productUpdates', 'Product update / offer', 'Learn more'),
  system('system.verifyEmail',   'Email verification code'),
  system('system.resetPassword', 'Password reset code'),
  system('system.welcome',       'Welcome email'),
];

export const EMAIL_TYPE_BY_KEY: Record<string, EmailType> =
  Object.fromEntries(EMAIL_TYPES.map((t) => [t.key, t]));

/** Push notifications from the SuperAdmin can opt into email via one of these. */
export const PUSH_EMAIL_TYPE_BY_CATEGORY: Record<string, string> = {
  serviceStatus: 'platform.serviceStatus',
  productUpdates: 'platform.productUpdate',
};

// Lookup tables for resolveEmailType(): module-scoped first, then event-only
// (several controllers — team, role, shift, onboarding, policy, comments —
// call createActivityNotification without a module).
const BY_MODULE_EVENT = new Map<string, EmailType>();
const BY_EVENT_ONLY = new Map<string, EmailType>();
for (const t of EMAIL_TYPES) {
  if (!t.match) continue;
  for (const ev of t.match.events) {
    if (t.match.module) BY_MODULE_EVENT.set(`${t.match.module}::${ev}`, t);
    else BY_EVENT_ONLY.set(ev, t);
  }
}

export function resolveEmailType(module?: string | null, event?: string | null): EmailType | null {
  if (!event) return null;
  if (module) {
    const hit = BY_MODULE_EVENT.get(`${module}::${event}`);
    if (hit) return hit;
  }
  return BY_EVENT_ONLY.get(event) ?? null;
}

// Fail fast at boot if the catalog is inconsistent.
for (const t of EMAIL_TYPES) {
  if (!CATEGORY_BY_KEY[t.category]) {
    throw new Error(`[emailNotifications] email type "${t.key}" references unknown category "${t.category}"`);
  }
}
