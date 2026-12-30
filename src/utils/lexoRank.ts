/**
 * Fractional rank strings for board / backlog ordering.
 *
 * Why not integers: with an integer `order`, dragging one card to the top of a
 * 400-task board rewrites 400 documents, and two people dragging at the same
 * time corrupt the sequence. A rank string means ONE write per move and no
 * reindex, ever.
 *
 * The rank is GLOBAL PER PROJECT, not per column. A board column is a *filter*
 * over the globally-ranked list; cards render in rank order within whichever
 * column they're in. Dragging inside a column computes a rank between that
 * card's two visible neighbours, which may interleave with cards sitting in
 * other columns — invisible and harmless. Implementing it the other way
 * ("position within my column") is the more obvious-looking choice and it
 * breaks the moment a card changes column.
 */

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const BASE = ALPHABET.length;
const MIN_CHAR = ALPHABET[0];

function charIndex(c: string): number {
  const i = ALPHABET.indexOf(c);
  return i < 0 ? 0 : i;
}

/**
 * Width that ranks made by appending (and by dropping at the very top) keep.
 * Those ranks COUNT, in base 36, instead of halving a gap: 'n' → 'n001' →
 * 'n002' …, and top drops 'n' → 'mzzz' → 'mzzy' …. Four digits give some
 * 600,000 appends before a rank gets any longer.
 *
 * Halving was the old way, and it grew without end: every task is created at
 * the end of its project, and once the first digit reached 'z' each new task's
 * rank was one character longer than the last — 1,000 tasks, 1,000-character
 * ranks, in every task row, index entry and paging cursor.
 */
const COUNT_DIGITS = 4;

/** Index of each digit, padded with '0's to at least `width`. */
function digitsOf(rank: string, width: number): number[] {
  return rank.padEnd(Math.max(rank.length, width), MIN_CHAR).split('').map(charIndex);
}
const toRank = (digits: number[]) => digits.map((d) => ALPHABET[d]).join('');

/**
 * A rank strictly between `prev` and `next`.
 * Pass null for either end: between(null, x) = before x, between(x, null) = after x,
 * between(null, null) = the first rank in an empty list.
 */
export function between(prev: string | null | undefined, next: string | null | undefined): string {
  const a = (prev || '').toLowerCase();
  const b = (next || '').toLowerCase();

  if (!a && !b) return 'n';                   // middle of the alphabet: room on both sides
  if (!b) return after(a);
  if (!a) return before(b);
  if (a >= b) {
    // Caller handed us neighbours in the wrong order, or duplicates. Rather
    // than emit a rank that sorts in the wrong place, append to `a` — the
    // result still sorts immediately after it.
    return after(a);
  }
  return midpoint(a, b);
}

/** Halve the gap between a and b (a < b; an empty `a` means "from the start"). */
function midpoint(a: string, b: string): string {
  let result = '';
  for (let i = 0; ; i++) {
    const ca = i < a.length ? charIndex(a[i]) : 0;
    const cb = i < b.length ? charIndex(b[i]) : BASE;

    if (cb - ca > 1) {
      result += ALPHABET[Math.floor((ca + cb) / 2)];
      return result;
    }
    // No gap at this position — copy `a`'s char and look one digit deeper.
    result += i < a.length ? a[i] : MIN_CHAR;
  }
}

/**
 * A rank that sorts before `next`: `next` counted down by one in its last
 * digit (padded to COUNT_DIGITS). Ranks never END in '0' — every generated
 * rank ends in a counted digit ≥ 1 or a midpoint ≥ 1 — so there is always
 * room below any rank this module has issued.
 */
export function before(next: string): string {
  const b = (next || 'n').toLowerCase();
  const d = digitsOf(b, COUNT_DIGITS);
  // Padded with zeros, d ≥ b; one less than d is already below b. Count down
  // once more if that ends in '0'.
  for (let step = 0; step < 2; step++) {
    let i = d.length - 1;
    while (i >= 0 && d[i] === 0) { d[i] = BASE - 1; i--; }
    if (i < 0) break;                         // all zeros: nothing to count down from
    d[i] -= 1;
    if (d[d.length - 1] !== 0 && d.some((x) => x !== 0)) return toRank(d);
  }
  // Only for ranks made of zeros at the top of the list (never generated
  // here, but a hand-made one shouldn't break the board): halve instead.
  return midpoint('', b);
}

/**
 * A rank that sorts after `prev`: `prev` counted up by one in its last digit
 * (padded to COUNT_DIGITS), with the carry trimmed off — 'n00z' → 'n01'.
 */
export function after(prev: string): string {
  const a = (prev || 'n').toLowerCase();
  const d = digitsOf(a, COUNT_DIGITS);
  for (let i = d.length - 1; i >= 0; i--) {
    if (d[i] < BASE - 1) {
      // Same digits up to i, one more at i: sorts after `a`, never ends in '0'.
      return toRank(d.slice(0, i)) + ALPHABET[d[i] + 1];
    }
  }
  // Every digit is already 'z' (some 600,000 appends in): extend.
  return a + ALPHABET[1];
}

/**
 * N evenly spaced ranks, for seeding a batch of tasks in one go (bulk create,
 * project-from-template) without N round trips.
 */
export function sequence(count: number, start: string | null = null): string[] {
  const out: string[] = [];
  let prev = start;
  for (let i = 0; i < count; i++) {
    const rank = between(prev, null);
    out.push(rank);
    prev = rank;
  }
  return out;
}