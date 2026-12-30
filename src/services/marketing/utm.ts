/**
 * UTM construction (handover §12). Appends tracking parameters WITHOUT destroying
 * the existing query string or fragment, and never overwrites a UTM the author
 * already set on a link.
 */
export interface UtmParams { source?: string; medium?: string; campaign?: string; content?: string; term?: string }

const KEYS: Array<keyof UtmParams> = ['source', 'medium', 'campaign', 'content', 'term'];

/** utm values: lower-case, spaces → underscores, only [a-z0-9_-.]. */
export function slugUtm(v: string | undefined | null): string {
  return String(v ?? '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_.-]/g, '').slice(0, 100);
}

export function appendUtm(rawUrl: string, utm: UtmParams): string {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return rawUrl; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return rawUrl;
  for (const k of KEYS) {
    const val = slugUtm(utm[k]);
    if (!val) continue;
    const name = `utm_${k}`;
    if (!u.searchParams.has(name)) u.searchParams.set(name, val);
  }
  return u.toString();
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const TRAILING = /[.,;:!?]+$/;

export function extractUrls(text: string): string[] {
  return (text.match(URL_RE) || []).map((m) => m.replace(TRAILING, ''));
}

/** Tag every link in a caption. Trailing sentence punctuation stays outside the link. */
export function applyUtmToText(text: string, utm: UtmParams): { text: string; tagged: number } {
  let tagged = 0;
  const out = text.replace(URL_RE, (match) => {
    const trail = (match.match(TRAILING) || [''])[0];
    const core = trail ? match.slice(0, -trail.length) : match;
    const next = appendUtm(core, utm);
    if (next !== core) tagged++;
    return next + trail;
  });
  return { text: out, tagged };
}

/** Workspace defaults ← campaign ← post, last one wins; `source` defaults to the channel. */
export function resolveUtm(layers: Array<UtmParams | undefined | null>, channel: string): UtmParams {
  const merged: UtmParams = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const k of KEYS) if (layer[k]) merged[k] = layer[k];
  }
  if (!merged.source) merged.source = channel;
  if (!merged.medium) merged.medium = 'social';
  return merged;
}
