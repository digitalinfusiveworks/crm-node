import { LengthKey } from './schema';



export type ProgressStage = 'connecting' | 'writing' | 'finishing' | 'done' | 'failed';

/** Bar positions for each stage. `writing` spans WRITE_START..WRITE_END. */
export const WRITE_START = 5;
export const WRITE_END = 92;
/** A model that over-writes its estimate creeps toward this, never past it. */
export const WRITE_CEILING = 96;
export const FINISHING_PCT = 97;

/** JSON/HTML overhead per word (tags, quotes, spaces) on top of ~5.5 letters. */
const CHARS_PER_WORD = 7.5;
/** Title, excerpt, SEO fields, tags, alt text… everything that isn't the body. */
const META_CHARS = 1500;
/** Streamed characters per displayed word (used for the "~N words" read-out). */
const STREAM_CHARS_PER_WORD = 7;

/** "1,000-1,400 words" → 1200. Falls back to a medium article if the text is odd. */
export function midpointWords(target: string): number {
  const nums = (target.match(/[\d,]+/g) || []).map((n) => Number(n.replace(/,/g, ''))).filter((n) => n > 0);
  if (nums.length >= 2) return Math.round((nums[0] + nums[1]) / 2);
  if (nums.length === 1) return nums[0];
  return 1000;
}

export function expectedWords(lengths: Record<LengthKey, { target: string }>, length: LengthKey | undefined): number {
  return midpointWords(lengths[length || 'medium'].target);
}

export function expectedChars(words: number): number {
  return Math.round(words * CHARS_PER_WORD + META_CHARS);
}

/** Streamed characters → an approximate word count for display. */
export function approxWords(chars: number): number {
  return Math.max(0, Math.round(chars / STREAM_CHARS_PER_WORD));
}

/**
 * Bar position (0–100, integer) while the model is writing.
 * Linear up to the estimate; if the model runs long, it keeps inching forward
 * (logarithmically) but can't reach the ceiling, so the bar never lies "done".
 */
export function writingPct(chars: number, expected: number): number {
  if (!(chars > 0) || !(expected > 0)) return WRITE_START;
  const ratio = chars / expected;
  if (ratio <= 1) return Math.round(WRITE_START + (WRITE_END - WRITE_START) * ratio);
  const extra = Math.min(1, Math.log2(ratio) / 2); // 1x → 0, 4x → 1
  return Math.round(WRITE_END + (WRITE_CEILING - WRITE_END) * extra);
}

export function pctFor(stage: ProgressStage, chars = 0, expected = 0): number {
  switch (stage) {
    case 'connecting': return 2;
    case 'writing': return writingPct(chars, expected);
    case 'finishing': return FINISHING_PCT;
    case 'done': return 100;
    case 'failed': return 0;
  }
}

/** Calls `fn` at most once per `ms`, always delivering the latest value last (trailing edge). */
export function throttle<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let last = 0;
  let timer: NodeJS.Timeout | null = null;
  let pending: A | null = null;
  const run = () => { timer = null; if (pending) { const a = pending; pending = null; last = Date.now(); fn(...a); } };
  const throttled = (...a: A) => {
    pending = a;
    const wait = ms - (Date.now() - last);
    if (wait <= 0) { if (timer) { clearTimeout(timer); timer = null; } run(); } else if (!timer) { timer = setTimeout(run, wait); }
  };
  throttled.cancel = () => { if (timer) clearTimeout(timer); timer = null; pending = null; };
  return throttled;
}
