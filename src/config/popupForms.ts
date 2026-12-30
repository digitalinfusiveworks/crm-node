// Popup Forms — the single source of truth for the module's enums, defaults,
// limits and every PURE (DB-free) rule: payload normalisation, publish
// validation, page/UTM/device targeting and submission validation.
//
// Keeping these pure is deliberate: the controllers, the public endpoints and
// the unit tests (tests/popupForms.test.ts) all call the SAME functions, so a
// rule can never be enforced on one path and forgotten on another. The public
// runtime (src/assets/popup/popup.js) re-implements only the matching half
// (targeting/frequency) because it runs in the visitor's browser — keep the
// two in sync when a targeting operator is added.
//
// Popup Forms is a separate product module from Website Forms and
// Appointment Forms (handover §39). Nothing here imports from forms.ts.

import { COUNTRY_CODES, findCountry } from './countryCodes';

// ─── Enums ──────────────────────────────────────────────────────────────────

export const POPUP_TYPES = [
  'lead_capture', 'newsletter', 'contact_us', 'demo_request', 'download_resource',
  'discount_offer', 'exit_intent', 'announcement', 'consultation', 'custom',
] as const;
export type PopupType = typeof POPUP_TYPES[number];

export const POPUP_STATUSES = ['draft', 'published', 'paused', 'archived'] as const;
export type PopupStatus = typeof POPUP_STATUSES[number];

export const CAMPAIGN_STATUSES = ['draft', 'active', 'paused', 'completed', 'archived'] as const;
export type CampaignStatus = typeof CAMPAIGN_STATUSES[number];

export const BLOCK_TYPES = [
  'heading', 'text', 'image', 'video', 'icon', 'divider', 'form', 'button', 'countdown', 'html',
] as const;
export type BlockType = typeof BLOCK_TYPES[number];

export const FIELD_TYPES = [
  'first_name', 'last_name', 'email', 'phone', 'company', 'job_title', 'message',
  'dropdown', 'radio', 'checkbox', 'country', 'website', 'custom',
] as const;
export type PopupFieldType = typeof FIELD_TYPES[number];

/** Fields whose answer is picked from `options`. */
export const OPTION_FIELD_TYPES: PopupFieldType[] = ['dropdown', 'radio', 'checkbox'];

/** Where a popup field's answer lands on the Lead record. */
export const CRM_FIELDS = [
  'none', 'name.first', 'name.last', 'name.full', 'email', 'phone', 'whatsapp',
  'company', 'title', 'notes', 'companyWebsite', 'industry', 'department',
  'address.line1', 'address.city', 'address.state', 'address.postalCode', 'custom',
] as const;
export type CrmField = typeof CRM_FIELDS[number];

export const DEFAULT_CRM_FIELD: Record<PopupFieldType, CrmField> = {
  first_name: 'name.first',
  last_name:  'name.last',
  email:      'email',
  phone:      'phone',
  company:    'company',
  job_title:  'title',
  message:    'notes',
  website:    'companyWebsite',
  country:    'custom',
  dropdown:   'custom',
  radio:      'custom',
  checkbox:   'custom',
  custom:     'custom',
};

export const LAYOUTS = ['center', 'bottom_left', 'bottom_right', 'top_center', 'fullscreen', 'slide_in'] as const;
export const SIZES = ['small', 'medium', 'large', 'custom'] as const;
export const ANIMATIONS = ['fade', 'slide_up', 'slide_down', 'zoom', 'bounce', 'none'] as const;
export const SHADOWS = ['none', 'sm', 'md', 'lg'] as const;
export const CLOSE_POSITIONS = ['inside_right', 'inside_left', 'outside_right'] as const;
export const CLOSE_STYLES = ['icon', 'circle', 'text'] as const;

export const TRIGGER_TYPES = [
  'page_load', 'time_delay', 'scroll_depth', 'exit_intent', 'button_click', 'element_click',
] as const;
export type TriggerType = typeof TRIGGER_TYPES[number];

export const DELAY_UNITS = ['seconds', 'minutes'] as const;
export const BUTTON_TRIGGER_MODES = ['css_selector', 'element_id', 'data_attribute'] as const;
export const MOBILE_EXIT_FALLBACKS = ['scroll_up', 'time_delay', 'none'] as const;

export const PAGE_OPERATORS = ['equals', 'contains', 'starts_with', 'not_contains'] as const;
export type PageOperator = typeof PAGE_OPERATORS[number];

export const UTM_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;
export type UtmParam = typeof UTM_PARAMS[number];
export const UTM_OPERATORS = ['equals', 'not_equals', 'contains'] as const;

export const DEVICES = ['desktop', 'tablet', 'mobile'] as const;
export type Device = typeof DEVICES[number];
export const VISITOR_TYPES = ['all', 'new', 'returning'] as const;

export const FREQUENCY_MODES = [
  'every_visit', 'once_per_session', 'once_per_day', 'once_per_week', 'once_per_visitor', 'after_visits',
] as const;

export const SUCCESS_ACTIONS = ['message', 'redirect', 'download', 'close'] as const;

export const CONTACT_ACTIONS = ['create', 'update', 'create_or_update'] as const;
export const ASSIGNMENT_MODES = ['owner', 'user', 'team', 'round_robin', 'auto_rule'] as const;
export const PIPELINE_TARGETS = ['lead', 'deal'] as const;
export const DEAL_STAGES = ['lead', 'qual', 'prop', 'neg'] as const;

export const LEAD_STATUSES = [
  'Assigned', 'Not Contacted', 'Attempted to Contact', 'Contacted', 'Follow-up Scheduled',
  'Contact in Future', 'Interested', 'Pre-Qualified', 'Qualified',
] as const;

/** Lead.source values this module may set ('auto' = derive from UTM/referrer). */
export const LEAD_SOURCES = [
  'auto', 'Website (Organic)', 'Website (Direct)', 'Contact Form', 'Google Ads', 'Meta Ads',
  'LinkedIn Ads', 'YouTube Ads', 'Facebook', 'Instagram', 'LinkedIn', 'SEO (Organic Search)',
  'Email Marketing', 'Other',
] as const;

/** Tracking events the runtime may send. `submitted` is written server-side
 *  by the submit endpoint only, so a script can't inflate conversions. */
export const CLIENT_EVENT_TYPES = ['viewed', 'engaged', 'form_started', 'field_interaction', 'closed', 'abandoned'] as const;
export const EVENT_TYPES = [...CLIENT_EVENT_TYPES, 'submitted'] as const;
export type PopupEventType = typeof EVENT_TYPES[number];

export const CRM_STATUSES = ['pending', 'lead_created', 'lead_updated', 'deal_created', 'skipped', 'no_match', 'failed'] as const;
export type CrmStatus = typeof CRM_STATUSES[number];

// ─── Limits ─────────────────────────────────────────────────────────────────

export const LIMITS = {
  maxBlocks: 30,
  maxFields: 25,
  maxOptions: 50,
  maxTextLength: 5000,
  maxHtmlLength: 20000,
  maxPageRules: 25,
  maxUtmRules: 10,
  maxTags: 20,
  /** Default ceiling for the Time Delay trigger; the workspace can lower/raise it (1–86400). */
  defaultMaxDelaySeconds: 3600,
  absoluteMaxDelaySeconds: 86400,
  maxAfterVisits: 1000,
  maxSubmissionKeys: 60,
  maxSubmissionValueLength: 5000,
  /** A field's regex pattern is only run on answers up to this long. Even a
   *  "safe" pattern can be polynomial (e.g. \d+\d+$), so the input is capped. */
  maxPatternInputLength: 300,
  exportRowCap: 50000,
};

/**
 * Why a field's validation pattern is unsafe to run on visitor input, or ''
 * when it is fine. Rejects the shapes that cause catastrophic backtracking —
 * a repeated group that itself contains a repeat or an alternation, e.g.
 * (a+)+  ([a-z]+\s?)+  (a|aa)*  (\w*)*  — and back-references (\1).
 * Mirrored in the builder (popupShared.js#unsafePatternReason).
 */
export function unsafePatternReason(pattern: string): string {
  if (!pattern) return '';
  if (pattern.length > 300) return 'Pattern is too long (max 300 characters)';
  try { new RegExp(pattern); } catch { return "That isn't a valid regular expression"; }
  const NESTED = 'This pattern repeats a group that already repeats (like (a+)+) — it can freeze the server. Simplify it, e.g. ^[A-Za-z ]+$';
  // One frame per open group: does its body contain a quantifier / an alternation?
  const stack: Array<{ quant: boolean; alt: boolean }> = [{ quant: false, alt: false }];
  const isQuantAt = (i: number) => {
    const c = pattern[i];
    if (c === '+' || c === '*' || c === '?') return true;
    return c === '{' && /^\{\d+(,\d*)?\}/.test(pattern.slice(i));
  };
  // Quantifiers that let a group repeat (a trailing ? or {0,1} does not).
  const isRepeatAt = (i: number) => {
    const c = pattern[i];
    if (c === '+' || c === '*') return true;
    const m = c === '{' ? /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i)) : null;
    return !!m && (m[2] !== undefined ? (m[3] === '' || Number(m[3]) > 1) : Number(m[1]) > 1);
  };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    const top = stack[stack.length - 1];
    if (c === '\\') {
      if (/[1-9k]/.test(pattern[i + 1] || '')) return 'Back-references (\\1) are not allowed in field patterns';
      i++; continue;
    }
    if (c === '[') { // skip a character class — quantifier chars inside it are literals
      i++;
      if (pattern[i] === '^') i++;
      if (pattern[i] === ']') i++;
      while (i < pattern.length && pattern[i] !== ']') { if (pattern[i] === '\\') i++; i++; }
      continue;
    }
    if (c === '(') {
      stack.push({ quant: false, alt: false });
      if (pattern[i + 1] === '?') { // (?: (?= (?! (?<= (?<! (?<name>
        i++;
        if (pattern[i + 1] === '<' && pattern[i + 2] !== '=' && pattern[i + 2] !== '!') { while (i < pattern.length && pattern[i] !== '>') i++; }
        else i++;
      }
      continue;
    }
    if (c === ')') {
      const inner = stack.pop()!;
      const parent = stack[stack.length - 1] || { quant: false, alt: false };
      if (isRepeatAt(i + 1) && (inner.quant || inner.alt)) return NESTED;
      if (inner.quant || isQuantAt(i + 1)) parent.quant = true;
      continue;
    }
    if (c === '|') { top.alt = true; continue; }
    if (isQuantAt(i)) top.quant = true;
  }
  return '';
}

/**
 * True for addresses a webhook must never be sent to: loopback, private
 * (10/8, 172.16/12, 192.168/16), link-local incl. cloud metadata
 * (169.254.169.254), carrier-grade NAT, "this network", multicast/reserved,
 * and their IPv6 equivalents (::1, fc00::/7, fe80::/10, IPv4-mapped).
 */
export function isPrivateAddress(ip: string): boolean {
  const a = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return isPrivateAddress(mapped[1]);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return x === 0 || x === 10 || x === 127 || x >= 224
      || (x === 100 && y >= 64 && y <= 127)
      || (x === 169 && y === 254)
      || (x === 172 && y >= 16 && y <= 31)
      || (x === 192 && y === 168)
      || (x === 192 && y === 0 && Number(v4[3]) === 0) // 192.0.0.0/24 (IETF protocol assignments)
      || (x === 198 && (y === 18 || y === 19));
  }
  if (a.includes(':')) {
    if (a === '::' || a === '::1') return true;
    return /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a);
  }
  return false;
}

/**
 * Why a webhook URL may not be used, or '' when it may. Catches what can be
 * seen from the URL alone (localhost, internal names, private IP literals);
 * sendWebhook() also checks the address the hostname RESOLVES to, at send time.
 */
export function webhookUrlProblem(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { return 'Webhook URL is not a valid address'; }
  if (u.protocol !== 'https:') return 'Webhook URL must start with https://';
  if (u.username || u.password) return 'Webhook URL must not contain a username or password';
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !host.includes(':')) {
    return 'Webhook URL must be a public internet address, not an internal one';
  }
  if (isPrivateAddress(host)) return 'Webhook URL must be a public internet address, not a private or internal IP';
  return '';
}

/** A pattern that is safe to store and run, or '' when it isn't. */
export function safePattern(pattern: unknown): string {
  if (typeof pattern !== 'string' || !pattern) return '';
  return unsafePatternReason(pattern) ? '' : pattern;
}

// ─── Small helpers ──────────────────────────────────────────────────────────

const oneOf = <T extends readonly string[]>(list: T, v: unknown, fallback: T[number]): T[number] =>
  (typeof v === 'string' && (list as readonly string[]).includes(v) ? v : fallback) as T[number];

const str = (v: unknown, max = 500, fallback = ''): string =>
  typeof v === 'string' ? v.slice(0, max) : typeof v === 'number' ? String(v).slice(0, max) : fallback;

const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);

const num = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const color = (v: unknown, fallback: string) => (typeof v === 'string' && HEX_RE.test(v.trim()) ? v.trim() : fallback);

export function genId(prefix = 'b'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
}

/** http(s) or site-relative URL only — never javascript:/data: (rendered into customers' sites). */
export function safeUrl(v: unknown, allowRelative = true): string {
  if (typeof v !== 'string') return '';
  const s = v.trim().slice(0, 2000);
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (allowRelative && s.startsWith('/') && !s.startsWith('//')) return s;
  return '';
}

/** Strip ASCII control chars (except tab/newline) and trim. */
export function cleanText(v: unknown, max = LIMITS.maxTextLength): string {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

// ─── Default configs ────────────────────────────────────────────────────────

export function defaultDesign() {
  return {
    layout: 'center' as const,
    size: 'medium' as const,
    width: 480,
    height: 0, // 0 = auto
    bgColor: '#ffffff',
    bgImage: '',
    textColor: '#1a1d29',
    accentColor: '#6d54f4',
    borderWidth: 0,
    borderColor: '#e4e6ef',
    radius: 16,
    shadow: 'lg' as const,
    overlay: true,
    overlayColor: '#0f1222',
    overlayOpacity: 55,
    padding: 28,
    spacing: 14,
    animation: 'fade' as const,
    fontFamily: 'inherit',
    close: {
      show: true,
      position: 'inside_right' as const,
      style: 'icon' as const,
      color: '#6b7085',
      closeOnOverlay: true,
      closeOnEsc: true,
    },
  };
}

export function defaultDisplayRules() {
  return {
    trigger: 'time_delay' as TriggerType,
    triggerConfig: { value: 5, unit: 'seconds' } as Record<string, any>,
    priority: 0,
  };
}

export function defaultTargeting() {
  return {
    pages: { mode: 'all' as 'all' | 'rules', match: 'any' as 'any' | 'all', rules: [] as Array<{ operator: PageOperator; value: string }> },
    devices: [...DEVICES] as Device[],
    visitorType: 'all' as typeof VISITOR_TYPES[number],
    utm: { match: 'all' as 'any' | 'all', rules: [] as Array<{ param: UtmParam; operator: string; value: string }> },
  };
}

export function defaultFrequency() {
  return {
    mode: 'once_per_session' as typeof FREQUENCY_MODES[number],
    visits: 2,
    stopAfterSubmit: true,
    closeCooldownDays: 0,
  };
}

export function defaultSuccess() {
  return {
    action: 'message' as typeof SUCCESS_ACTIONS[number],
    message: "Thanks! We'll contact you shortly.",
    redirectUrl: '',
    downloadUrl: '',
    downloadLabel: 'Download now',
    autoCloseSeconds: 0,
  };
}

export function defaultCrm() {
  return {
    enabled: true,
    contactAction: 'create_or_update' as typeof CONTACT_ACTIONS[number],
    createLead: true,
    leadStatus: 'Not Contacted' as string,
    leadSource: 'auto' as string,
    assignment: { mode: 'owner' as typeof ASSIGNMENT_MODES[number], userId: null as string | null, userModel: 'TeamMember' as 'User' | 'TeamMember', departmentId: null as string | null },
    tags: ['Website Popup'] as string[],
    pipeline: { target: 'lead' as typeof PIPELINE_TARGETS[number], dealStage: 'lead' as typeof DEAL_STAGES[number] },
  };
}

export function defaultNotifications() {
  return {
    internal: { enabled: true, notifyAdmins: true, notifyAssignee: true, departmentIds: [] as string[] },
    autoResponse: {
      enabled: false,
      subject: 'Thanks for contacting {{workspace.name}}',
      body: 'Hi {{submitter.name}},\n\nThanks for contacting us. Our team will get back to you shortly.\n\n{{submission.summary}}',
    },
    automation: {
      followUpDays: 0, // 0 = off; otherwise sets the lead's follow-up date (shows in Follow-up Manager)
      webhook: { enabled: false, url: '', secret: '' },
    },
  };
}

export function defaultSettings() {
  return {
    defaults: { layout: 'center', animation: 'fade', frequency: 'once_per_session' },
    tracking: { enabled: true, storeIpAddress: false, respectDoNotTrack: false },
    crmDefaults: { createLead: true, contactAction: 'create_or_update', tags: ['Website Popup'] },
    notificationDefaults: { internal: true, autoResponse: false },
    spam: {
      honeypot: true,
      minSubmitSeconds: 2,
      maxSubmissionsPerMinutePerIp: 6,
      blockedEmailDomains: [] as string[],
      captcha: { enabled: false, provider: 'turnstile' as 'turnstile' | 'recaptcha', siteKey: '', secretKey: '' },
    },
    publishing: { allowedDomains: [] as string[], allowCustomHtml: false },
    limits: { maxDelaySeconds: LIMITS.defaultMaxDelaySeconds },
  };
}

// ─── Normalisers (admin payload → stored shape) ─────────────────────────────
// Every normaliser takes untrusted JSON and returns a complete, valid object.
// Unknown keys are dropped; bad values fall back to defaults rather than
// throwing, because the builder autosaves partial drafts. Hard errors are the
// job of validateForPublish().

export function normalizeBlock(raw: any, opts: { allowHtml: boolean }): any | null {
  if (!raw || typeof raw !== 'object') return null;
  const type = oneOf(BLOCK_TYPES, raw.type, 'text');
  const base = { id: str(raw.id, 40) || genId('b'), type };
  const align = oneOf(['left', 'center', 'right'] as const, raw.align, 'center');
  switch (type) {
    case 'heading':
      return { ...base, text: cleanText(raw.text, 300), align, size: num(raw.size, 26, 12, 64), color: color(raw.color, '') };
    case 'text':
      return { ...base, text: cleanText(raw.text, 2000), align, size: num(raw.size, 15, 10, 32), color: color(raw.color, '') };
    case 'image':
      return { ...base, url: safeUrl(raw.url, false), alt: cleanText(raw.alt, 200), width: num(raw.width, 100, 10, 100), link: safeUrl(raw.link), align };
    case 'video':
      return { ...base, url: safeUrl(raw.url, false), autoplay: bool(raw.autoplay, false) };
    case 'icon':
      return { ...base, icon: oneOf(['gift', 'mail', 'star', 'bell', 'check', 'rocket', 'sparkle', 'calendar', 'download', 'tag', 'phone', 'chat'] as const, raw.icon, 'gift'), size: num(raw.size, 44, 16, 120), color: color(raw.color, ''), align };
    case 'divider':
      return { ...base, color: color(raw.color, '#e4e6ef'), thickness: num(raw.thickness, 1, 1, 8) };
    case 'form': {
      const consentText = cleanText(raw.consentText, 500);
      return {
        ...base,
        submitText: cleanText(raw.submitText, 80) || 'Submit',
        buttonColor: color(raw.buttonColor, ''),
        buttonTextColor: color(raw.buttonTextColor, '#ffffff'),
        fullWidth: bool(raw.fullWidth, true),
        consentText,
        // The runtime only draws the checkbox when there is text, so "required"
        // without text would make the form impossible to submit.
        consentRequired: bool(raw.consentRequired, false) && !!consentText,
      };
    }
    case 'button':
      return {
        ...base,
        text: cleanText(raw.text, 80) || 'Learn more',
        action: oneOf(['url', 'close'] as const, raw.action, 'url'),
        url: safeUrl(raw.url),
        newTab: bool(raw.newTab, false),
        bgColor: color(raw.bgColor, ''),
        textColor: color(raw.textColor, '#ffffff'),
        fullWidth: bool(raw.fullWidth, true),
      };
    case 'countdown': {
      const end = raw.endAt ? new Date(raw.endAt) : null;
      return {
        ...base,
        endAt: end && !isNaN(end.getTime()) ? end.toISOString() : '',
        label: cleanText(raw.label, 120),
        expiredText: cleanText(raw.expiredText, 200) || 'This offer has ended',
        hideWhenExpired: bool(raw.hideWhenExpired, false),
        color: color(raw.color, ''),
      };
    }
    case 'html':
      // Custom HTML is a workspace-level opt-in (Settings → allowCustomHtml).
      // It is sanitised again at save time by sanitizeCustomHtml() in the
      // service layer (needs cheerio, so it can't live in this pure file).
      if (!opts.allowHtml) return null;
      return { ...base, html: typeof raw.html === 'string' ? raw.html.slice(0, LIMITS.maxHtmlLength) : '' };
    default:
      return null;
  }
}

export function fieldKeyFromLabel(label: string, taken: Set<string>): string {
  const baseKey = (label || 'field').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'field';
  let key = baseKey;
  let i = 2;
  while (taken.has(key)) key = `${baseKey}_${i++}`;
  taken.add(key);
  return key;
}

const FIELD_LABELS: Record<PopupFieldType, string> = {
  first_name: 'First name', last_name: 'Last name', email: 'Email', phone: 'Phone',
  company: 'Company', job_title: 'Job title', message: 'Message', dropdown: 'Select an option',
  radio: 'Choose one', checkbox: 'Select all that apply', country: 'Country', website: 'Website', custom: 'Custom field',
};

export function defaultFieldLabel(type: PopupFieldType): string {
  return FIELD_LABELS[type] || 'Field';
}

export function normalizeField(raw: any, index: number, takenKeys: Set<string>): any | null {
  if (!raw || typeof raw !== 'object') return null;
  const type = oneOf(FIELD_TYPES, raw.type, 'custom');
  const label = cleanText(raw.label, 200) || defaultFieldLabel(type);
  const rawKey = typeof raw.key === 'string' && /^[a-z0-9_]{1,40}$/.test(raw.key) && !takenKeys.has(raw.key) ? raw.key : null;
  const key = rawKey ?? fieldKeyFromLabel(label, takenKeys);
  if (rawKey) takenKeys.add(rawKey);
  const v = raw.validation && typeof raw.validation === 'object' ? raw.validation : {};
  // Invalid or backtracking-prone patterns are dropped (the builder shows the
  // reason before the user ever saves — see unsafePatternReason).
  const pattern = safePattern(typeof v.pattern === 'string' ? v.pattern.slice(0, 300) : '');
  const options = OPTION_FIELD_TYPES.includes(type)
    ? (Array.isArray(raw.options) ? raw.options : ['Option 1'])
        .map((o: unknown) => cleanText(o, 200)).filter(Boolean).slice(0, LIMITS.maxOptions)
    : undefined;
  return {
    id: str(raw.id, 40) || genId('f'),
    key,
    type,
    label,
    placeholder: cleanText(raw.placeholder, 200),
    required: bool(raw.required, type === 'email'),
    defaultValue: cleanText(raw.defaultValue, 500),
    options,
    validation: {
      minLength: num(v.minLength, 0, 0, LIMITS.maxSubmissionValueLength),
      maxLength: num(v.maxLength, 0, 0, LIMITS.maxSubmissionValueLength),
      pattern,
      patternMessage: cleanText(v.patternMessage, 200),
    },
    crmField: oneOf(CRM_FIELDS, raw.crmField, DEFAULT_CRM_FIELD[type]),
    width: oneOf(['full', 'half'] as const, raw.width, 'full'),
    defaultCountry: typeof raw.defaultCountry === 'string' && findCountry(raw.defaultCountry.toUpperCase()) ? raw.defaultCountry.toUpperCase() : '',
    order: typeof raw.order === 'number' ? raw.order : index,
  };
}

export function normalizeFields(raw: unknown): any[] {
  if (!Array.isArray(raw)) return [];
  const taken = new Set<string>();
  return raw.slice(0, LIMITS.maxFields)
    .map((f, i) => normalizeField(f, i, taken))
    .filter(Boolean)
    .sort((a: any, b: any) => a.order - b.order)
    .map((f: any, i: number) => ({ ...f, order: i }));
}

export function normalizeContent(raw: any, opts: { allowHtml: boolean }) {
  const blocks = Array.isArray(raw?.blocks) ? raw.blocks : [];
  const normalized = blocks.slice(0, LIMITS.maxBlocks).map((b: any) => normalizeBlock(b, opts)).filter(Boolean);
  // At most one form block — the form IS the fields list, a second copy would
  // render the same inputs twice and confuse the submit handler.
  let seenForm = false;
  return {
    blocks: normalized.filter((b: any) => {
      if (b.type !== 'form') return true;
      if (seenForm) return false;
      seenForm = true;
      return true;
    }),
  };
}

export function normalizeDesign(raw: any) {
  const d = defaultDesign();
  const r = raw && typeof raw === 'object' ? raw : {};
  const c = r.close && typeof r.close === 'object' ? r.close : {};
  return {
    layout: oneOf(LAYOUTS, r.layout, d.layout),
    size: oneOf(SIZES, r.size, d.size),
    width: num(r.width, d.width, 240, 1600),
    height: num(r.height, d.height, 0, 1200),
    bgColor: color(r.bgColor, d.bgColor),
    bgImage: safeUrl(r.bgImage, false),
    textColor: color(r.textColor, d.textColor),
    accentColor: color(r.accentColor, d.accentColor),
    borderWidth: num(r.borderWidth, d.borderWidth, 0, 12),
    borderColor: color(r.borderColor, d.borderColor),
    radius: num(r.radius, d.radius, 0, 48),
    shadow: oneOf(SHADOWS, r.shadow, d.shadow),
    overlay: bool(r.overlay, d.overlay),
    overlayColor: color(r.overlayColor, d.overlayColor),
    overlayOpacity: num(r.overlayOpacity, d.overlayOpacity, 0, 100),
    padding: num(r.padding, d.padding, 0, 80),
    spacing: num(r.spacing, d.spacing, 0, 48),
    animation: oneOf(ANIMATIONS, r.animation, d.animation),
    fontFamily: typeof r.fontFamily === 'string' && /^[\w\s,'"-]{1,120}$/.test(r.fontFamily) ? r.fontFamily : d.fontFamily,
    close: {
      show: bool(c.show, d.close.show),
      position: oneOf(CLOSE_POSITIONS, c.position, d.close.position),
      style: oneOf(CLOSE_STYLES, c.style, d.close.style),
      color: color(c.color, d.close.color),
      closeOnOverlay: bool(c.closeOnOverlay, d.close.closeOnOverlay),
      closeOnEsc: bool(c.closeOnEsc, d.close.closeOnEsc),
    },
  };
}

/** Trigger config per type. Numbers are kept as sent (clamped later by
 *  validateTriggerConfig) so the builder can show "value must be > 0" rather
 *  than silently rewriting what the user typed. */
export function normalizeDisplayRules(raw: any) {
  const d = defaultDisplayRules();
  const r = raw && typeof raw === 'object' ? raw : {};
  const trigger = oneOf(TRIGGER_TYPES, r.trigger, d.trigger);
  const tc = r.triggerConfig && typeof r.triggerConfig === 'object' ? r.triggerConfig : {};
  let triggerConfig: Record<string, any> = {};
  switch (trigger) {
    case 'time_delay':
      triggerConfig = { value: typeof tc.value === 'number' ? tc.value : Number(tc.value), unit: oneOf(DELAY_UNITS, tc.unit, 'seconds') };
      break;
    case 'scroll_depth':
      triggerConfig = { percentage: typeof tc.percentage === 'number' ? tc.percentage : Number(tc.percentage) };
      break;
    case 'exit_intent':
      triggerConfig = {
        desktop: bool(tc.desktop, true),
        minTimeOnPage: num(tc.minTimeOnPage, 3, 0, 3600),
        mobileFallback: oneOf(MOBILE_EXIT_FALLBACKS, tc.mobileFallback, 'scroll_up'),
        mobileDelay: num(tc.mobileDelay, 20, 1, 3600),
      };
      break;
    case 'button_click':
      triggerConfig = {
        mode: oneOf(BUTTON_TRIGGER_MODES, tc.mode, 'data_attribute'),
        value: str(tc.value, 300).trim(),
        preventDefault: bool(tc.preventDefault, true),
      };
      break;
    case 'element_click':
      triggerConfig = { selector: str(tc.selector, 300).trim(), preventDefault: bool(tc.preventDefault, false) };
      break;
    default:
      triggerConfig = {};
  }
  return { trigger, triggerConfig, priority: num(r.priority, 0, 0, 100) };
}

export function normalizeTargeting(raw: any) {
  const d = defaultTargeting();
  const r = raw && typeof raw === 'object' ? raw : {};
  const pages = r.pages && typeof r.pages === 'object' ? r.pages : {};
  const utm = r.utm && typeof r.utm === 'object' ? r.utm : {};
  const devices = Array.isArray(r.devices)
    ? [...new Set(r.devices.filter((x: unknown) => (DEVICES as readonly unknown[]).includes(x)))] as Device[]
    : d.devices;
  return {
    pages: {
      mode: oneOf(['all', 'rules'] as const, pages.mode, 'all'),
      match: oneOf(['any', 'all'] as const, pages.match, 'any'),
      rules: (Array.isArray(pages.rules) ? pages.rules : []).slice(0, LIMITS.maxPageRules)
        .map((x: any) => ({ operator: oneOf(PAGE_OPERATORS, x?.operator, 'contains'), value: str(x?.value, 500).trim() }))
        .filter((x: any) => x.value),
    },
    devices: devices.length ? devices : d.devices,
    visitorType: oneOf(VISITOR_TYPES, r.visitorType, 'all'),
    utm: {
      match: oneOf(['any', 'all'] as const, utm.match, 'all'),
      rules: (Array.isArray(utm.rules) ? utm.rules : []).slice(0, LIMITS.maxUtmRules)
        .map((x: any) => ({ param: oneOf(UTM_PARAMS, x?.param, 'utm_source'), operator: oneOf(UTM_OPERATORS, x?.operator, 'equals'), value: str(x?.value, 200).trim() }))
        .filter((x: any) => x.value),
    },
  };
}

export function normalizeFrequency(raw: any) {
  const d = defaultFrequency();
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    mode: oneOf(FREQUENCY_MODES, r.mode, d.mode),
    visits: Math.round(num(r.visits, d.visits, 1, LIMITS.maxAfterVisits)),
    stopAfterSubmit: bool(r.stopAfterSubmit, d.stopAfterSubmit),
    closeCooldownDays: Math.round(num(r.closeCooldownDays, 0, 0, 365)),
  };
}

export function normalizeSuccess(raw: any) {
  const d = defaultSuccess();
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    action: oneOf(SUCCESS_ACTIONS, r.action, d.action),
    message: cleanText(r.message, 500) || d.message,
    redirectUrl: safeUrl(r.redirectUrl),
    downloadUrl: safeUrl(r.downloadUrl),
    downloadLabel: cleanText(r.downloadLabel, 80) || d.downloadLabel,
    autoCloseSeconds: Math.round(num(r.autoCloseSeconds, 0, 0, 120)),
  };
}

export function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((t) => cleanText(t, 60)).filter(Boolean))].slice(0, LIMITS.maxTags);
}

export function normalizeCrm(raw: any) {
  const d = defaultCrm();
  const r = raw && typeof raw === 'object' ? raw : {};
  const a = r.assignment && typeof r.assignment === 'object' ? r.assignment : {};
  const p = r.pipeline && typeof r.pipeline === 'object' ? r.pipeline : {};
  const isId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
  return {
    enabled: bool(r.enabled, d.enabled),
    contactAction: oneOf(CONTACT_ACTIONS, r.contactAction, d.contactAction),
    createLead: bool(r.createLead, d.createLead),
    leadStatus: oneOf(LEAD_STATUSES, r.leadStatus, 'Not Contacted'),
    leadSource: oneOf(LEAD_SOURCES, r.leadSource, 'auto'),
    assignment: {
      mode: oneOf(ASSIGNMENT_MODES, a.mode, 'owner'),
      userId: isId(a.userId) ? a.userId : null,
      userModel: oneOf(['User', 'TeamMember'] as const, a.userModel, 'TeamMember'),
      departmentId: isId(a.departmentId) ? a.departmentId : null,
    },
    tags: r.tags === undefined ? d.tags : normalizeTags(r.tags),
    pipeline: {
      target: oneOf(PIPELINE_TARGETS, p.target, 'lead'),
      dealStage: oneOf(DEAL_STAGES, p.dealStage, 'lead'),
    },
  };
}

export function normalizeNotifications(raw: any) {
  const d = defaultNotifications();
  const r = raw && typeof raw === 'object' ? raw : {};
  const i = r.internal && typeof r.internal === 'object' ? r.internal : {};
  const ar = r.autoResponse && typeof r.autoResponse === 'object' ? r.autoResponse : {};
  const au = r.automation && typeof r.automation === 'object' ? r.automation : {};
  const wh = au.webhook && typeof au.webhook === 'object' ? au.webhook : {};
  const isId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
  return {
    internal: {
      enabled: bool(i.enabled, d.internal.enabled),
      notifyAdmins: bool(i.notifyAdmins, d.internal.notifyAdmins),
      notifyAssignee: bool(i.notifyAssignee, d.internal.notifyAssignee),
      departmentIds: (Array.isArray(i.departmentIds) ? i.departmentIds : []).filter(isId).slice(0, 20),
    },
    autoResponse: {
      enabled: bool(ar.enabled, d.autoResponse.enabled),
      subject: cleanText(ar.subject, 200) || d.autoResponse.subject,
      body: cleanText(ar.body, 5000) || d.autoResponse.body,
    },
    automation: {
      followUpDays: Math.round(num(au.followUpDays, 0, 0, 90)),
      webhook: {
        enabled: bool(wh.enabled, false),
        url: /^https:\/\//i.test(str(wh.url, 1000).trim()) ? str(wh.url, 1000).trim() : '',
        secret: str(wh.secret, 200),
      },
    },
  };
}

export function normalizeSettings(raw: any, current = defaultSettings()) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const def = r.defaults || {};
  const tr = r.tracking || {};
  const cd = r.crmDefaults || {};
  const nd = r.notificationDefaults || {};
  const sp = r.spam || {};
  const cap = sp.captcha || {};
  const pub = r.publishing || {};
  const lim = r.limits || {};
  const domains = (list: unknown) => (Array.isArray(list) ? list : [])
    .map((x) => str(x, 253).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter((x) => /^(\*\.)?[a-z0-9.-]+\.[a-z]{2,}$|^localhost(:\d+)?$/.test(x))
    .slice(0, 50);
  return {
    defaults: {
      layout: oneOf(LAYOUTS, def.layout, current.defaults.layout as any),
      animation: oneOf(ANIMATIONS, def.animation, current.defaults.animation as any),
      frequency: oneOf(FREQUENCY_MODES, def.frequency, current.defaults.frequency as any),
    },
    tracking: {
      enabled: bool(tr.enabled, current.tracking.enabled),
      storeIpAddress: bool(tr.storeIpAddress, current.tracking.storeIpAddress),
      respectDoNotTrack: bool(tr.respectDoNotTrack, current.tracking.respectDoNotTrack),
    },
    crmDefaults: {
      createLead: bool(cd.createLead, current.crmDefaults.createLead),
      contactAction: oneOf(CONTACT_ACTIONS, cd.contactAction, current.crmDefaults.contactAction as any),
      tags: cd.tags === undefined ? current.crmDefaults.tags : normalizeTags(cd.tags),
    },
    notificationDefaults: {
      internal: bool(nd.internal, current.notificationDefaults.internal),
      autoResponse: bool(nd.autoResponse, current.notificationDefaults.autoResponse),
    },
    spam: {
      honeypot: bool(sp.honeypot, current.spam.honeypot),
      minSubmitSeconds: num(sp.minSubmitSeconds, current.spam.minSubmitSeconds, 0, 30),
      maxSubmissionsPerMinutePerIp: Math.round(num(sp.maxSubmissionsPerMinutePerIp, current.spam.maxSubmissionsPerMinutePerIp, 1, 60)),
      blockedEmailDomains: sp.blockedEmailDomains === undefined ? current.spam.blockedEmailDomains : domains(sp.blockedEmailDomains),
      captcha: {
        enabled: bool(cap.enabled, current.spam.captcha.enabled),
        provider: oneOf(['turnstile', 'recaptcha'] as const, cap.provider, current.spam.captcha.provider),
        siteKey: cap.siteKey === undefined ? current.spam.captcha.siteKey : str(cap.siteKey, 200).trim(),
        // A blank secret in the payload means "unchanged" — the GET never
        // returns the real secret, so the form always posts it back empty.
        secretKey: typeof cap.secretKey === 'string' && cap.secretKey.trim() ? cap.secretKey.trim().slice(0, 200) : current.spam.captcha.secretKey,
      },
    },
    publishing: {
      allowedDomains: pub.allowedDomains === undefined ? current.publishing.allowedDomains : domains(pub.allowedDomains),
      allowCustomHtml: bool(pub.allowCustomHtml, current.publishing.allowCustomHtml),
    },
    limits: {
      maxDelaySeconds: Math.round(num(lim.maxDelaySeconds, current.limits.maxDelaySeconds, 1, LIMITS.absoluteMaxDelaySeconds)),
    },
  };
}

// ─── Validation ─────────────────────────────────────────────────────────────

export interface ValidationIssue { section: string; field?: string; message: string }

/** Time delay must be a positive whole number within the workspace limit. */
export function validateTriggerConfig(rules: ReturnType<typeof normalizeDisplayRules>, maxDelaySeconds: number): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const tc = rules.triggerConfig || {};
  switch (rules.trigger) {
    case 'time_delay': {
      const v = tc.value;
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        issues.push({ section: 'display', field: 'triggerConfig.value', message: 'Delay must be a number' });
      } else if (!Number.isInteger(v)) {
        issues.push({ section: 'display', field: 'triggerConfig.value', message: 'Delay must be a whole number (no decimals)' });
      } else if (v <= 0) {
        issues.push({ section: 'display', field: 'triggerConfig.value', message: 'Delay must be greater than 0' });
      } else {
        const seconds = tc.unit === 'minutes' ? v * 60 : v;
        if (seconds > maxDelaySeconds) {
          issues.push({ section: 'display', field: 'triggerConfig.value', message: `Delay can't be longer than ${formatSeconds(maxDelaySeconds)}` });
        }
      }
      break;
    }
    case 'scroll_depth': {
      const p = tc.percentage;
      if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 100) {
        issues.push({ section: 'display', field: 'triggerConfig.percentage', message: 'Scroll depth must be a whole number between 1 and 100' });
      }
      break;
    }
    case 'button_click':
      if (tc.mode !== 'data_attribute' && !tc.value) {
        issues.push({ section: 'display', field: 'triggerConfig.value', message: tc.mode === 'element_id' ? 'Enter the button\'s element ID' : 'Enter a CSS selector for the button' });
      }
      if (tc.mode === 'css_selector' && tc.value && !isPlausibleSelector(tc.value)) {
        issues.push({ section: 'display', field: 'triggerConfig.value', message: 'That doesn\'t look like a valid CSS selector' });
      }
      break;
    case 'element_click':
      if (!tc.selector) issues.push({ section: 'display', field: 'triggerConfig.selector', message: 'Enter a CSS selector for the element' });
      else if (!isPlausibleSelector(tc.selector)) issues.push({ section: 'display', field: 'triggerConfig.selector', message: 'That doesn\'t look like a valid CSS selector' });
      break;
    default:
      break;
  }
  return issues;
}

function isPlausibleSelector(s: string): boolean {
  if (!s || s.length > 300) return false;
  if (/[<>{};]/.test(s)) return false;
  // Balanced brackets/parens/quotes — the runtime also try/catches querySelector.
  let sq = 0; let pa = 0;
  for (const ch of s) {
    if (ch === '[') sq++; if (ch === ']') sq--;
    if (ch === '(') pa++; if (ch === ')') pa--;
    if (sq < 0 || pa < 0) return false;
  }
  return sq === 0 && pa === 0 && (s.split('"').length % 2 === 1) && (s.split("'").length % 2 === 1);
}

export function formatSeconds(s: number): string {
  if (s % 3600 === 0) return `${s / 3600} hour${s === 3600 ? '' : 's'}`;
  if (s % 60 === 0) return `${s / 60} minute${s === 60 ? '' : 's'}`;
  return `${s} seconds`;
}

/**
 * Everything that must be true before a popup can go live (handover §35):
 * name, content, a valid trigger, display rules, required-field config,
 * success behaviour, and CRM mapping when CRM is on.
 */
export function validateForPublish(p: any, ctx: { maxDelaySeconds: number }): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!p?.name || !String(p.name).trim()) issues.push({ section: 'basic', field: 'name', message: 'Popup name is required' });

  const blocks: any[] = p?.content?.blocks || [];
  const visible = blocks.filter((b) => {
    if (b.type === 'heading' || b.type === 'text') return !!b.text;
    if (b.type === 'image' || b.type === 'video') return !!b.url;
    if (b.type === 'html') return !!b.html;
    return b.type !== 'divider';
  });
  if (!visible.length) issues.push({ section: 'content', message: 'Add some content — at least a heading, text, form or button' });

  for (const b of blocks) {
    if ((b.type === 'image' || b.type === 'video') && !b.url) issues.push({ section: 'content', message: `The ${b.type} block needs a URL` });
    if (b.type === 'button' && b.action === 'url' && !b.url) issues.push({ section: 'content', message: `Button "${b.text}" needs a link URL` });
    if (b.type === 'countdown' && !b.endAt) issues.push({ section: 'content', message: 'The countdown block needs an end date' });
  }

  const formBlock = blocks.find((b) => b.type === 'form');
  const fields: any[] = p?.fields || [];
  if (formBlock && !fields.length) issues.push({ section: 'content', message: 'The form block has no fields — add at least one field' });
  if (formBlock?.consentRequired && !String(formBlock.consentText || '').trim()) {
    issues.push({ section: 'content', field: 'consentText', message: 'Consent is required but has no consent text, so visitors would never see a box to tick — add the text or turn "must tick" off' });
  }
  if (!formBlock && fields.length) issues.push({ section: 'content', message: 'You added form fields but no Form block to show them — add a Form block' });
  for (const f of fields) {
    if (!f.label?.trim()) issues.push({ section: 'content', field: f.id, message: 'Every field needs a label' });
    if (OPTION_FIELD_TYPES.includes(f.type) && !(f.options || []).length) issues.push({ section: 'content', field: f.id, message: `"${f.label}" needs at least one option` });
    const patternIssue = f.validation?.pattern ? unsafePatternReason(String(f.validation.pattern)) : '';
    if (patternIssue) issues.push({ section: 'content', field: f.id, message: `"${f.label}": ${patternIssue}` });
    if (f.validation?.maxLength && f.validation?.minLength && f.validation.minLength > f.validation.maxLength) {
      issues.push({ section: 'content', field: f.id, message: `"${f.label}": minimum length is greater than maximum length` });
    }
  }
  if (formBlock && fields.length && !fields.some((f) => f.required)) {
    issues.push({ section: 'content', message: 'Mark at least one field as required so empty forms can\'t be submitted' });
  }

  const display = p?.displayRules;
  if (!display?.trigger || !(TRIGGER_TYPES as readonly string[]).includes(display.trigger)) {
    issues.push({ section: 'display', message: 'Choose a trigger' });
  } else {
    issues.push(...validateTriggerConfig(display, ctx.maxDelaySeconds));
  }
  if (p?.targeting?.pages?.mode === 'rules' && !(p.targeting.pages.rules || []).length) {
    issues.push({ section: 'display', message: 'Page targeting is set to specific pages but has no rules' });
  }
  if (!(p?.targeting?.devices || []).length) issues.push({ section: 'audience', message: 'Select at least one device' });

  const s = p?.success;
  if (formBlock) {
    if (s?.action === 'redirect' && !s.redirectUrl) issues.push({ section: 'publish', field: 'success.redirectUrl', message: 'Add the redirect URL for the success behaviour' });
    if (s?.action === 'download' && !s.downloadUrl) issues.push({ section: 'publish', field: 'success.downloadUrl', message: 'Add the download URL for the success behaviour' });
    if (s?.action === 'message' && !s.message) issues.push({ section: 'publish', field: 'success.message', message: 'Add a success message' });
  }

  const crm = p?.crm;
  if (formBlock && crm?.enabled) {
    const mapped = new Set(fields.map((f) => f.crmField));
    const hasIdentity = mapped.has('email') || mapped.has('phone') || mapped.has('whatsapp');
    const hasName = mapped.has('name.first') || mapped.has('name.full') || mapped.has('email');
    if (!hasIdentity) issues.push({ section: 'crm', message: 'CRM is on, so map at least one field to Email or Phone (used to match existing leads)' });
    if (!hasName) issues.push({ section: 'crm', message: 'CRM is on, so map a field to First name or Full name (leads need a name)' });
    if (crm.assignment?.mode === 'user' && !crm.assignment.userId) issues.push({ section: 'crm', message: 'Pick the user new leads are assigned to' });
    if (crm.assignment?.mode === 'team' && !crm.assignment.departmentId) issues.push({ section: 'crm', message: 'Pick the team new leads are assigned to' });
  }
  const wh = p?.notifications?.automation?.webhook;
  if (wh?.enabled && !wh.url) issues.push({ section: 'notifications', message: 'Webhook is on but has no https:// URL' });
  else if (wh?.enabled && webhookUrlProblem(wh.url)) issues.push({ section: 'notifications', field: 'automation.webhook.url', message: webhookUrlProblem(wh.url) });
  return issues;
}

// ─── Targeting (server-side mirror of the runtime's checks) ─────────────────

export function matchPageRule(rule: { operator: string; value: string }, url: URL | null, rawUrl: string): boolean {
  const value = rule.value.trim().toLowerCase();
  const path = url ? (url.pathname.replace(/\/+$/, '') || '/') : rawUrl.toLowerCase();
  const full = rawUrl.toLowerCase();
  const target = value.startsWith('http') ? full : path.toLowerCase();
  const normValue = value.startsWith('http') ? value : (value.replace(/\/+$/, '') || '/');
  switch (rule.operator) {
    case 'equals':      return target === normValue;
    case 'starts_with': return target.startsWith(normValue);
    case 'contains':    return full.includes(value);
    case 'not_contains': return !full.includes(value);
    default:            return false;
  }
}

export function matchesPages(pages: ReturnType<typeof normalizeTargeting>['pages'], rawUrl: string): boolean {
  if (pages.mode !== 'rules' || !pages.rules.length) return true;
  let url: URL | null = null;
  try { url = new URL(rawUrl); } catch { url = null; }
  // "not contains" rules are exclusions: they must ALL hold regardless of the
  // any/all switch, otherwise "any of: /pricing, not-contains /admin" would
  // show on /admin/pricing.
  type Rule = { operator: string; value: string };
  const rules: Rule[] = pages.rules;
  const exclusions = rules.filter((r) => r.operator === 'not_contains');
  const inclusions = rules.filter((r) => r.operator !== 'not_contains');
  if (!exclusions.every((r) => matchPageRule(r, url, rawUrl))) return false;
  if (!inclusions.length) return true;
  return pages.match === 'all'
    ? inclusions.every((r) => matchPageRule(r, url, rawUrl))
    : inclusions.some((r) => matchPageRule(r, url, rawUrl));
}

export function matchesUtm(utm: ReturnType<typeof normalizeTargeting>['utm'], params: Partial<Record<UtmParam, string>>): boolean {
  if (!utm.rules.length) return true;
  const test = (r: { param: UtmParam; operator: string; value: string }) => {
    const actual = (params[r.param] || '').toLowerCase();
    const expected = r.value.toLowerCase();
    if (r.operator === 'equals') return actual === expected;
    if (r.operator === 'not_equals') return actual !== expected;
    return actual.includes(expected);
  };
  return utm.match === 'any' ? utm.rules.some(test) : utm.rules.every(test);
}

// ─── Public request helpers ─────────────────────────────────────────────────

export function detectDevice(userAgent: string): Device {
  const ua = userAgent || '';
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android.*Mobile|Windows Phone|BlackBerry|Opera Mini/i.test(ua)) return 'mobile';
  return 'desktop';
}

export function detectBrowser(userAgent: string): string {
  const ua = userAgent || '';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua) && /Version\//.test(ua)) return 'Safari';
  if (/bot|crawl|spider|slurp|headless/i.test(ua)) return 'Bot';
  return 'Other';
}

export function isLikelyBot(userAgent: string): boolean {
  return !userAgent || /bot|crawl|spider|slurp|headless|phantom|puppeteer|playwright|curl|wget|python-requests|httpclient/i.test(userAgent);
}

/** "https://www.google.com/search?q=x" → "google.com"; '' when direct. */
export function referrerHost(referrer: string, ownHost = ''): string {
  if (!referrer) return '';
  try {
    const host = new URL(referrer).hostname.replace(/^www\./, '').toLowerCase();
    if (ownHost && host === ownHost.replace(/^www\./, '').toLowerCase()) return '';
    return host;
  } catch {
    return '';
  }
}

/** Is `origin` (a full origin or host) allowed by the workspace's domain list? */
export function isOriginAllowed(originOrUrl: string | undefined, allowedDomains: string[]): boolean {
  if (!allowedDomains.length) return true;
  if (!originOrUrl) return false;
  let host = '';
  try { host = new URL(originOrUrl).host.toLowerCase(); } catch { return false; }
  const bareHost = host.replace(/^www\./, '');
  return allowedDomains.some((d) => {
    if (d.startsWith('*.')) {
      const root = d.slice(2);
      return bareHost === root || bareHost.endsWith(`.${root}`);
    }
    return bareHost === d.replace(/^www\./, '') || host === d;
  });
}

/** "+91 98765 43210" / "098765 43210" → { iso, national }. Falls back to the
 *  field's default country when there is no leading "+". */
export function parsePhone(raw: string, defaultIso = ''): { iso: string; national: string } | null {
  const s = (raw || '').trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (!digits) return null;
  if (s.startsWith('+') || s.startsWith('00')) {
    const intl = s.startsWith('00') ? digits.slice(2) : digits;
    // Longest dial code wins ("+1 246" Barbados before "+1").
    const sorted = [...COUNTRY_CODES].sort((a, b) => b.dial.length - a.dial.length);
    for (const c of sorted) {
      const dial = c.dial.replace(/\D/g, '');
      if (intl.startsWith(dial)) {
        const national = intl.slice(dial.length);
        if (national.length >= c.len[0] && national.length <= c.len[1]) return { iso: c.iso, national };
      }
    }
    return null;
  }
  const iso = defaultIso && findCountry(defaultIso) ? defaultIso : '';
  if (!iso) return null;
  const c = findCountry(iso)!;
  const national = digits.replace(/^0+/, '');
  if (national.length >= c.len[0] && national.length <= c.len[1]) return { iso, national };
  return null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const URLISH_RE = /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+([/?#].*)?$/i;

export interface SubmissionCheck {
  ok: boolean;
  errors: Record<string, string>; // field id → message
  clean: Record<string, string | string[]>; // only known field ids
}

/** Validates + cleans a public submission against the popup's fields. */
export function validateSubmission(fields: any[], data: unknown, opts: { blockedEmailDomains?: string[] } = {}): SubmissionCheck {
  const errors: Record<string, string> = {};
  const clean: Record<string, string | string[]> = {};
  const d = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};

  for (const f of fields) {
    const raw = d[f.id];
    const isMulti = f.type === 'checkbox';
    let value: string | string[];
    if (isMulti) {
      const arr = Array.isArray(raw) ? raw : typeof raw === 'string' && raw ? [raw] : [];
      value = arr.map((x) => cleanText(x, 200)).filter(Boolean).slice(0, LIMITS.maxOptions);
    } else {
      value = cleanText(Array.isArray(raw) ? raw[0] : raw, LIMITS.maxSubmissionValueLength);
    }
    const empty = Array.isArray(value) ? value.length === 0 : !value;
    if (empty) {
      if (f.required) errors[f.id] = `${f.label} is required`;
      continue;
    }

    if (OPTION_FIELD_TYPES.includes(f.type)) {
      const allowed = new Set(f.options || []);
      const vals = Array.isArray(value) ? value : [value];
      if (vals.some((v) => !allowed.has(v))) { errors[f.id] = `Choose a valid option for ${f.label}`; continue; }
    }
    if (f.type === 'country') {
      const v = String(value);
      if (!COUNTRY_CODES.some((c) => c.iso === v || c.country.toLowerCase() === v.toLowerCase())) { errors[f.id] = 'Choose a valid country'; continue; }
    }
    if (f.type === 'email') {
      const v = String(value).toLowerCase();
      if (!EMAIL_RE.test(v)) { errors[f.id] = 'Enter a valid email address'; continue; }
      const domain = v.split('@')[1];
      if ((opts.blockedEmailDomains || []).some((b) => domain === b || domain.endsWith(`.${b}`))) {
        errors[f.id] = 'Please use a different email address'; continue;
      }
      value = v;
    }
    if (f.type === 'phone') {
      const v = String(value);
      const digits = v.replace(/\D/g, '');
      if (digits.length < 6 || digits.length > 16 || /[^\d\s()+.-]/.test(v)) { errors[f.id] = 'Enter a valid phone number'; continue; }
    }
    if (f.type === 'website' && !URLISH_RE.test(String(value))) { errors[f.id] = 'Enter a valid website address'; continue; }

    const len = Array.isArray(value) ? value.join(', ').length : value.length;
    const v = f.validation || {};
    if (v.minLength && len < v.minLength) { errors[f.id] = `${f.label} must be at least ${v.minLength} characters`; continue; }
    if (v.maxLength && len > v.maxLength) { errors[f.id] = `${f.label} must be at most ${v.maxLength} characters`; continue; }
    // safePattern() again here, not just at save time: drafts and publish
    // snapshots stored before this check existed may still hold a bad pattern.
    const pattern = safePattern(v.pattern);
    if (pattern && typeof value === 'string') {
      if (value.length > LIMITS.maxPatternInputLength) {
        errors[f.id] = v.patternMessage || `${f.label} is not in the expected format`; continue;
      }
      if (!new RegExp(pattern).test(value)) { errors[f.id] = v.patternMessage || `${f.label} is not in the expected format`; continue; }
    }
    clean[f.id] = value;
  }
  return { ok: Object.keys(errors).length === 0, errors, clean };
}

/** Picks name/email/phone/company out of a clean submission via CRM mapping. */
export function extractIdentity(fields: any[], data: Record<string, any>) {
  const byCrm = (crm: string) => {
    const f = fields.find((x) => x.crmField === crm && data[x.id]);
    return f ? String(Array.isArray(data[f.id]) ? data[f.id].join(', ') : data[f.id]) : '';
  };
  const byType = (type: string) => {
    const f = fields.find((x) => x.type === type && data[x.id]);
    return f ? String(data[f.id]) : '';
  };
  const first = byCrm('name.first') || byType('first_name');
  const last = byCrm('name.last') || byType('last_name');
  const full = byCrm('name.full');
  const email = (byCrm('email') || byType('email')).toLowerCase();
  const phoneField = fields.find((x) => (x.crmField === 'phone' || x.type === 'phone') && data[x.id]);
  const phone = phoneField ? String(data[phoneField.id]) : '';
  const name = (full || [first, last].filter(Boolean).join(' ')).trim()
    || (email ? email.split('@')[0] : '');
  return {
    name,
    email,
    phone,
    phoneDefaultCountry: phoneField?.defaultCountry || '',
    company: byCrm('company') || byType('company'),
  };
}

/** Lead.source for a popup submission. */
export function resolveLeadSource(configured: string, t: { utmSource?: string; utmMedium?: string; referrerHost?: string }): string {
  if (configured && configured !== 'auto') return configured;
  const s = (t.utmSource || '').toLowerCase();
  const m = (t.utmMedium || '').toLowerCase();
  const paid = /cpc|ppc|paid|ads?$/.test(m);
  if (s) {
    if (s.includes('facebook') || s === 'fb' || s.includes('meta')) return paid ? 'Meta Ads' : 'Facebook';
    if (s.includes('instagram') || s === 'ig') return paid ? 'Meta Ads' : 'Instagram';
    if (s.includes('linkedin')) return paid ? 'LinkedIn Ads' : 'LinkedIn';
    if (s.includes('youtube')) return 'YouTube Ads';
    if (s.includes('google')) return paid ? 'Google Ads' : 'SEO (Organic Search)';
    if (s.includes('email') || s.includes('newsletter') || m === 'email') return 'Email Marketing';
    return 'Other';
  }
  const host = (t.referrerHost || '').toLowerCase();
  if (!host) return 'Website (Direct)';
  if (/google\.|bing\.|duckduckgo\.|yahoo\.|yandex\.|ecosia\./.test(host)) return 'SEO (Organic Search)';
  if (/facebook\.|fb\.com/.test(host)) return 'Facebook';
  if (/instagram\./.test(host)) return 'Instagram';
  if (/linkedin\.|lnkd\.in/.test(host)) return 'LinkedIn';
  return 'Website (Organic)';
}

export function conversionRate(views: number, submissions: number): number {
  if (!views) return 0;
  // Capped: a submission whose view was never recorded (ad blocker, a
  // visitor with Do Not Track) can push the raw ratio past 100%.
  return Math.min(100, Math.round((submissions / views) * 1000) / 10);
}

/** YYYY-MM-DD in IST — stored on every event so analytics is a plain group-by. */
export function istDateKey(d = new Date()): string {
  const ist = new Date(d.getTime() + 5.5 * 3600 * 1000);
  return ist.toISOString().slice(0, 10);
}

// ─── Templates (handover §4) ────────────────────────────────────────────────
// Seeded as system templates (workspaceId: null) on boot; see
// services/popupFormService.ts#seedSystemPopupTemplates. `key` is stable so a
// re-seed updates the copy in place instead of duplicating it.

const heading = (text: string, extra: any = {}) => ({ id: genId(), type: 'heading', text, align: 'center', size: 26, color: '', ...extra });
const text = (t: string, extra: any = {}) => ({ id: genId(), type: 'text', text: t, align: 'center', size: 15, color: '', ...extra });
const icon = (name: string) => ({ id: genId(), type: 'icon', icon: name, size: 44, color: '', align: 'center' });
const form = (submitText: string, extra: any = {}) => ({ id: genId(), type: 'form', submitText, buttonColor: '', buttonTextColor: '#ffffff', fullWidth: true, consentText: '', consentRequired: false, ...extra });
const f = (type: PopupFieldType, label: string, required = false, extra: any = {}) => ({ id: genId('f'), type, label, required, placeholder: '', ...extra });

export interface SystemTemplateSeed {
  key: string;
  name: string;
  description: string;
  type: PopupType;
  accent: string;
  content: any;
  fields: any[];
  design: any;
  displayRules: any;
  frequency: any;
  success: any;
}

export function systemTemplateSeeds(): SystemTemplateSeed[] {
  const base = (over: Partial<SystemTemplateSeed>): SystemTemplateSeed => ({
    key: '', name: '', description: '', type: 'custom', accent: '#6d54f4',
    content: { blocks: [] }, fields: [], design: {}, displayRules: defaultDisplayRules(),
    frequency: defaultFrequency(), success: defaultSuccess(),
    ...over,
  });
  return [
    base({
      key: 'scratch', name: 'Start from Scratch', description: 'A blank popup — add your own blocks',
      type: 'custom', content: { blocks: [heading('Your headline here'), text('Tell visitors why they should stay.')] },
    }),
    base({
      key: 'newsletter', name: 'Newsletter Signup', description: 'Grow your list with one email field',
      type: 'newsletter', accent: '#0e91c4',
      content: { blocks: [icon('mail'), heading('Get the best of our blog, weekly'), text('Join 5,000+ readers. No spam, unsubscribe anytime.'), form('Subscribe')] },
      fields: [f('email', 'Email address', true, { placeholder: 'you@company.com' })],
      design: { layout: 'bottom_right', size: 'small', width: 380, animation: 'slide_up', overlay: false },
      displayRules: { trigger: 'scroll_depth', triggerConfig: { percentage: 50 }, priority: 0 },
      success: { ...defaultSuccess(), message: "You're in! Check your inbox to confirm.", autoCloseSeconds: 4 },
    }),
    base({
      key: 'exit_intent', name: 'Exit Intent', description: 'Catch visitors before they leave',
      type: 'exit_intent', accent: '#e2483d',
      content: { blocks: [heading('Wait — before you go!'), text('Book a free 15-minute demo and see how teams save 6 hours a week.'), form('Book my demo')] },
      fields: [f('first_name', 'First name', true), f('email', 'Work email', true), f('company', 'Company')],
      design: { animation: 'zoom' },
      displayRules: { trigger: 'exit_intent', triggerConfig: { desktop: true, minTimeOnPage: 5, mobileFallback: 'scroll_up', mobileDelay: 30 }, priority: 10 },
      frequency: { ...defaultFrequency(), mode: 'once_per_day' },
    }),
    base({
      key: 'discount_offer', name: 'Discount / Offer', description: 'Countdown-backed limited offer',
      type: 'discount_offer', accent: '#d6890a',
      content: { blocks: [icon('tag'), heading('Get 20% off your first order'), text('Use code WELCOME20 at checkout.'), { id: genId(), type: 'countdown', endAt: '', label: 'Offer ends in', expiredText: 'This offer has ended', hideWhenExpired: false, color: '' }, form('Send me the code')] },
      fields: [f('email', 'Email', true)],
      design: { animation: 'bounce' },
      displayRules: { trigger: 'time_delay', triggerConfig: { value: 8, unit: 'seconds' }, priority: 0 },
    }),
    base({
      key: 'demo_request', name: 'Demo Request', description: 'Qualify and book demos',
      type: 'demo_request',
      content: { blocks: [heading('See it in action'), text('Get a personalised walkthrough from our team.'), form('Request a demo')] },
      fields: [
        f('first_name', 'First name', true, { width: 'half' }), f('last_name', 'Last name', false, { width: 'half' }),
        f('email', 'Work email', true), f('company', 'Company', true), f('job_title', 'Job title'),
        f('dropdown', 'Team size', false, { options: ['1-10', '11-50', '51-200', '200+'] }),
      ],
      displayRules: { trigger: 'button_click', triggerConfig: { mode: 'data_attribute', value: '', preventDefault: true }, priority: 0 },
      frequency: { ...defaultFrequency(), mode: 'every_visit' },
    }),
    base({
      key: 'contact_us', name: 'Contact Us', description: 'Name, email, message',
      type: 'contact_us',
      content: { blocks: [heading('Talk to us'), text("Drop us a line and we'll reply within one business day."), form('Send message')] },
      fields: [f('first_name', 'Name', true, { crmField: 'name.full' }), f('email', 'Email', true), f('phone', 'Phone'), f('message', 'Message', true)],
      displayRules: { trigger: 'button_click', triggerConfig: { mode: 'data_attribute', value: '', preventDefault: true }, priority: 0 },
      frequency: { ...defaultFrequency(), mode: 'every_visit' },
    }),
    base({
      key: 'download_resource', name: 'Download Resource', description: 'Gate an ebook or guide',
      type: 'download_resource', accent: '#15a35b',
      content: { blocks: [icon('download'), heading('Free guide: The 2026 Sales Playbook'), text('42 pages of tactics used by top-performing teams.'), form('Download the guide')] },
      fields: [f('first_name', 'First name', true), f('email', 'Email', true), f('company', 'Company')],
      displayRules: { trigger: 'scroll_depth', triggerConfig: { percentage: 60 }, priority: 0 },
      success: { ...defaultSuccess(), action: 'download', message: 'Your download is ready.', downloadUrl: '', downloadLabel: 'Download the guide' },
    }),
    base({
      key: 'free_consultation', name: 'Free Consultation', description: 'Book a free call',
      type: 'consultation', accent: '#a34fc4',
      content: { blocks: [icon('calendar'), heading('Get a free consultation'), text('Tell us a little about your needs and we will call you back.'), form('Get my free consultation')] },
      fields: [f('first_name', 'Name', true, { crmField: 'name.full' }), f('phone', 'Phone', true), f('email', 'Email'), f('message', 'What do you need help with?')],
      displayRules: { trigger: 'time_delay', triggerConfig: { value: 15, unit: 'seconds' }, priority: 0 },
    }),
    base({
      key: 'announcement', name: 'Announcement', description: 'Share news with a call-to-action',
      type: 'announcement', accent: '#0e91c4',
      content: { blocks: [icon('sparkle'), heading("We've just launched something new"), text('Meet the all-new dashboard — faster, cleaner and smarter.'), { id: genId(), type: 'button', text: 'See what\'s new', action: 'url', url: '/', newTab: false, bgColor: '', textColor: '#ffffff', fullWidth: true }] },
      design: { layout: 'top_center', size: 'large', width: 720, overlay: false, animation: 'slide_down' },
      displayRules: { trigger: 'page_load', triggerConfig: {}, priority: 5 },
      frequency: { ...defaultFrequency(), mode: 'once_per_visitor' },
    }),
    base({
      key: 'lead_capture', name: 'Lead Capture', description: 'Classic lead capture form',
      type: 'lead_capture',
      content: { blocks: [heading('Get a quote in 24 hours'), text('Share your details and a specialist will reach out.'), form('Get my quote')] },
      fields: [f('first_name', 'Full name', true, { crmField: 'name.full' }), f('email', 'Email', true), f('phone', 'Phone'), f('company', 'Company')],
      displayRules: { trigger: 'time_delay', triggerConfig: { value: 10, unit: 'seconds' }, priority: 0 },
    }),
  ];
}

/** Human labels, shared with the frontend via GET /api/popup-forms/meta. */
export const POPUP_TYPE_LABELS: Record<PopupType, string> = {
  lead_capture: 'Lead Capture', newsletter: 'Newsletter Signup', contact_us: 'Contact Us',
  demo_request: 'Demo Request', download_resource: 'Download Resource', discount_offer: 'Discount / Offer',
  exit_intent: 'Exit Intent', announcement: 'Announcement', consultation: 'Consultation', custom: 'Custom',
};