import { Dec } from './money.js';

export type BillingInterval = 'month' | 'year';

export interface Period {
  index: number;
  start: Date;
  end: Date;
}

const MONTHS: Record<BillingInterval, number> = { month: 1, year: 12 };

function daysInMonthUTC(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Add whole months to an anchor, clamping to the end of shorter months while keeping the anchor's
 * time of day. Always computed from the original anchor so that a Jan-31 anchor yields
 * Feb-28, Mar-31, Apr-30 … rather than drifting to the 28th forever.
 */
export function addMonthsClamped(anchor: Date, months: number): Date {
  const totalMonths = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth() + months;
  const year = Math.floor(totalMonths / 12);
  const month = totalMonths - year * 12;
  const day = Math.min(anchor.getUTCDate(), daysInMonthUTC(year, month));
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

export function periodAt(anchor: Date, interval: BillingInterval, index: number): Period {
  if (!Number.isInteger(index) || index < 0)
    throw new RangeError('period index must be a non-negative integer');
  const step = MONTHS[interval];
  return {
    index,
    start: addMonthsClamped(anchor, index * step),
    end: addMonthsClamped(anchor, (index + 1) * step),
  };
}

/** The billing period (relative to `anchor`) that contains instant `at`. */
export function periodContaining(anchor: Date, interval: BillingInterval, at: Date): Period {
  if (at < anchor) throw new RangeError('instant precedes the billing anchor');
  const step = MONTHS[interval];
  const monthsApart =
    (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + (at.getUTCMonth() - anchor.getUTCMonth());
  // Estimate, then correct by at most one step in either direction.
  let index = Math.max(0, Math.floor(monthsApart / step));
  for (;;) {
    const p = periodAt(anchor, interval, index);
    if (at < p.start) index -= 1;
    else if (at >= p.end) index += 1;
    else return p;
  }
}

export interface Interval {
  start: Date;
  end: Date;
}

/** Fraction of `period` covered by `part`, as an exact decimal in [0, 1]. */
export function coverage(part: Interval, period: Interval): Dec {
  const total = period.end.getTime() - period.start.getTime();
  if (total <= 0) throw new RangeError('period must have positive length');
  const start = Math.max(part.start.getTime(), period.start.getTime());
  const end = Math.min(part.end.getTime(), period.end.getTime());
  return end <= start ? new Dec(0) : new Dec(end - start).div(total);
}

export interface Phase<T> {
  startsAt: Date;
  endsAt: Date | null;
  value: T;
}

export interface Segment<T> extends Interval {
  value: T;
  fraction: Dec;
}

/**
 * Intersect a subscription's plan phases with a billing period. Phases must not overlap; any gaps
 * (e.g. before the subscription started) are simply not billed.
 */
export function segmentsForPeriod<T>(phases: Phase<T>[], period: Interval): Segment<T>[] {
  const sorted = [...phases].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const segments: Segment<T>[] = [];
  let lastEnd = -Infinity;
  for (const phase of sorted) {
    const phaseEnd = phase.endsAt ?? new Date(8.64e15);
    if (phase.startsAt.getTime() < lastEnd) throw new Error('subscription phases overlap');
    lastEnd = phaseEnd.getTime();
    const start = new Date(Math.max(phase.startsAt.getTime(), period.start.getTime()));
    const end = new Date(Math.min(phaseEnd.getTime(), period.end.getTime()));
    if (end > start)
      segments.push({ start, end, value: phase.value, fraction: coverage({ start, end }, period) });
  }
  return segments;
}
