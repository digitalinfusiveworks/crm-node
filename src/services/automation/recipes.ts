import { Step } from './rules';
import { STARTER_BY_KEY } from './starterTemplates';

/**
 * Ready-made workflows.
 *
 * Every email step names a starter template (`templateKey`, see starterTemplates.ts); using a recipe installs the
 * templates it needs and fills in the template ids, so the result validates and can be activated straight away.
 * WhatsApp steps are optional extras: WhatsApp templates must be approved by Meta, so the recipe can't ship them.
 * They are left out unless the person chooses to include them (and then they pick their approved template).
 *
 * Rule for recipe authors (enforced by tests/unit/automationRecipes.test.ts): with WhatsApp steps removed and the
 * starter templates installed, every recipe passes validateWorkflow with no issues.
 */
export type RecipeCategory = 'Forms & bookings' | 'New leads' | 'Follow-up & nurture' | 'Win-back' | 'Deals';
export const RECIPE_CATEGORIES: Array<{ key: RecipeCategory; blurb: string }> = [
  { key: 'Forms & bookings', blurb: 'Reply the moment a form, booking or popup comes in.' },
  { key: 'New leads', blurb: 'Welcome, route and respond to every new lead.' },
  { key: 'Follow-up & nurture', blurb: 'Never let a lead go quiet or a follow-up slip.' },
  { key: 'Win-back', blurb: 'Bring cold and lost leads back into the conversation.' },
  { key: 'Deals', blurb: 'Move deals forward, then turn winners into advocates.' },
];

export type RecipeSetup = 'form' | 'sources';
export interface Recipe {
  key: string; title: string; description: string; category: RecipeCategory; icon: string; popular?: boolean;
  trigger: { type: string; config?: Record<string, any>; filters?: Record<string, any> };
  steps: Step[];
  /** What the person should still choose when using it: which form/booking/popup it applies to, or which lead sources. */
  setup?: RecipeSetup[];
  exit?: { onResponse?: boolean; onDealClosed?: boolean; onStatuses?: string[] };
  entry?: { reentry: 'never' | 'after_completion' | 'always'; cooldownDays: number };
}

const yesEnd = { yes: { action: 'end' }, no: { action: 'continue' } };
const step = (id: string, type: string, title: string, config: Record<string, any> = {}): Step => ({ id, type, title, config });
/** Email step bound to a starter template. */
const mail = (id: string, title: string, templateKey: string, extra: Record<string, any> = {}): Step => step(id, 'email', title, { templateKey, templateId: null, onBlocked: 'continue', ...extra });
/** Optional WhatsApp step: the person chooses their own approved template. */
const wa = (id: string, title: string): Step => step(id, 'whatsapp', title, { templateId: null, onBlocked: 'continue' });
const wait = (id: string, amount: number, unit: 'minutes' | 'hours' | 'days', title?: string): Step => step(id, 'wait', title ?? `Wait ${amount} ${amount === 1 ? unit.replace(/s$/, '') : unit}`, { amount, unit });
const unless = (id: string, title: string, check: string, extra: Record<string, any> = {}): Step => step(id, 'condition', title, { check, ...yesEnd, ...extra });
const responded = (id: string) => unless(id, 'Did the lead respond?', 'responded');
const contacted = (id: string) => unless(id, 'Did a person log contact?', 'contact_logged');
const follow = (id: string, amount: number, unit: 'minutes' | 'hours' | 'days', note: string, title = 'Create sales follow-up') => step(id, 'create_followup', title, { amount, unit, note });
const stageIs = (id: string, title: string, value: string) => step(id, 'condition', title, { check: 'stage_is', value, yes: { action: 'continue' }, no: { action: 'end' } });
const statusIs = (id: string, title: string, value: string) => step(id, 'condition', title, { check: 'status_is', value, yes: { action: 'continue' }, no: { action: 'end' } });
const ADS = ['Google Ads', 'Meta Ads', 'LinkedIn Ads', 'YouTube Ads'];
const KEEP_LOST = ['Converted', 'Duplicate', 'Junk Lead'];

export const RECIPES: Recipe[] = [
  // ═══ Forms & bookings ════════════════════════════════════════════════════
  {
    key: 'website_form_welcome', title: 'Website Form — Instant Welcome', category: 'Forms & bookings', icon: 'inbox', popular: true, setup: ['form'],
    description: 'Tell the owner, send a welcome email straight away and create a first-contact follow-up. Pick the form it applies to.',
    trigger: { type: 'form_submitted' },
    steps: [
      step('s1', 'notify_owner', 'Tell the owner', { message: 'New website form lead: {{full_name}} ({{company_name|no company}}).' }),
      mail('s2', 'Welcome email', 'form_thanks'),
      follow('s3', 2, 'hours', 'Call {{first_name|the lead}} — came in from a website form.', 'First-contact follow-up'),
    ],
  },
  {
    key: 'form_contact_acknowledge', title: 'Contact Form — Acknowledge & Follow Through', category: 'Forms & bookings', icon: 'inbox', setup: ['form'],
    description: 'Acknowledge the message, and if nobody has been in touch after a day send a "what happens next" email and set a follow-up.',
    trigger: { type: 'form_submitted' },
    steps: [
      mail('s1', 'Thanks for contacting us', 'form_thanks'),
      wait('s2', 1, 'days'),
      contacted('s3'),
      mail('s4', 'What happens next', 'form_next_steps'),
      follow('s5', 4, 'hours', 'Contact form lead has had no personal reply — reach out to {{first_name|the lead}}.'),
    ],
  },
  {
    key: 'form_quote_request', title: 'Quote Request — Fast Track', category: 'Forms & bookings', icon: 'inbox', popular: true, setup: ['form'],
    description: 'For pricing and quote forms: alert the owner, confirm to the customer, tag the lead, and escalate if it sits untouched for two days.',
    trigger: { type: 'form_submitted' },
    steps: [
      step('s1', 'notify_owner', 'Alert the owner', { message: 'Quote request from {{full_name}} ({{company_name|no company}}). Reply fast — these convert best.' }),
      mail('s2', 'Quote request received', 'form_quote_request'),
      step('s3', 'add_tag', 'Tag: quote-request', { tag: 'quote-request' }),
      follow('s4', 1, 'hours', 'Quote request — call {{first_name|the lead}} and confirm the details.', 'Call to confirm details'),
      wait('s5', 2, 'days'),
      contacted('s6'),
      step('s7', 'notify_manager', 'Escalate to manager', { message: 'Quote request from {{full_name}} is still untouched (owner: {{lead_owner|unassigned}}).' }),
    ],
  },
  {
    key: 'form_demo_request', title: 'Demo Request — Book the Call', category: 'Forms & bookings', icon: 'calendar', setup: ['form'],
    description: 'Confirm the demo request, ask for suitable times, tag the lead and nudge once if nobody has picked it up.',
    trigger: { type: 'form_submitted' },
    steps: [
      step('s1', 'notify_owner', 'Alert the owner', { message: 'Demo request from {{full_name}} ({{company_name|no company}}).' }),
      mail('s2', 'Demo request received', 'form_demo_request'),
      step('s3', 'add_tag', 'Tag: demo-request', { tag: 'demo-request' }),
      follow('s4', 1, 'hours', 'Demo request — agree a time with {{first_name|the lead}}.', 'Schedule the demo'),
      wait('s5', 1, 'days'),
      contacted('s6'),
      mail('s7', 'Nudge to pick a time', 'followup_checkin'),
    ],
  },
  {
    key: 'appointment_booked_confirmation', title: 'Appointment Booked — Confirmation', category: 'Forms & bookings', icon: 'calendar', popular: true, setup: ['form'],
    description: 'Alert the owner, confirm the booking by email (and WhatsApp if you add it), then follow up the next morning if nobody has been in touch.',
    trigger: { type: 'appointment_booked' },
    steps: [
      step('s1', 'notify_owner', 'Tell the owner', { message: 'New booking from {{full_name}}.' }),
      wa('s2', 'WhatsApp confirmation'),
      mail('s3', 'Confirmation email', 'appointment_confirmation'),
      step('s4', 'wait_until', 'Wait until 10:00 am', { hour: 10, minute: 0 }),
      contacted('s5'),
      follow('s6', 1, 'hours', 'Booking made — confirm the slot with {{first_name|the lead}}.', 'Follow-up call'),
    ],
  },
  {
    key: 'appointment_fast_track', title: 'Appointment — Owner-First Fast Track', category: 'Forms & bookings', icon: 'calendar', setup: ['form'],
    description: 'Alert the owner immediately, tag the lead as booked, send the confirmation and set a 30-minute follow-up so nothing slips.',
    trigger: { type: 'appointment_booked' },
    steps: [
      step('s1', 'notify_owner', 'Alert the owner', { message: 'New booking from {{full_name}} — confirm the slot.' }),
      step('s2', 'add_tag', 'Tag: booked', { tag: 'booked' }),
      mail('s3', 'Booking received', 'appointment_confirmation'),
      follow('s4', 30, 'minutes', 'Confirm the appointment with {{first_name|the lead}}.', 'Confirm the slot'),
      wait('s5', 1, 'days'),
      contacted('s6'),
      mail('s7', 'Confirming your slot', 'appointment_followup'),
    ],
  },
  {
    key: 'popup_lead_nurture', title: 'Popup Lead — Nurture', category: 'Forms & bookings', icon: 'spark', setup: ['form'],
    description: 'Thank a popup lead, wait until the next morning, follow up once if they have not replied, and set a sales follow-up.',
    trigger: { type: 'popup_submitted' },
    steps: [
      unless('s1', 'Has an email address?', 'has_email', { yes: { action: 'continue' }, no: { action: 'goto', to: 's6' } }),
      mail('s2', 'Thank-you email', 'popup_thanks'),
      step('s3', 'wait_until', 'Wait until 10:00 am tomorrow', { hour: 10, minute: 0 }),
      responded('s4'),
      mail('s5', 'Follow-up email', 'popup_followup'),
      follow('s6', 1, 'days', 'Popup lead — reach out to {{first_name|the lead}}.', 'Sales follow-up'),
    ],
  },
  {
    key: 'popup_quick_welcome', title: 'Popup Lead — Quick Welcome', category: 'Forms & bookings', icon: 'spark', setup: ['form'],
    description: 'The lightest option: a thank-you email and a tag so you can see which leads came from popups.',
    trigger: { type: 'popup_submitted' },
    steps: [
      unless('s1', 'Has an email address?', 'has_email', { yes: { action: 'continue' }, no: { action: 'end' } }),
      mail('s2', 'Thank-you email', 'popup_thanks'),
      step('s3', 'add_tag', 'Tag: popup-lead', { tag: 'popup-lead' }),
    ],
  },

  // ═══ New leads ═══════════════════════════════════════════════════════════
  {
    key: 'new_lead_engagement', title: 'New Lead Engagement', category: 'New leads', icon: 'users', popular: true,
    description: 'Welcome every new lead, wait a day, stop if they replied or someone called, otherwise follow up and create a sales follow-up.',
    trigger: { type: 'lead_created' },
    steps: [
      wa('s1', 'WhatsApp welcome'),
      mail('s2', 'Welcome email', 'welcome_new_lead'),
      wait('s3', 24, 'hours', 'Wait 24 hours'),
      responded('s4'),
      contacted('s5'),
      mail('s6', 'Follow-up email', 'followup_checkin'),
      follow('s7', 4, 'hours', 'Automated follow-up sent — call {{first_name|the lead}}.'),
    ],
  },
  {
    key: 'new_lead_three_touch', title: 'New Lead — 3-Email Sequence', category: 'New leads', icon: 'users',
    description: 'Welcome, a value email after two days and a polite last note after five — each one skipped the moment the lead replies or is called.',
    trigger: { type: 'lead_created' },
    steps: [
      mail('s1', 'Welcome email', 'welcome_new_lead'),
      wait('s2', 2, 'days'),
      responded('s3'),
      contacted('s4'),
      mail('s5', 'How we can help', 'followup_value'),
      wait('s6', 3, 'days'),
      responded('s7'),
      mail('s8', 'Last note', 'followup_final'),
      follow('s9', 1, 'days', 'Three emails sent with no reply — try a call to {{first_name|the lead}}.'),
    ],
  },
  {
    key: 'ads_lead_fast_response', title: 'Ad Leads — Respond Within Minutes', category: 'New leads', icon: 'zap', popular: true, setup: ['sources'],
    description: 'Paid leads go cold fast. Alert the owner, reply instantly, set a 30-minute follow-up and escalate to the manager if nobody calls within four hours.',
    trigger: { type: 'lead_source', filters: { sources: ADS } },
    steps: [
      step('s1', 'notify_owner', 'Alert the owner', { message: 'New {{lead_source|ad}} lead: {{full_name}} ({{company_name|no company}}). Call now.' }),
      wa('s2', 'WhatsApp welcome'),
      mail('s3', 'Instant reply', 'lead_source_fast_response'),
      follow('s4', 30, 'minutes', 'Ad lead — call {{first_name|the lead}} while the interest is fresh.', 'Call within 30 minutes'),
      wait('s5', 4, 'hours'),
      contacted('s6'),
      step('s7', 'notify_manager', 'Escalate to manager', { message: 'Ad lead {{full_name}} has had no contact for 4 hours (owner: {{lead_owner|unassigned}}).' }),
    ],
  },
  {
    key: 'lead_assignment_notification', title: 'Lead Assignment Notification', category: 'New leads', icon: 'bell',
    description: 'Tell the new owner, create a first-contact follow-up, and escalate to the manager if no contact is logged within a day.',
    trigger: { type: 'lead_assigned' },
    steps: [
      step('s1', 'notify_owner', 'Notify the owner', { message: 'New lead assigned to you: {{full_name}} ({{company_name|no company}}).' }),
      follow('s2', 2, 'hours', 'First contact', 'First-contact follow-up'),
      wait('s3', 24, 'hours', 'Wait 24 hours'),
      unless('s4', 'Was contact logged?', 'contact_logged'),
      step('s5', 'notify_manager', 'Escalate to manager', { message: 'First contact is overdue for {{full_name}} (owner: {{lead_owner|unassigned}}).' }),
    ],
  },
  {
    key: 'lead_assigned_intro', title: 'Lead Assigned — Introduce the Owner', category: 'New leads', icon: 'users',
    description: 'When a lead is assigned, tell the owner, introduce them to the lead by email and make sure a first call happens within a day.',
    trigger: { type: 'lead_assigned' },
    steps: [
      step('s1', 'notify_owner', 'Notify the owner', { message: 'New lead assigned to you: {{full_name}}. An introduction email is going out.' }),
      mail('s2', 'Introduce your contact', 'owner_intro'),
      follow('s3', 2, 'hours', 'Call {{first_name|the lead}} — introduction email sent.', 'First-contact follow-up'),
      wait('s4', 1, 'days'),
      contacted('s5'),
      step('s6', 'notify_manager', 'Escalate to manager', { message: 'No first contact yet with {{full_name}} (owner: {{lead_owner|unassigned}}).' }),
    ],
  },

  // ═══ Follow-up & nurture ═════════════════════════════════════════════════
  {
    key: 'sales_followup_reminder', title: 'Sales Follow-up Reminder', category: 'Follow-up & nurture', icon: 'bell', popular: true,
    description: 'Remind the owner before a follow-up is due; if it is still open afterwards, notify the manager.',
    trigger: { type: 'followup_due', config: { leadMinutes: 60 } },
    steps: [
      step('s1', 'notify_owner', 'Remind the owner', { message: 'Follow-up due {{follow_up_date|soon}}.' }),
      wait('s2', 2, 'hours'),
      unless('s3', 'Follow-up completed?', 'followup_completed'),
      step('s4', 'notify_manager', 'Escalate to manager', { message: 'A follow-up for {{full_name}} is still open (owner: {{lead_owner|unassigned}}).' }),
    ],
  },
  {
    key: 'followup_overdue_escalation', title: 'Overdue Follow-up — Escalate', category: 'Follow-up & nurture', icon: 'alert',
    description: 'When a follow-up is an hour late, nudge the owner; if it is still open four hours later, tell the manager.',
    trigger: { type: 'followup_overdue', config: { graceMinutes: 60 } },
    steps: [
      step('s1', 'notify_owner', 'Nudge the owner', { message: 'Your follow-up with {{full_name}} is overdue.' }),
      wait('s2', 4, 'hours'),
      unless('s3', 'Follow-up completed?', 'followup_completed'),
      step('s4', 'notify_manager', 'Escalate to manager', { message: '{{full_name}}: follow-up still overdue (owner: {{lead_owner|unassigned}}).' }),
    ],
  },
  {
    key: 'no_contact_escalation', title: 'No Contact Yet — Escalate', category: 'Follow-up & nurture', icon: 'alert',
    description: 'If nobody has logged contact with a lead for 24 hours, remind the owner, then escalate to the manager 12 hours later.',
    trigger: { type: 'no_contact_activity', config: { afterHours: 24 } },
    steps: [
      step('s1', 'notify_owner', 'Remind the owner', { message: 'No contact logged yet with {{full_name}} — please reach out.' }),
      wait('s2', 12, 'hours'),
      contacted('s3'),
      step('s4', 'notify_manager', 'Escalate to manager', { message: 'Still no contact with {{full_name}} (owner: {{lead_owner|unassigned}}).' }),
    ],
  },
  {
    key: 'no_response_followup', title: 'No Reply — Two Gentle Nudges', category: 'Follow-up & nurture', icon: 'reply',
    description: 'If a lead has not replied for two days, send a nudge, then a closing-the-loop email three days later, then a sales follow-up.',
    trigger: { type: 'no_response', config: { afterHours: 48 } },
    steps: [
      mail('s1', 'Gentle nudge', 'no_response_nudge'),
      wait('s2', 3, 'days'),
      responded('s3'),
      mail('s4', 'Closing the loop', 'no_response_closing'),
      follow('s5', 1, 'days', 'No reply to two emails — try a call to {{first_name|the lead}}.'),
    ],
  },
  {
    key: 'status_interested', title: 'Lead Is Interested — Keep the Momentum', category: 'Follow-up & nurture', icon: 'spark',
    description: 'When a lead is marked Interested, send next steps, set a follow-up for tomorrow and share how you can help if they go quiet.',
    trigger: { type: 'lead_status_changed', config: { toStatus: 'Interested' } },
    steps: [
      mail('s1', 'Thanks and next steps', 'stage_interested'),
      follow('s2', 1, 'days', 'Interested lead — agree the next step with {{first_name|the lead}}.'),
      wait('s3', 3, 'days'),
      responded('s4'),
      contacted('s5'),
      mail('s6', 'How we can help', 'followup_value'),
    ],
  },
  {
    key: 'status_qualified', title: 'Lead Qualified — Prepare the Proposal', category: 'Follow-up & nurture', icon: 'check',
    description: 'When a lead is qualified: confirm next steps by email, tag them, tell the manager and set a follow-up to send the proposal.',
    trigger: { type: 'lead_status_changed', config: { toStatus: 'Qualified' } },
    steps: [
      mail('s1', 'Next steps', 'stage_qualified'),
      step('s2', 'add_tag', 'Tag: qualified', { tag: 'qualified' }),
      step('s3', 'notify_manager', 'Tell the manager', { message: '{{full_name}} ({{company_name|no company}}) is qualified and ready for a proposal.' }),
      follow('s4', 1, 'days', 'Qualified — prepare and send the proposal to {{first_name|the lead}}.', 'Send the proposal'),
    ],
  },
  {
    key: 'status_contacted_recap', title: 'After the First Call — Recap Email', category: 'Follow-up & nurture', icon: 'mail',
    description: 'An hour after a lead is marked Contacted, send a short recap email and schedule the next touch in three days.',
    trigger: { type: 'lead_status_changed', config: { toStatus: 'Contacted' } },
    steps: [
      wait('s1', 1, 'hours'),
      mail('s2', 'Recap email', 'stage_contacted_recap'),
      follow('s3', 3, 'days', 'Follow up on the recap with {{first_name|the lead}}.'),
    ],
  },
  {
    key: 'status_not_qualified', title: 'Not a Fit — Polite Close', category: 'Follow-up & nurture', icon: 'mail',
    description: 'When a lead is marked Not Qualified, send a courteous closing email and tag them so they never clutter your pipeline.',
    trigger: { type: 'lead_status_changed', config: { toStatus: 'Not Qualified' } },
    exit: { onResponse: false, onDealClosed: false, onStatuses: ['Converted', 'Duplicate', 'Junk Lead'] },
    steps: [
      mail('s1', 'Polite close', 'stage_not_a_fit'),
      step('s2', 'add_tag', 'Tag: not-a-fit', { tag: 'not-a-fit' }),
    ],
  },
  {
    key: 'status_contact_in_future', title: 'Contact in Future — Remember to Come Back', category: 'Follow-up & nurture', icon: 'clock',
    description: 'Leads you parked for later: wait 30 days, and if they are still parked send a check-in and create a follow-up.',
    trigger: { type: 'lead_status_changed', config: { toStatus: 'Contact in Future' } },
    steps: [
      wait('s1', 30, 'days'),
      statusIs('s2', 'Still parked for later?', 'Contact in Future'),
      mail('s3', 'Friendly check-in', 'longterm_checkin'),
      follow('s4', 1, 'days', 'Parked lead — time to reconnect with {{first_name|the lead}}.', 'Reconnect'),
    ],
  },

  // ═══ Win-back ════════════════════════════════════════════════════════════
  {
    key: 'inactive_lead_reactivation', title: 'Inactive Lead Reactivation', category: 'Win-back', icon: 'reply', popular: true,
    description: 'Re-engage a lead with no activity for 15 days: WhatsApp (optional), wait 3 days, an email if no reply, then a sales follow-up.',
    trigger: { type: 'lead_inactive', config: { afterDays: 15 } },
    steps: [
      wa('s1', 'Reactivation WhatsApp'),
      mail('s2', 'Still interested?', 'reactivation_1'),
      wait('s3', 3, 'days'),
      responded('s4'),
      mail('s5', 'A fresh look', 'reactivation_2'),
      follow('s6', 1, 'days', 'Reactivation sent — try a call to {{first_name|the lead}}.'),
    ],
  },
  {
    key: 'long_term_nurture', title: 'Long-Term Nurture — Stay on Their Radar', category: 'Win-back', icon: 'clock',
    description: 'Leads silent for 45 days get three light touches over four weeks — each skipped the moment they reply.',
    trigger: { type: 'lead_inactive', config: { afterDays: 45 } },
    steps: [
      mail('s1', 'Friendly check-in', 'longterm_checkin'),
      wait('s2', 14, 'days'),
      responded('s3'),
      mail('s4', 'Offer to help', 'longterm_offer_help'),
      wait('s5', 14, 'days'),
      responded('s6'),
      mail('s7', 'A fresh look', 'reactivation_2'),
      follow('s8', 1, 'days', 'Long-term nurture finished — decide whether to keep or close {{full_name}}.'),
    ],
  },
  {
    key: 'lost_lead_second_chance', title: 'Lost Lead — Second Chance', category: 'Win-back', icon: 'reply',
    description: 'Two months after a lead is marked Lost, send one respectful "a fresh look" email and set a reminder to review them.',
    trigger: { type: 'lead_status_changed', config: { toStatus: 'Lost Lead' } },
    exit: { onResponse: false, onDealClosed: false, onStatuses: KEEP_LOST },
    steps: [
      wait('s1', 60, 'days'),
      mail('s2', 'A fresh look', 'reactivation_2'),
      follow('s3', 1, 'days', 'Second-chance email sent to {{first_name|the lead}} — review.', 'Review the lead'),
    ],
  },

  // ═══ Deals ═══════════════════════════════════════════════════════════════
  {
    key: 'deal_created_intro', title: 'New Deal — Kick-off', category: 'Deals', icon: 'trophy',
    description: 'When a deal is created, set expectations with the contact, record it on the deal and plan the next step for tomorrow.',
    trigger: { type: 'deal_created' },
    steps: [
      mail('s1', 'Getting started', 'deal_started'),
      step('s2', 'add_note', 'Note on the deal', { text: 'Kick-off email sent to {{full_name}}.' }),
      follow('s3', 1, 'days', 'New deal — confirm scope with {{first_name|the contact}}.', 'Plan next step'),
    ],
  },
  {
    key: 'proposal_followup', title: 'Proposal Follow-up', category: 'Deals', icon: 'mail', popular: true,
    description: 'After a proposal is sent: remind the owner, WhatsApp (optional) and email after 2 days, a decision check-in 3 days later, then a follow-up. Stops when the deal closes.',
    trigger: { type: 'proposal_sent' },
    steps: [
      step('s1', 'notify_owner', 'Remind the owner', { message: 'Proposal stage reached for {{deal_name|this deal}} — make sure the proposal has been shared.' }),
      wait('s2', 2, 'days'),
      stageIs('s3', 'Still in proposal stage?', 'prop'),
      wa('s4', 'WhatsApp follow-up'),
      mail('s5', 'Gentle reminder', 'proposal_reminder'),
      wait('s6', 3, 'days'),
      stageIs('s7', 'Still in proposal stage?', 'prop'),
      mail('s8', 'Decision check-in', 'proposal_final_checkin'),
      follow('s9', 1, 'hours', 'Proposal reminders sent — call {{first_name|the contact}} for a decision.', 'Sales follow-up'),
    ],
  },
  {
    key: 'negotiation_nudge', title: 'Negotiation — Don’t Let It Stall', category: 'Deals', icon: 'alert',
    description: 'A deal that stays in Negotiation gets a nudge to the owner, a check-in email after three days and a manager alert if it still hasn’t moved.',
    trigger: { type: 'deal_stage_changed', config: { toStage: 'neg' } },
    steps: [
      step('s1', 'notify_owner', 'Remind the owner', { message: '{{deal_name|This deal}} is in negotiation — keep it moving.' }),
      wait('s2', 3, 'days'),
      stageIs('s3', 'Still in negotiation?', 'neg'),
      mail('s4', 'Check-in email', 'negotiation_checkin'),
      wait('s5', 2, 'days'),
      stageIs('s6', 'Still in negotiation?', 'neg'),
      step('s7', 'notify_manager', 'Alert the manager', { message: '{{deal_name|A deal}} has been in negotiation for 5 days (owner: {{lead_owner|unassigned}}).' }),
      follow('s8', 1, 'hours', 'Deal stuck in negotiation — call {{first_name|the contact}}.'),
    ],
  },
  {
    key: 'deal_won', title: 'Deal Won — Welcome, Feedback & Referral', category: 'Deals', icon: 'trophy', popular: true,
    description: 'Thank the customer, record it on the deal, ask for feedback after two weeks and for a referral two weeks after that.',
    trigger: { type: 'deal_won' },
    steps: [
      mail('s1', 'Welcome aboard', 'deal_won_thanks'),
      step('s2', 'add_note', 'Note on the deal', { text: 'Confirmation sent to {{full_name}}.' }),
      wait('s3', 14, 'days'),
      mail('s4', 'How are we doing?', 'deal_won_feedback'),
      wait('s5', 14, 'days'),
      mail('s6', 'Referral request', 'deal_won_referral'),
    ],
  },
  {
    key: 'deal_lost', title: 'Deal Lost — Learn & Re-engage', category: 'Deals', icon: 'reply',
    description: 'Ask for feedback a day after a deal is lost, record it, and reach out again after 90 days.',
    trigger: { type: 'deal_lost' },
    steps: [
      wait('s1', 1, 'days'),
      mail('s2', 'Feedback request', 'deal_lost_feedback'),
      step('s3', 'add_note', 'Note on the deal', { text: 'Feedback requested; re-engagement planned in 90 days.' }),
      wait('s4', 90, 'days'),
      mail('s5', 'Keeping the door open', 'deal_lost_reengage'),
      follow('s6', 1, 'days', 'Re-engage after lost deal.', 'Re-engagement reminder'),
    ],
  },
];

// ── Helpers shared by the controller, workflowService and tests ─────────────
export const RECIPE_BY_KEY: Record<string, Recipe> = Object.fromEntries(RECIPES.map((r) => [r.key, r]));
export const recipeChannels = (r: Recipe): Array<'email' | 'whatsapp'> => (['email', 'whatsapp'] as const).filter((c) => r.steps.some((s) => s.type === c));
export const recipeTemplateKeys = (r: Recipe): string[] => [...new Set(r.steps.map((s) => s.config?.templateKey).filter(Boolean) as string[])];

/** The recipe's steps with WhatsApp steps removed unless asked for. `templateKey` is left in place; the caller swaps it for a real id. */
export function recipeSteps(r: Recipe, includeWhatsApp: boolean): Step[] {
  const keep = r.steps.filter((s) => includeWhatsApp || s.type !== 'whatsapp');
  const ids = new Set(keep.map((s) => s.id));
  return keep.map((s) => {
    const c = s.config ?? {};
    const fix = (b: any) => (b?.action === 'goto' && !ids.has(b.to) ? { action: 'continue' } : b);
    return { ...s, config: JSON.parse(JSON.stringify(s.type === 'condition' ? { ...c, yes: fix(c.yes), no: fix(c.no) } : c)) };
  });
}

/** Rough span of a recipe in days (sum of its waits) — shown as "runs over ~N days". */
export function recipeSpanDays(r: Recipe): number {
  const MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as Record<string, number>;
  const total = r.steps.filter((s) => s.type === 'wait').reduce((a, s) => a + (Number(s.config?.amount) || 0) * (MS[s.config?.unit] || 0), 0);
  return Math.round((total / 86_400_000) * 10) / 10;
}

/** What the gallery needs to draw one recipe card — no template bodies, just names. */
export function recipeCard(r: Recipe) {
  const trig = r.trigger.type;
  return {
    key: r.key, title: r.title, description: r.description, category: r.category, icon: r.icon, popular: !!r.popular,
    trigger: trig, triggerConfig: r.trigger.config ?? {}, setup: r.setup ?? [],
    defaultSources: r.trigger.filters?.sources ?? [],
    channels: recipeChannels(r), supportsWhatsApp: r.steps.some((s) => s.type === 'whatsapp'),
    steps: r.steps.map((s) => ({ id: s.id, type: s.type, title: s.title || s.type, whatsapp: s.type === 'whatsapp' })),
    stepCount: r.steps.filter((s) => s.type !== 'whatsapp').length, spanDays: recipeSpanDays(r),
    templates: recipeTemplateKeys(r).map((k) => ({ key: k, name: STARTER_BY_KEY[k]?.name ?? k })),
    // kept for older clients
    needs: recipeChannels(r),
  };
}
