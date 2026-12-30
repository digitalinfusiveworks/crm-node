/**
 * F14: a removal never earns credit, alone or alongside an addition.
 *
 * A change from `current` to `target` is split in two:
 *   immediate  what the customer GAINS now (added modules, a higher tier, more seats) — priced and charged now;
 *   deferred   the full target, which applies at the next charge (monthly) or renewal (prepaid), only when
 *              something is also being removed (a module, a lower tier, fewer seats).
 *
 * So removing one module no longer cancels out the price of one added at the same time. Pure — no database.
 */
import { IPriceSnapshot } from '../../models/Subscription';
import { taxFor, snapshotGst } from './pricing';
import { seatsMonthlyOf } from './seatBlocks';

export interface ChangeSplit {
  immediate: IPriceSnapshot;
  deferred: IPriceSnapshot | null;
  hasAdditions: boolean;
  hasRemovals: boolean;
}

export function splitChange(current: IPriceSnapshot, target: IPriceSnapshot, rankOf: (tierCode: string) => number): ChangeSplit {
  const curKeys = current.modules.map((m) => m.key);
  const tgtKeys = target.modules.map((m) => m.key);
  const addedModules = target.modules.filter((m) => !curKeys.includes(m.key));
  const removedModules = current.modules.filter((m) => !tgtKeys.includes(m.key));
  const tierUp = rankOf(target.tierCode) > rankOf(current.tierCode);
  const tierDown = rankOf(target.tierCode) < rankOf(current.tierCode);
  const curSeats = current.seats ?? 0;
  const tgtSeats = target.seats ?? 0;
  const seatsUp = tgtSeats > curSeats;
  const seatsDown = tgtSeats < curSeats;

  const hasRemovals = removedModules.length > 0 || tierDown || seatsDown;
  // Additions that cost something extra now: an added module, a higher tier, or more seats.
  const hasAdditions = addedModules.length > 0 || tierUp || seatsUp;
  if (!hasRemovals) return { immediate: target, deferred: null, hasAdditions, hasRemovals };

  // What the customer has now, plus only the additions.
  const modules = [...current.modules, ...addedModules.map((m) => ({ ...m }))];
  const useTierTarget = tierUp;
  const tierMonthlyMinor = useTierTarget ? target.tierMonthlyMinor : current.tierMonthlyMinor;
  const seatSrc = seatsUp ? target : current;
  const seatPart = current.seats || target.seats
    ? { seats: seatSrc.seats, seatPriceMinor: seatSrc.seatPriceMinor, seatVersion: seatSrc.seatVersion, ...(seatSrc.seatBlocks ? { seatBlocks: seatSrc.seatBlocks } : {}) }
    : {};
  const monthlyMinor = seatsMonthlyOf(seatPart as any) + tierMonthlyMinor + modules.reduce((s, m) => s + m.monthlyMinor, 0);
  const immediate: IPriceSnapshot = {
    ...target,
    ...(current.seats || target.seats ? { seats: seatSrc.seats, seatPriceMinor: seatSrc.seatPriceMinor, seatVersion: seatSrc.seatVersion } : {}),
    seatBlocks: seatSrc.seatBlocks,
    tierCode: useTierTarget ? target.tierCode : current.tierCode,
    tierMonthlyMinor,
    tierVersion: useTierTarget ? target.tierVersion : current.tierVersion,
    modules,
    monthlyMinor,
    grossMinor: monthlyMinor * (target.termMonths || 1),
    ...taxFor(monthlyMinor, snapshotGst(current)),
  };
  if (!immediate.seatBlocks) delete immediate.seatBlocks;
  return { immediate, deferred: target, hasAdditions, hasRemovals };
}
