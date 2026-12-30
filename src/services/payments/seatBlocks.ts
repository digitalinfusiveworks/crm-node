/**
 * Seat blocks (F15). Seats bought at different times can carry different per-seat prices: the seats a customer already
 * has keep the price they bought at, and seats ADDED later pay today's price. Pure — no database.
 *
 * A snapshot stores `seatBlocks` only when its blocks differ; otherwise `seats × seatPriceMinor` says it all
 * (so every existing snapshot keeps working unchanged).
 */
export interface SeatBlock { count: number; unitMinor: number; version?: number }

type SeatSnap = { seats?: number; seatPriceMinor?: number; seatVersion?: number; seatBlocks?: SeatBlock[] | null };

/** The blocks a snapshot holds (one block when it has no explicit blocks). */
export function seatBlocksOf(snap: SeatSnap | null | undefined): SeatBlock[] {
  if (!snap?.seats) return [];
  if (snap.seatBlocks?.length) return snap.seatBlocks.map((b) => ({ ...b }));
  return snap.seatPriceMinor === undefined ? [] : [{ count: snap.seats, unitMinor: snap.seatPriceMinor, version: snap.seatVersion }];
}

export const seatsMonthlyOf = (snap: SeatSnap | null | undefined): number => seatBlocksOf(snap).reduce((s, b) => s + b.count * b.unitMinor, 0);

/** Merge blocks that share a unit price; drop empty ones; cheapest first, so the list reads oldest-price-first. */
export function normaliseBlocks(blocks: SeatBlock[]): SeatBlock[] {
  const by = new Map<number, SeatBlock>();
  for (const b of blocks) {
    if (b.count <= 0) continue;
    const have = by.get(b.unitMinor);
    if (have) have.count += b.count; else by.set(b.unitMinor, { ...b });
  }
  return [...by.values()].sort((a, b) => a.unitMinor - b.unitMinor);
}

/**
 * Move to `newCount` seats. More seats: the extra ones are a new block at `today`. Fewer seats: the MOST expensive
 * seats go first (the customer is never left paying more per seat because they asked for fewer).
 */
export function resizeSeatBlocks(blocks: SeatBlock[], newCount: number, today: { unitMinor: number; version?: number }): SeatBlock[] {
  const have = blocks.reduce((s, b) => s + b.count, 0);
  if (newCount === have) return normaliseBlocks(blocks);
  if (newCount > have) return normaliseBlocks([...blocks, { count: newCount - have, unitMinor: today.unitMinor, version: today.version }]);
  let drop = have - newCount;
  const kept = blocks.map((b) => ({ ...b })).sort((a, b) => b.unitMinor - a.unitMinor);
  for (const b of kept) { const d = Math.min(b.count, drop); b.count -= d; drop -= d; }
  return normaliseBlocks(kept);
}

/**
 * The seat fields a snapshot carries for `blocks`: `seats`, a representative `seatPriceMinor` (the average, for display
 * only — `monthlyMinor` is what is charged), and `seatBlocks` only when the prices differ.
 */
export function seatFieldsFor(blocks: SeatBlock[]): { seats: number; seatPriceMinor: number; seatVersion?: number; seatBlocks?: SeatBlock[] } | null {
  const b = normaliseBlocks(blocks);
  const seats = b.reduce((s, x) => s + x.count, 0);
  if (!seats) return null;
  if (b.length === 1) return { seats, seatPriceMinor: b[0].unitMinor, seatVersion: b[0].version };
  const monthly = b.reduce((s, x) => s + x.count * x.unitMinor, 0);
  return { seats, seatPriceMinor: Math.round(monthly / seats), seatVersion: b[b.length - 1].version, seatBlocks: b };
}
