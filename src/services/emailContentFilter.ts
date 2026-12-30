// Blocked words: an email containing one is stopped before it reaches any provider.
//
// The check runs inside services/emailProvider.ts, the one place every email
// passes through, so no module can skip it. Only verification / reset codes are
// exempt. The list is managed by a SuperAdmin (routes/superadminEmailSafety.ts).
//
// Matching: whole words, any case, in the subject, body and sender name.
// "ass" does not match "class". A trailing * also matches longer words
// ("abc*" matches "abcd"). A phrase matches across line breaks. Attachments are NOT read.
//
// The list is kept in memory so the check is instant and never waits for the
// database. Every process reloads it once a minute.
import EmailContentFilter from '../models/EmailContentFilter';

/** Used until a SuperAdmin saves a list. */
export const DEFAULT_BLOCKED_WORDS = ['fuck*', 'motherfuck*', 'bitch*', 'asshole*', 'slut*', 'whore*', 'chutiy*', 'madarchod*', 'bhenchod*', 'behenchod*'];
export const MAX_BLOCKED_WORDS = 2000;

const EDGE = '[\\p{L}\\p{M}\\p{N}]';

/** Lower-case, one kind of character per letter, no invisible characters, single spaces. */
const normalise = (s: string): string =>
  s.normalize('NFKC').replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/g, '').toLowerCase().replace(/\s+/g, ' ');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '' };
const codePoint = (n: number): string => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ');
const decode = (s: string): string => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi, (all, hex, dec, name) =>
  hex ? codePoint(parseInt(hex, 16)) : dec ? codePoint(Number(dec)) : ENTITIES[String(name).toLowerCase()] ?? all);

/** Validates a list sent by a SuperAdmin. Returns the cleaned list or what is wrong with it. */
export function cleanWords(raw: unknown): { words: string[] } | { error: string } {
  if (!Array.isArray(raw) || raw.some((w) => typeof w !== 'string')) return { error: 'words must be a list of text values' };
  const words = [...new Set((raw as string[]).map((w) => normalise(w).trim()).filter(Boolean))];
  if (words.length > MAX_BLOCKED_WORDS) return { error: `Use at most ${MAX_BLOCKED_WORDS} words` };
  for (const w of words) {
    if (w.length > 80) return { error: `"${w.slice(0, 30)}…" is longer than 80 characters` };
    if (w.slice(0, -1).includes('*')) return { error: `"${w}": * is only allowed at the end` };
    if ((w.match(/[\p{L}\p{N}]/gu) || []).length < 2) return { error: `"${w}" is too short. Use at least 2 letters or numbers` };
  }
  return { words };
}

function compile(words: string[]): RegExp | null {
  if (!words.length) return null;
  const parts = [...words].sort((a, b) => b.length - a.length).map((w) => {
    const open = w.endsWith('*');
    const body = (open ? w.slice(0, -1) : w).trim().replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&').replace(/ /g, '\\s+');
    return open ? `${body}${EDGE}*` : body;
  });
  return new RegExp(`(?<!${EDGE})(?:${parts.join('|')})(?!${EDGE})`, 'u');
}

let state: { enabled: boolean; words: string[]; matcher: RegExp | null } = { enabled: true, words: DEFAULT_BLOCKED_WORDS, matcher: compile(DEFAULT_BLOCKED_WORDS) };

export function applyContentFilter(next: { enabled: boolean; words: string[] }): void {
  state = { ...next, matcher: compile(next.words) };
}
export const currentContentFilter = (): { enabled: boolean; words: string[] } => ({ enabled: state.enabled, words: state.words });

/** The first blocked word found in these texts, or null. */
export function findBlockedWord(...texts: Array<string | null | undefined>): string | null {
  if (!state.enabled || !state.matcher) return null;
  for (const t of texts) {
    if (!t) continue;
    const hit = normalise(decode(t)).match(state.matcher);
    if (hit) return hit[0];
  }
  return null;
}

export function findBlockedWordInEmail(e: { subject?: string | null; html?: string | null; text?: string | null; fromName?: string | null }): string | null {
  const visible = String(e.html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ');
  return findBlockedWord(
    e.subject, e.fromName, e.text,
    visible.replace(/<[^>]+>/g, ' '),
    // Formatting inside a word (ba<b>d</b>) must not hide it: drop inline tags, keep block tags as spaces.
    visible.replace(/<\/?(?:b|strong|i|em|u|span|a|font|small|sub|sup|s|wbr)\b[^>]*>/gi, '').replace(/<[^>]+>/g, ' '),
  );
}

export async function loadContentFilter(): Promise<void> {
  const doc = await EmailContentFilter.findOne({ key: 'global' }).lean();
  applyContentFilter(doc ? { enabled: doc.enabled, words: doc.words } : { enabled: true, words: DEFAULT_BLOCKED_WORDS });
}

/** Adds or removes words on the saved list and returns what is wrong, if anything. */
export async function changeWords(change: { add?: unknown; remove?: string }, by: string | null): Promise<{ error: string } | null> {
  await loadContentFilter(); // start from what is saved, not from what this process last saw
  const now = currentContentFilter();
  let words = now.words;
  if (change.add !== undefined) {
    if (!Array.isArray(change.add) || !change.add.length) return { error: 'words must be a list with at least one word' };
    const r = cleanWords([...words, ...change.add]);
    if ('error' in r) return r;
    words = r.words;
  }
  if (change.remove !== undefined) {
    const gone = normalise(change.remove).trim();
    if (!words.includes(gone)) return { error: `"${gone}" is not on the list` };
    words = words.filter((w) => w !== gone);
  }
  await saveContentFilter({ enabled: now.enabled, words }, by);
  return null;
}

export async function saveContentFilter(next: { enabled: boolean; words: string[] }, by: string | null): Promise<void> {
  await EmailContentFilter.updateOne({ key: 'global' }, { $set: { ...next, updatedBy: by as any } }, { upsert: true });
  applyContentFilter(next);
}

/** Load now, then keep up with changes made in another process. A failed reload keeps the last list. */
export async function startContentFilterRefresh(): Promise<void> {
  await loadContentFilter().catch((e) => console.error('[emailFilter] load failed, using the default list', e));
  setInterval(() => { loadContentFilter().catch((e) => console.error('[emailFilter] reload failed', e)); }, 60_000).unref();
}
