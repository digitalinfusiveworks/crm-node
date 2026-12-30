/** A small, standards-following robots.txt reader (RFC 9309): groups by user-agent, longest match wins, allow beats disallow on a tie. */
export interface RobotsRule { allow: boolean; path: string }
export interface RobotsGroup { agents: string[]; rules: RobotsRule[] }
export interface ParsedRobots { groups: RobotsGroup[]; sitemaps: string[] }

export function parseRobots(body: string): ParsedRobots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const rawLine of String(body || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) { current = { agents: [], rules: [] }; groups.push(current); }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (field === 'sitemap') { if (value) sitemaps.push(value); continue; }
    if ((field === 'allow' || field === 'disallow') && current) current.rules.push({ allow: field === 'allow', path: value });
  }
  return { groups, sitemaps };
}

function patternToRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

/** Can `agent` crawl `pathWithQuery` (e.g. "/blog/post?x=1")? An empty Disallow allows everything. */
export function robotsAllows(parsed: ParsedRobots, pathWithQuery: string, agent = 'googlebot'): { allowed: boolean; rule?: string } {
  const ua = agent.toLowerCase();
  // The group with the longest matching user-agent token wins; "*" is the fallback.
  let best: RobotsGroup | null = null;
  let bestLen = -1;
  for (const g of parsed.groups) {
    for (const a of g.agents) {
      if (a === '*') { if (bestLen < 0) { best = g; bestLen = 0; } continue; }
      if (ua.includes(a) && a.length > bestLen) { best = g; bestLen = a.length; }
    }
  }
  if (!best) return { allowed: true };
  let winner: RobotsRule | null = null;
  for (const r of best.rules) {
    if (r.path === '') continue; // "Disallow:" with no value = allow all
    if (!patternToRegex(r.path).test(pathWithQuery)) continue;
    if (!winner || r.path.length > winner.path.length || (r.path.length === winner.path.length && r.allow && !winner.allow)) winner = r;
  }
  if (!winner) return { allowed: true };
  return { allowed: winner.allow, rule: `${winner.allow ? 'Allow' : 'Disallow'}: ${winner.path}` };
}
