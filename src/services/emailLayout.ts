// Shared HTML layout for every outgoing Cubigent email.
//
// This is the layout from the Cubigent Email Template Library: grey page, white
// 600px card, text wordmark, plain body copy, a text-link call to action, a
// three-tone accent bar, and a small centred footer. All emails should be built
// through renderEmailLayout() so they look the same.
//
// This module has no imports, so it can be used from anywhere.
//
// Rules:
//   - bodyHtml must already be escaped HTML (use escapeHtml / paragraphs()).
//   - Everything else passed in (brand, reason, cta text, urls) is escaped here.
//   - Cubigent-branded mail uses the public Cubigent legal pages by default.
//     EMAIL_PRIVACY_URL and EMAIL_TERMS_URL can override these with absolute
//     http(s) URLs. EMAIL_SUPPORT_URL and EMAIL_COMPANY_ADDRESS are optional.

export interface EmailCta {
  text: string;
  url: string;
}

export interface EmailLayoutOptions {
  /** Name shown in the header and the © line (the workspace name, or the product). */
  brandName: string;
  /** Escaped HTML for the main copy, usually built with paragraphs(). */
  bodyHtml: string;
  /** Optional call to action. Ignored unless the URL is absolute http(s). */
  cta?: EmailCta | null;
  /** 'link' (default, as in the library) or 'button'. */
  ctaStyle?: 'link' | 'button';
  /** Sign-off line. Defaults to `Team ${brandName}`. Pass '' to omit. */
  signOff?: string;
  /** True for emails sent on behalf of a workspace to its customers/staff: footer shows "Powered by <product>". */
  external?: boolean;
  /** Why the person is getting this email. */
  reason?: string;
  /** Hidden inbox preview text. */
  preheader?: string;
  /** <title> of the document. */
  title?: string;
  /** Show an unsubscribe link. Only pass this for marketing / opted-in mail. */
  unsubscribeUrl?: string | null;
}

export function escapeHtmlText(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const esc = escapeHtmlText;

export function productName(): string {
  return (process.env.PRODUCT_NAME || '').trim() || 'Cubigent';
}

export function isHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

const P = 'margin:0 0 16px';

/** Escaped text -> <p> paragraphs. Blank line = new paragraph, single newline = <br>. */
export function paragraphs(text: string): string {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="${P}">${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** One paragraph from HTML you have already escaped yourself. */
export function paragraphHtml(escapedHtml: string): string {
  return `<p style="${P}">${escapedHtml}</p>`;
}

/** An escaped link in the same style as the rest of the layout. */
export function linkHtml(url: string, label?: string): string {
  return `<a href="${esc(url)}" style="color:#2563eb;text-decoration:underline">${esc(label ?? url)}</a>`;
}

function envUrl(name: string): string | null {
  const v = (process.env[name] || '').trim();
  return isHttpUrl(v) ? v : null;
}

function ctaHtml(cta: EmailCta, style: 'link' | 'button'): string {
  if (style === 'button') {
    return `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 20px"><tr><td bgcolor="#252a33" style="border-radius:6px"><a href="${esc(cta.url)}" style="display:inline-block;padding:11px 22px;font-size:14px;font-weight:bold;color:#ffffff;text-decoration:none">${esc(cta.text)}</a></td></tr></table>`;
  }
  return `<p style="margin:0 0 20px">${linkHtml(cta.url, cta.text)}</p>`;
}

export function renderEmailLayout(o: EmailLayoutOptions): string {
  const configuredProduct = productName();
  const product = /^cubigent$/i.test(configuredProduct) ? 'Cubigent' : configuredProduct;
  const brand = o.brandName || product;
  const external = !!o.external;
  const signOff = o.signOff === undefined ? `Team ${brand}` : o.signOff;
  const cta = o.cta && o.cta.text && isHttpUrl(o.cta.url) ? ctaHtml(o.cta, o.ctaStyle || 'link') : '';

  const supportUrl = envUrl('EMAIL_SUPPORT_URL');
  const privacyUrl = envUrl('EMAIL_PRIVACY_URL') ?? (external ? null : 'https://cubigent.com/legal/privacy-policy');
  const termsUrl = envUrl('EMAIL_TERMS_URL') ?? (external ? null : 'https://cubigent.com/legal/terms-of-service');
  const address = (process.env.EMAIL_COMPANY_ADDRESS || '').trim();

  const legalLinks = [
    privacyUrl && linkHtml(privacyUrl, 'Privacy Policy'),
    termsUrl && linkHtml(termsUrl, 'Terms & Conditions'),
    isHttpUrl(o.unsubscribeUrl) && linkHtml(o.unsubscribeUrl, 'Unsubscribe'),
  ].filter(Boolean).join(' &middot; ');

  const preheader = o.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f1f1f1;font-size:1px;line-height:1px">${esc(o.preheader)}</div>`
    : '';

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><title>${esc(o.title || brand)}</title></head><body style="margin:0;background:#f1f1f1;font-family:Arial,Helvetica,sans-serif;color:#333">${preheader}<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f1f1"><tr><td align="center" style="padding:20px 12px"><!--[if mso]><table role="presentation" width="600"><tr><td><![endif]--><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff"><tr><td style="padding:36px 32px 28px;font-size:14px;line-height:1.6"><div style="font-size:26px;font-weight:bold;letter-spacing:-1px;color:#303238;margin-bottom:28px">${esc(brand)}</div>${o.bodyHtml}${cta}${signOff ? `<p style="margin:0">${esc(signOff).replace(/\r?\n/g, '<br>')}</p>` : ''}</td></tr><tr><td align="right"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td width="32" height="4" bgcolor="#25282e"></td><td width="32" bgcolor="#626975"></td><td width="32" bgcolor="#aeb5bf"></td></tr></table></td></tr></table><table role="presentation" width="100%" style="max-width:600px" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:28px 24px;color:#666;font-size:11px;line-height:1.6"><div style="font-size:21px;font-weight:bold;margin-bottom:8px">${external ? `Powered by ${esc(product)}` : esc(product)}</div><p style="margin:0 0 18px">One Brain. Every Team.</p><p style="margin:0 0 12px">&copy; ${new Date().getFullYear()} ${esc(brand)}. All rights reserved.${address ? `<br>${esc(address)}` : ''}</p>${o.reason ? `<p style="margin:0 0 12px">${esc(o.reason)}</p>` : ''}${supportUrl ? `<p style="margin:0 0 12px">For assistance, visit ${linkHtml(supportUrl, 'Help Center')}.</p>` : ''}${legalLinks ? `<p style="margin:0">${legalLinks}</p>` : ''}</td></tr></table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;
}

/** Convenience for emails that are just plain text plus an optional link: paragraphs() + renderEmailLayout(). */
export function simpleEmailHtml(o: Omit<EmailLayoutOptions, 'bodyHtml'> & { text: string }): string {
  const { text, ...rest } = o;
  return renderEmailLayout({ ...rest, bodyHtml: paragraphs(text) });
}
