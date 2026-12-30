// Renders an email from a template (subject / plain-text body / button text)
// plus a set of variable values. The ONLY place outgoing email HTML is built
// for templated emails.
//
// Safety model:
//   - Templates are plain text with {{variable}} placeholders — never raw HTML.
//   - Variables are substituted into the plain text first, then the whole
//     result is HTML-escaped, so neither the owner's template nor submitted
//     form data can inject markup into the email.
//   - The subject has CR/LF stripped (header-injection guard).
//   - Button URLs must be absolute http(s) links.
import { findBlockedWord } from './emailContentFilter';
import mongoose from 'mongoose';
import EmailTemplate from '../models/EmailTemplate';
import User from '../models/User';
import { EMAIL_TYPE_BY_KEY, EmailType, EmailTemplateDefaults } from '../config/emailNotifications';
import { renderEmailLayout, paragraphs } from './emailLayout';


export function defaultBrandName(): string {
  return (process.env.PRODUCT_NAME || '').trim() || 'Cubigent';
}

/** Display name for a workspace's emails: company name, else owner name, else the product name. Never throws. */
export async function workspaceBrandName(workspaceId: unknown): Promise<string> {
  try {
    const o: any = await User.findById(workspaceId as any).select('name company').lean();
    return (o?.company?.name || o?.name || '').trim() || defaultBrandName();
  } catch {
    return defaultBrandName();
  }
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const VAR_RE = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g;

export function extractVariables(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) out.add(m[1]);
  return [...out];
}

export function fillVariables(text: string, vars: Record<string, string | undefined | null>): string {
  return text.replace(VAR_RE, (_m, key: string) => {
    const v = vars[key];
    return v === undefined || v === null ? '' : String(v);
  });
}

export function isValidButtonUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export interface TemplateInput {
  subject: string;
  body: string;
  buttonText: string;
  buttonUrl?: string | null;
}

/** Returns a list of human-readable problems; empty = valid. */
export function validateTemplate(type: EmailType, t: Partial<TemplateInput>): string[] {
  const errors: string[] = [];
  const subject = (t.subject ?? '').trim();
  const body = t.body ?? '';
  const buttonText = (t.buttonText ?? '').trim();

  if (!subject) errors.push('subject is required');
  if (subject.length > 200) errors.push('subject must be 200 characters or fewer');
  if (/[\r\n]/.test(t.subject ?? '')) errors.push('subject must be a single line');
  if (!body.trim()) errors.push('body is required');
  if (body.length > 5000) errors.push('body must be 5000 characters or fewer');
  if (buttonText.length > 40) errors.push('buttonText must be 40 characters or fewer');

  const allowed = new Set(type.variables.map((v) => v.key));
  const used = [...extractVariables(subject), ...extractVariables(body), ...extractVariables(buttonText)];
  const unknown = [...new Set(used.filter((k) => !allowed.has(k)))];
  if (unknown.length) {
    errors.push(`unknown variable(s): ${unknown.map((k) => `{{${k}}}`).join(', ')} — allowed: ${[...allowed].map((k) => `{{${k}}}`).join(', ')}`);
  }

  const blocked = findBlockedWord(subject, body, buttonText);
  if (blocked) errors.push(`the word "${blocked}" is not allowed in emails`);

  if (t.buttonUrl) {
    if (!type.allowButtonUrl) errors.push('buttonUrl can only be set on submitter confirmation emails');
    else if (!isValidButtonUrl(t.buttonUrl)) errors.push('buttonUrl must be an absolute http(s) URL');
  }
  return errors;
}

/** The template a workspace currently uses for an email type (custom or built-in default). */
export async function getEffectiveTemplate(
  workspaceId: string | mongoose.Types.ObjectId | null | undefined,
  emailTypeKey: string,
): Promise<TemplateInput & { isCustomized: boolean }> {
  const type = EMAIL_TYPE_BY_KEY[emailTypeKey];
  if (!type) throw new Error(`Unknown email type "${emailTypeKey}"`);
  const d: EmailTemplateDefaults = type.defaults;

  if (type.editable && workspaceId) {
    const custom = await EmailTemplate.findOne({ workspaceId, emailType: emailTypeKey }).lean();
    if (custom) {
      return {
        subject: custom.subject, body: custom.body, buttonText: custom.buttonText ?? '',
        buttonUrl: custom.buttonUrl ?? null, isCustomized: true,
      };
    }
  }
  return { subject: d.subject, body: d.body, buttonText: d.buttonText, buttonUrl: null, isCustomized: false };
}

// ─── Layout ─────────────────────────────────────────────────────────────────
// The HTML itself lives in services/emailLayout.ts (the Cubigent email library
// design) so every email in the product shares one look.

export interface ShellOptions {
  brandName?: string;
  /** Why the person is getting this email (shown in the footer). */
  footer?: string;
  /** Workspace-branded email to the workspace's own customers: footer shows "Powered by <product>". Defaults to true when a custom brandName is given. */
  external?: boolean;
  preheader?: string;
  ctaStyle?: 'link' | 'button';
  signOff?: string;
}

function layoutOptions(opts: ShellOptions) {
  const brandName = opts.brandName || defaultBrandName();
  return {
    brandName,
    external: opts.external ?? (!!opts.brandName && opts.brandName !== defaultBrandName()),
    reason: opts.footer || `You're receiving this email because it's tied to an account on ${defaultBrandName()}.`,
    preheader: opts.preheader,
    ctaStyle: opts.ctaStyle,
    signOff: opts.signOff,
  };
}

export function emailShell(bodyHtml: string, opts: ShellOptions = {}, cta?: { text: string; url: string } | null): string {
  return renderEmailLayout({ ...layoutOptions(opts), bodyHtml, cta });
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderTemplate(
  template: TemplateInput,
  vars: Record<string, string | undefined | null>,
  opts: ShellOptions & { buttonUrl?: string | null } = {},
): RenderedEmail {
  const subject = fillVariables(template.subject, vars).replace(/[\r\n]+/g, ' ').trim().slice(0, 250);
  const body = fillVariables(template.body, vars);
  const buttonText = fillVariables(template.buttonText || '', vars).trim();
  const url = template.buttonUrl || opts.buttonUrl || null;

  const inner = paragraphs(body);
  let text = body.trim();
  let cta: { text: string; url: string } | null = null;
  if (buttonText && url && isValidButtonUrl(url)) {
    cta = { text: buttonText, url };
    text += `\n\n${buttonText}: ${url}`;
  }
  if (opts.signOff) text += `\n\n${opts.signOff}`;
  return { subject, html: emailShell(inner, opts, cta), text };
}

/** Frontend base URL for turning a notification's relative `link` into an absolute one. */
export function appUrl(link?: string | null): string | null {
  if (!link) return null;
  if (/^https?:\/\//i.test(link)) return link;
  const base = (process.env.APP_URL || process.env.CLIENT_URL || '').replace(/\/+$/, '');
  if (!base) return null;
  return `${base}${link.startsWith('/') ? '' : '/'}${link}`;
}
