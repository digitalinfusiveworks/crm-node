/**
 * Starter email templates for CRM Automation.
 *
 * Every recipe in recipes.ts points at one of these by `key`. When a recipe is used, the templates it needs are
 * copied into the workspace (once — see templateService.installStarterTemplates) so the workflow is ready to
 * activate immediately. After that they are the workspace's own templates: edit, duplicate or archive freely.
 *
 * Rules every template follows (enforced by tests/unit/automationStarters.test.ts):
 *  - only variables from rules.ts VARIABLES, and every variable that can be empty carries an inline fallback
 *    (`{{first_name|there}}`) so a missing value never blocks a send;
 *  - plain text body (rendered into the shared email layout, unsubscribe link added automatically);
 *  - no promises the business cannot keep (no fixed response times, prices or discounts).
 */
export type StarterGroup = 'Welcome' | 'Forms & bookings' | 'Nurture' | 'Win-back' | 'Sales stages' | 'Deals' | 'After the sale';

export interface StarterTemplate { key: string; name: string; group: StarterGroup; subject: string; preheader: string; body: string }

const SIGN = '{{assigned_user|Our team}}';
const t = (key: string, group: StarterGroup, name: string, subject: string, preheader: string, body: string): StarterTemplate => ({ key, group, name, subject, preheader, body: body.trim().replace(/^[ \t]+/gm, '') });

export const STARTER_TEMPLATES: StarterTemplate[] = [
  // ── Welcome ───────────────────────────────────────────────────────────────
  t('welcome_new_lead', 'Welcome', 'Welcome — new lead', 'Welcome, {{first_name|there}} — great to meet you', 'Thanks for getting in touch. Here is what happens next.', `
    Hi {{first_name|there}},

    Thank you for your interest in us. We have your details and one of our team will be in touch with you personally.

    If there is anything specific you would like to tell us in the meantime, just reply to this email — it comes straight to us.

    Warm regards,
    ${SIGN}`),
  t('owner_intro', 'Welcome', 'Meet your point of contact', '{{assigned_user|Your contact}} will be looking after you', 'A quick introduction so you know who to reach.', `
    Hi {{first_name|there}},

    I wanted to introduce myself — I am {{assigned_user|your point of contact}}, and I will be your main contact from here.

    I would love to understand what you are looking for and how we can help. Reply to this email with a good time to talk, or simply tell me what matters most to you and I will take it from there.

    Looking forward to speaking with you,
    {{assigned_user|Our team}}`),
  t('lead_source_fast_response', 'Welcome', 'Fast response — new enquiry', 'We received your enquiry, {{first_name|there}}', 'Thanks for reaching out — we are on it.', `
    Hi {{first_name|there}},

    Thanks for reaching out — your enquiry has landed with our team and we are on it.

    To help us give you the most useful answer, you can reply here with a little more about what you need, your timeline, and the best number to reach you.

    Speak soon,
    ${SIGN}`),

  // ── Forms & bookings ──────────────────────────────────────────────────────
  t('form_thanks', 'Forms & bookings', 'Form — thanks for contacting us', 'Thanks for contacting us, {{first_name|there}}', 'We have received your message.', `
    Hi {{first_name|there}},

    Thank you for filling in our form. We have received your message and will review it carefully before getting back to you.

    If you remember anything else that would help us, reply to this email and we will add it to your request.

    Kind regards,
    ${SIGN}`),
  t('form_quote_request', 'Forms & bookings', 'Form — quote request received', 'Your quote request is with our team, {{first_name|there}}', 'We are preparing the right options for you.', `
    Hi {{first_name|there}},

    Thank you for asking for a quote. We have your request and are putting together the options that fit what you described.

    So we can be accurate, it helps to know your timeline and any budget range you have in mind — reply with whatever you are comfortable sharing.

    Thank you,
    ${SIGN}`),
  t('form_demo_request', 'Forms & bookings', 'Form — demo request received', 'Your demo request, {{first_name|there}}', 'Let us find a time that suits you.', `
    Hi {{first_name|there}},

    Thank you for requesting a demo. We would love to show you how we can help {{company_name|your team}}.

    Reply with two or three times that suit you and the people who should join, and we will confirm a slot.

    Best,
    ${SIGN}`),
  t('form_next_steps', 'Forms & bookings', 'Form — what happens next', 'What happens next, {{first_name|there}}', 'A short summary of the next steps.', `
    Hi {{first_name|there}},

    A quick note to say we have received your details and to explain what happens next:

    1. Our team reviews what you sent us.
    2. Someone reaches out to talk through your needs.
    3. We agree the best way forward together.

    Questions in the meantime? Just reply to this email.

    Regards,
    ${SIGN}`),
  t('appointment_confirmation', 'Forms & bookings', 'Appointment — booking received', 'We have received your booking, {{first_name|there}}', 'Thanks for booking with us.', `
    Hi {{first_name|there}},

    Thank you for booking with us — we have received your appointment request.

    We will confirm the details with you directly. If you need to change anything, reply to this email and we will sort it out.

    See you soon,
    ${SIGN}`),
  t('appointment_followup', 'Forms & bookings', 'Appointment — confirming your slot', 'Confirming your appointment, {{first_name|there}}', 'A quick check so nothing gets missed.', `
    Hi {{first_name|there}},

    Just checking in about the appointment you booked. We want to make sure the time works for you and that we are prepared.

    If there is anything you would like us to know beforehand, reply here and we will have it ready.

    Thank you,
    ${SIGN}`),
  t('popup_thanks', 'Forms & bookings', 'Popup — thank you', 'Thanks for joining, {{first_name|there}}', 'Glad to have you with us.', `
    Hi {{first_name|there}},

    Thanks for signing up — we are glad to have you.

    We will share useful updates and ideas from time to time. If there is something you would like help with right now, just reply to this email.

    Warm regards,
    ${SIGN}`),
  t('popup_followup', 'Forms & bookings', 'Popup — a quick follow-up', 'Can we help with anything, {{first_name|there}}?', 'A short note from our team.', `
    Hi {{first_name|there}},

    A little while ago you signed up with us, and I wanted to check whether there is anything we can help you with.

    Tell us what you are trying to achieve and we will point you in the right direction — no obligation.

    Best wishes,
    ${SIGN}`),

  // ── Nurture ───────────────────────────────────────────────────────────────
  t('followup_checkin', 'Nurture', 'Follow-up 1 — checking in', 'Checking in, {{first_name|there}}', 'Did you get a chance to look at this?', `
    Hi {{first_name|there}},

    I wanted to follow up on our earlier message and see whether you had any questions.

    If now is not the right time, that is completely fine — just let me know and I will check back later.

    Thanks,
    ${SIGN}`),
  t('followup_value', 'Nurture', 'Follow-up 2 — how we can help', 'How we can help {{company_name|you}}', 'A bit more about what we do.', `
    Hi {{first_name|there}},

    I thought it might help to share a little more about how we work with businesses like {{company_name|yours}}.

    We focus on understanding your goals first, then recommending only what will make a real difference. If you would like to talk it through, reply with a time that suits you.

    Best regards,
    ${SIGN}`),
  t('followup_final', 'Nurture', 'Follow-up 3 — last note', 'One last note, {{first_name|there}}', 'We do not want to crowd your inbox.', `
    Hi {{first_name|there}},

    I do not want to fill your inbox, so this will be my last message for now.

    If you would still like help, reply to this email at any time and we will pick things up right where you need them. Otherwise, we wish you all the best.

    Kind regards,
    ${SIGN}`),
  t('no_response_nudge', 'Nurture', 'No reply — gentle nudge', 'Still interested, {{first_name|there}}?', 'Just floating this back to the top of your inbox.', `
    Hi {{first_name|there}},

    I am floating my last message back to the top of your inbox in case it got buried.

    A one-line reply is all I need — even "not right now" helps me know how best to support you.

    Thanks,
    ${SIGN}`),
  t('no_response_closing', 'Nurture', 'No reply — closing the loop', 'Should I close your file, {{first_name|there}}?', 'A final, friendly check.', `
    Hi {{first_name|there}},

    I have not heard back, so I will assume the timing is not right and close this out on our side for now.

    If things change, reply to this email and we will happily start again — no pressure at all.

    All the best,
    ${SIGN}`),
  t('longterm_checkin', 'Nurture', 'Staying in touch — check-in', 'Thinking of you, {{first_name|there}}', 'A friendly hello from our team.', `
    Hi {{first_name|there}},

    It has been a little while since we last spoke, and I wanted to say hello and see how things are going at {{company_name|your end}}.

    If your plans have moved forward — or changed — I would be glad to hear about it and see if we can help.

    Warm regards,
    ${SIGN}`),
  t('longterm_offer_help', 'Nurture', 'Staying in touch — offer to help', 'Can we help with your next step, {{first_name|there}}?', 'No pressure — just an open door.', `
    Hi {{first_name|there}},

    I am getting in touch to let you know our door is still open. If you are weighing options or need a second opinion, we are happy to talk it through.

    Just reply with what is on your mind.

    Best,
    ${SIGN}`),

  // ── Win-back ──────────────────────────────────────────────────────────────
  t('reactivation_1', 'Win-back', 'Reactivation — still interested?', 'Is this still on your radar, {{first_name|there}}?', 'It has been a while — can we help?', `
    Hi {{first_name|there}},

    It has been a while since we were last in touch, and I wanted to check whether this is still something you are looking at.

    If it is, tell me where things stand and I will help you move forward. If not, no worries at all.

    Thanks,
    ${SIGN}`),
  t('reactivation_2', 'Win-back', 'Reactivation — a fresh look', 'A fresh look, {{first_name|there}}', 'Things may have changed since we last spoke.', `
    Hi {{first_name|there}},

    A lot can change in a few weeks, so I wanted to offer a fresh conversation about what you need now.

    If you reply with your current priorities, I will come back with ideas tailored to them.

    Kind regards,
    ${SIGN}`),

  // ── Sales stages ──────────────────────────────────────────────────────────
  t('stage_interested', 'Sales stages', 'Interested — thanks and next steps', 'Great to hear you are interested, {{first_name|there}}', 'Here is how we can move forward together.', `
    Hi {{first_name|there}},

    Thank you for letting us know you are interested — that is great to hear.

    The best next step is a short conversation so we can understand your needs and show you what is possible. Reply with a time that works and we will set it up.

    Best regards,
    ${SIGN}`),
  t('stage_qualified', 'Sales stages', 'Qualified — next steps', 'Your next steps with us, {{first_name|there}}', 'We have what we need to move ahead.', `
    Hi {{first_name|there}},

    Thank you for sharing the details — we now have what we need to move ahead.

    We will prepare a tailored proposal for {{company_name|you}} and share it with you shortly. If anything changes on your side, let us know.

    Thanks,
    ${SIGN}`),
  t('stage_contacted_recap', 'Sales stages', 'After our conversation — recap', 'Great speaking with you, {{first_name|there}}', 'A short recap of what we discussed.', `
    Hi {{first_name|there}},

    It was good speaking with you. Thank you for your time.

    I will follow up on the points we discussed. If I have missed anything or you think of more questions, just reply to this email.

    Best regards,
    ${SIGN}`),
  t('stage_not_a_fit', 'Sales stages', 'Not a fit right now — polite close', 'Thank you, {{first_name|there}}', 'Wishing you the very best.', `
    Hi {{first_name|there}},

    Thank you for considering us. After looking at your requirements, it does not look like the right fit at the moment.

    We genuinely wish you the best, and if your needs change, you are always welcome to get back in touch.

    Kind regards,
    ${SIGN}`),

  // ── Deals ─────────────────────────────────────────────────────────────────
  t('deal_started', 'Deals', 'Deal started — what to expect', 'Getting started on {{deal_name|your project}}', 'Here is how we will work together.', `
    Hi {{first_name|there}},

    We are glad to be moving forward on {{deal_name|your project}}.

    From here we will agree the scope together, share a proposal for your review, and answer any questions along the way. If there is anything you want us to prioritise, let me know.

    Regards,
    ${SIGN}`),
  t('proposal_sent', 'Deals', 'Proposal — sent, happy to answer questions', 'Your proposal for {{deal_name|your project}}', 'Questions are always welcome.', `
    Hi {{first_name|there}},

    We have shared our proposal for {{deal_name|your project}}. Please take your time to go through it.

    I am happy to walk you through it or adjust anything that does not feel right — just reply with your questions or suggest a time to talk.

    Best regards,
    ${SIGN}`),
  t('proposal_reminder', 'Deals', 'Proposal — gentle reminder', 'Any questions on the proposal, {{first_name|there}}?', 'Just a gentle reminder.', `
    Hi {{first_name|there}},

    A gentle reminder about the proposal for {{deal_name|your project}}. Have you had a chance to review it?

    If anything is unclear or you would like changes, tell me and I will update it quickly.

    Thank you,
    ${SIGN}`),
  t('proposal_final_checkin', 'Deals', 'Proposal — decision check-in', 'Where are you with {{deal_name|the proposal}}, {{first_name|there}}?', 'We would love to hear your decision.', `
    Hi {{first_name|there}},

    I wanted to check where you have landed on the proposal for {{deal_name|your project}}.

    Whether it is a yes, a not-yet or a no, an honest answer helps both of us plan. If something is holding you back, I would be glad to help resolve it.

    Thanks,
    ${SIGN}`),
  t('negotiation_checkin', 'Deals', 'Negotiation — checking in', 'Moving {{deal_name|things}} forward, {{first_name|there}}', 'Let us close the remaining points.', `
    Hi {{first_name|there}},

    I wanted to check in on {{deal_name|our discussion}} and see whether there is anything left we should settle.

    Tell me which points matter most to you and I will do my best to find a way that works for both of us.

    Best regards,
    ${SIGN}`),

  // ── After the sale ────────────────────────────────────────────────────────
  t('deal_won_thanks', 'After the sale', 'Deal won — welcome aboard', 'Welcome aboard, {{first_name|there}}!', 'Thank you for choosing us.', `
    Hi {{first_name|there}},

    Thank you for choosing us — we are delighted to be working with {{company_name|you}}.

    We will be in touch shortly with the next steps and everything you need to get started. If you have any questions before then, reply to this email.

    Warm regards,
    ${SIGN}`),
  t('deal_won_feedback', 'After the sale', 'After the sale — how are we doing?', 'How are we doing, {{first_name|there}}?', 'Your feedback shapes what we do next.', `
    Hi {{first_name|there}},

    Now that we have been working together for a little while, I would love to hear how it is going.

    What is working well, and what could be better? A couple of lines in reply is plenty — we read every response.

    Thank you,
    ${SIGN}`),
  t('deal_won_referral', 'After the sale', 'After the sale — referral request', 'Know someone we could help, {{first_name|there}}?', 'A small favour to ask.', `
    Hi {{first_name|there}},

    It has been a pleasure working with {{company_name|you}}.

    If you know someone who could use the same kind of help, we would be grateful for an introduction. Just reply with their name or forward this email — we will take great care of them.

    Thank you,
    ${SIGN}`),
  t('deal_lost_feedback', 'After the sale', 'Deal lost — asking for feedback', 'May I ask for your feedback, {{first_name|there}}?', 'Help us improve.', `
    Hi {{first_name|there}},

    Thank you for considering us for {{deal_name|your project}}. I understand you have decided to go in a different direction.

    If you are open to it, I would appreciate a line or two on what led to your decision. It helps us improve, and there is no sales pitch attached.

    Best wishes,
    ${SIGN}`),
  t('deal_lost_reengage', 'After the sale', 'Deal lost — staying in touch', 'Keeping the door open, {{first_name|there}}', 'We would be glad to help again.', `
    Hi {{first_name|there}},

    It has been a few months since we last spoke about {{deal_name|your project}}. I wanted to check whether anything has changed on your side.

    If your plans have moved on, we would be glad to take another look together.

    Kind regards,
    ${SIGN}`),
];

export const STARTER_BY_KEY: Record<string, StarterTemplate> = Object.fromEntries(STARTER_TEMPLATES.map((s) => [s.key, s]));
