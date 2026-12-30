/**
 * Hands out cover images to a list of blog posts / glossary terms so every image is used
 * (almost) the same number of times, in a random order.
 *
 * Works like dealing a shuffled deck: each image is dealt once per round; when the deck runs
 * out it is shuffled again. So after N items no image is used more than one time more than
 * any other. The first card of a new round is never the same image as the last of the old one.
 */
export function shuffled<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Returns `count` pool indexes (0..poolSize-1). */
export function dealIndexes(count: number, poolSize: number, rng: () => number = Math.random): number[] {
  if (!Number.isInteger(count) || count < 0) throw new Error('count must be a whole number >= 0');
  if (!Number.isInteger(poolSize) || poolSize < 1) throw new Error('poolSize must be at least 1');
  const all = Array.from({ length: poolSize }, (_, i) => i);
  const result: number[] = [];
  while (result.length < count) {
    let deck = shuffled(all, rng);
    const last = result[result.length - 1];
    if (poolSize > 1 && deck[0] === last) {
      const swap = 1 + Math.floor(rng() * (poolSize - 1));
      [deck[0], deck[swap]] = [deck[swap], deck[0]];
    }
    result.push(...deck);
  }
  return result.slice(0, count);
}
