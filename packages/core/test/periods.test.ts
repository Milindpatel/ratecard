import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { addMonthsClamped, coverage, periodAt, periodContaining, segmentsForPeriod } from '../src/index.js';

const d = (s: string) => new Date(s);

describe('billing periods', () => {
  it('clamps month-end anchors without drifting', () => {
    const anchor = d('2026-01-31T15:30:00Z');
    expect(addMonthsClamped(anchor, 1).toISOString()).toBe('2026-02-28T15:30:00.000Z');
    expect(addMonthsClamped(anchor, 2).toISOString()).toBe('2026-03-31T15:30:00.000Z');
    expect(addMonthsClamped(anchor, 3).toISOString()).toBe('2026-04-30T15:30:00.000Z');
    expect(addMonthsClamped(d('2024-01-31T00:00:00Z'), 1).toISOString()).toBe('2024-02-29T00:00:00.000Z');
  });

  it('handles negative month offsets and year boundaries', () => {
    expect(addMonthsClamped(d('2026-01-15T00:00:00Z'), -1).toISOString()).toBe('2025-12-15T00:00:00.000Z');
    expect(periodAt(d('2026-11-30T00:00:00Z'), 'month', 1).end.toISOString()).toBe(
      '2027-01-30T00:00:00.000Z',
    );
  });

  it('yearly periods clamp Feb 29 anchors', () => {
    const p = periodAt(d('2024-02-29T00:00:00Z'), 'year', 0);
    expect(p.end.toISOString()).toBe('2025-02-28T00:00:00.000Z');
    expect(periodAt(d('2024-02-29T00:00:00Z'), 'year', 4).start.toISOString()).toBe(
      '2028-02-29T00:00:00.000Z',
    );
  });

  it('finds the period containing an instant (start inclusive, end exclusive)', () => {
    const anchor = d('2026-01-31T00:00:00Z');
    expect(periodContaining(anchor, 'month', d('2026-02-28T00:00:00Z')).index).toBe(1);
    expect(periodContaining(anchor, 'month', d('2026-02-27T23:59:59Z')).index).toBe(0);
    expect(() => periodContaining(anchor, 'month', d('2026-01-01T00:00:00Z'))).toThrow(RangeError);
  });

  it('property: consecutive periods tile time with no gaps or overlaps and always contain their instant', () => {
    fc.assert(
      fc.property(
        fc.date({ min: d('2000-01-01'), max: d('2090-01-01'), noInvalidDate: true }),
        fc.integer({ min: 0, max: 5_000 * 86_400_000 }),
        fc.constantFrom('month' as const, 'year' as const),
        (anchor, offset, interval) => {
          const at = new Date(anchor.getTime() + offset);
          const p = periodContaining(anchor, interval, at);
          const next = periodAt(anchor, interval, p.index + 1);
          return p.start <= at && at < p.end && next.start.getTime() === p.end.getTime();
        },
      ),
    );
  });
});

describe('proration segments', () => {
  const period = { start: d('2026-04-01T00:00:00Z'), end: d('2026-05-01T00:00:00Z') };

  it('computes exact coverage fractions', () => {
    expect(coverage({ start: d('2026-04-16T00:00:00Z'), end: period.end }, period).toString()).toBe('0.5');
    expect(
      coverage({ start: d('2026-03-01T00:00:00Z'), end: d('2026-03-02T00:00:00Z') }, period).toString(),
    ).toBe('0');
  });

  it('splits a period across plan phases and drops uncovered gaps', () => {
    const segs = segmentsForPeriod(
      [
        { startsAt: d('2026-04-11T00:00:00Z'), endsAt: d('2026-04-21T00:00:00Z'), value: 'starter' },
        { startsAt: d('2026-04-21T00:00:00Z'), endsAt: null, value: 'pro' },
      ],
      period,
    );
    expect(segs.map((s) => [s.value, s.fraction.toString()])).toEqual([
      ['starter', '0.33333333333333333333333333333333333333333333333333'],
      ['pro', '0.33333333333333333333333333333333333333333333333333'],
    ]);
  });

  it('rejects overlapping phases', () => {
    expect(() =>
      segmentsForPeriod(
        [
          { startsAt: d('2026-04-01T00:00:00Z'), endsAt: d('2026-04-20T00:00:00Z'), value: 1 },
          { startsAt: d('2026-04-10T00:00:00Z'), endsAt: null, value: 2 },
        ],
        period,
      ),
    ).toThrow(/overlap/);
  });
});
