/**
 * The "common pool": what the main plan plus every running extra purchase add up to. Pure — no database — so the
 * rules are easy to test. entitlementService reads the extras and uses these.
 *
 *   seats    main seats + the seats of every running extra
 *   modules  every module any running purchase includes (a module is open if ANY purchase has it)
 *   usage    main tier + add-ons (extras carry no usage tier of their own, so they never add free allowances)
 */
export interface ExtraLike { seats: number; modules: string[]; startsAt: Date; endsAt: Date; status?: string }

export function isRunning(e: Pick<ExtraLike, 'startsAt' | 'endsAt' | 'status'>, now = new Date()): boolean {
  return (e.status ?? 'active') === 'active' && e.startsAt.getTime() <= now.getTime() && e.endsAt.getTime() > now.getTime();
}

export interface ExtraPool { count: number; seats: number; modules: string[]; endsAt?: Date }

export function summariseExtras(extras: ExtraLike[], now = new Date()): ExtraPool {
  const running = extras.filter((e) => isRunning(e, now));
  const modules = [...new Set(running.flatMap((e) => e.modules))];
  const endsAt = running.reduce<Date | undefined>((latest, e) => (!latest || e.endsAt > latest ? e.endsAt : latest), undefined);
  return { count: running.length, seats: running.reduce((s, e) => s + Math.max(0, e.seats), 0), modules, endsAt };
}

/** Seat limit with the pool added. A null (unlimited) main limit stays unlimited; with no paid main plan the owner's free seat is the one seat. (A paid main plan's limit already includes the owner's free seat.) */
export function poolSeatLimit(mainLimit: number | null, mainIsPaid: boolean, pool: ExtraPool): number | null {
  if (!pool.count) return mainLimit;
  if (!mainIsPaid) return 1 + pool.seats;
  return mainLimit === null ? null : mainLimit + pool.seats;
}
