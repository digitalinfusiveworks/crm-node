/**
 * Pulls the 11-character video id out of whatever an admin pastes: a watch / share / shorts / live link,
 * a full <iframe> embed code, or the bare id. Only the id is ever stored or rendered, so pasted HTML can
 * never reach a public page. Anything that is not a YouTube address returns null.
 */
const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com']);

export function parseYouTubeId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let value = input.trim();
  if (!value || value.length > 2000) return null;
  if (ID_RE.test(value)) return value;

  if (value.startsWith('<')) {
    const src = /<iframe\b[^>]*?\ssrc\s*=\s*["']([^"']+)["']/i.exec(value);
    if (!src) return null;
    value = src[1];
  }
  if (value.startsWith('//')) value = `https:${value}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = `https://${value}`;

  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || !HOSTS.has(host)) return null;

  const parts = url.pathname.split('/').filter(Boolean);
  let id: string | null | undefined;
  if (host === 'youtu.be') id = parts[0];
  else if (parts[0] === 'watch') id = url.searchParams.get('v');
  else if (['embed', 'shorts', 'live', 'v'].includes(parts[0])) id = parts[1];
  return id && ID_RE.test(id) ? id : null;
}
