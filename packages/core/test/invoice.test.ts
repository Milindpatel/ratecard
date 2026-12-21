import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  computeInvoice,
  Dec,
  metersNeeded,
  segmentsForPeriod,
  type Price,
  type RatingSegment,
} from '../src/index.js';

const d = (s: string) => new Date(s);
const periodStart = d('2026-04-01T00:00:00Z');
const periodEnd = d('2026-05-01T00:00:00Z');

const starter: Price[] = [
  { key: 'platform', displayName: 'Platform fee', model: { type: 'flat', amount: '49' } },
  {
    key: 'api_calls',
    displayName: 'API calls',
    meterKey: 'api_calls',
    model: { type: 'per_unit', unitPrice: '0.001', includedUnits: '10000' },
  },
];
const pro: Price[] = [
  { key: 'platform', displayName: 'Platform fee', model: { type: 'flat', amount: '199' } },
  {
    key: 'api_calls',
    displayName: 'API calls',
    meterKey: 'api_calls',
    model: {
      type: 'graduated',
      tiers: [
        { upTo: '100000', unitPrice: '0' },
        { upTo: null, unitPrice: '0.0005' },
      ],
    },
  },
];

function fullPeriod(prices: Price[], usage: Record<string, string>): RatingSegment {
  return {
    planVersionId: 'v1',
    planLabel: 'Starter v1',
    prices,
    start: periodStart,
    end: periodEnd,
    fraction: new Dec(1),
    usage,
  };
}

const base = {
  currency: 'USD' as const,
  periodStart,
  periodEnd,
  credits: [],
  adjustments: [],
  taxRateBps: 0,
};

describe('computeInvoice', () => {
  it('rates a simple full period', () => {
    const inv = computeInvoice({ ...base, segments: [fullPeriod(starter, { api_calls: '25000' })] });
    expect(inv.lines.map((l) => [l.kind, l.amountMinor])).toEqual([
      ['recurring', 4900],
      ['usage', 1500],
    ]);
    expect(inv.subtotalMinor).toBe(6400);
    expect(inv.totalMinor).toBe(6400);
  });

  it('prorates a mid-period upgrade across both plans', () => {
    const segments = segmentsForPeriod(
      [
        { startsAt: d('2026-03-01T00:00:00Z'), endsAt: d('2026-04-16T00:00:00Z'), value: starter },
        { startsAt: d('2026-04-16T00:00:00Z'), endsAt: null, value: pro },
      ],
      { start: periodStart, end: periodEnd },
    ).map((s, i) => ({
      planVersionId: `v${i}`,
      planLabel: i === 0 ? 'Starter' : 'Pro',
      prices: s.value,
      start: s.start,
      end: s.end,
      fraction: s.fraction,
      usage: { api_calls: i === 0 ? '8000' : '60000' },
    }));
    const inv = computeInvoice({ ...base, segments });
    // starter: 24.50 platform + (8000 - 5000 included) * 0.001 = 3.00
    // pro: 99.50 platform + 60000 - 50000 free * 0.0005 = 5.00
    expect(inv.lines.map((l) => l.amountMinor)).toEqual([2450, 300, 9950, 0, 500]);
    expect(inv.ratedMinor).toBe(13200);
    expect(inv.lines[0]!.description).toContain('prorated 50%');
  });

  it('applies soonest-expiring credits first, never beyond the subtotal, then taxes the remainder', () => {
    const inv = computeInvoice({
      ...base,
      taxRateBps: 1300,
      segments: [fullPeriod(starter, { api_calls: '0' })],
      credits: [
        { id: 'never', remainingMinor: 10_000, effectiveAt: d('2026-01-01'), expiresAt: null },
        { id: 'soon', remainingMinor: 1_000, effectiveAt: d('2026-02-01'), expiresAt: d('2026-04-20') },
        { id: 'expired', remainingMinor: 5_000, effectiveAt: d('2026-01-01'), expiresAt: d('2026-03-31') },
        { id: 'future', remainingMinor: 5_000, effectiveAt: d('2026-05-02'), expiresAt: null },
      ],
    });
    expect(inv.creditApplications).toEqual([
      { grantId: 'soon', amountMinor: 1000 },
      { grantId: 'never', amountMinor: 3900 },
    ]);
    expect(inv.taxMinor).toBe(0);
    expect(inv.totalMinor).toBe(0);
  });

  it('computes tax with half-even rounding on the post-credit amount', () => {
    const inv = computeInvoice({
      ...base,
      taxRateBps: 1300,
      segments: [
        fullPeriod([{ key: 'f', displayName: 'Fee', model: { type: 'flat', amount: '10.50' } }], {}),
      ],
    });
    // 1050 * 13% = 136.5 -> 136 (half to even)
    expect(inv.taxMinor).toBe(136);
    expect(inv.totalMinor).toBe(1186);
  });

  it('includes correction adjustments and carries a negative balance forward as credit', () => {
    const inv = computeInvoice({
      ...base,
      segments: [fullPeriod([{ key: 'f', displayName: 'Fee', model: { type: 'flat', amount: '5' } }], {})],
      adjustments: [{ sourceInvoiceId: 'inv_1', description: 'Usage correction', amountMinor: -800 }],
    });
    expect(inv.subtotalMinor).toBe(-300);
    expect(inv.totalMinor).toBe(0);
    expect(inv.carryForwardCreditMinor).toBe(300);
    expect(inv.lines.at(-1)).toMatchObject({ kind: 'adjustment', sourceInvoiceId: 'inv_1' });
  });

  it('validates inputs', () => {
    expect(() => computeInvoice({ ...base, periodEnd: periodStart, segments: [] })).toThrow(RangeError);
    expect(() => computeInvoice({ ...base, taxRateBps: 1.5, segments: [] })).toThrow(RangeError);
  });

  it('lists the meters a set of segments needs', () => {
    expect(metersNeeded([{ prices: starter }, { prices: pro }])).toEqual(['api_calls']);
  });

  it('property: the invoice always adds up and credits never exceed what is owed', () => {
    fc.assert(
      fc.property(
        fc.nat(5_000_000),
        fc.array(fc.nat(20_000), { maxLength: 4 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: -50_000, max: 50_000 }),
        (usage, credits, bps, adjustment) => {
          const inv = computeInvoice({
            ...base,
            taxRateBps: bps,
            segments: [fullPeriod(pro, { api_calls: String(usage) })],
            credits: credits.map((c, i) => ({
              id: `g${i}`,
              remainingMinor: c,
              effectiveAt: periodStart,
              expiresAt: null,
            })),
            adjustments: [{ sourceInvoiceId: 'x', description: 'adj', amountMinor: adjustment }],
          });
          const lineSum = inv.lines.reduce((s, l) => s + l.amountMinor, 0);
          const credited = inv.creditApplications.reduce((s, c) => s + c.amountMinor, 0);
          return (
            lineSum === inv.subtotalMinor &&
            credited === inv.creditsMinor &&
            inv.creditsMinor <= Math.max(0, inv.subtotalMinor) &&
            inv.totalMinor === Math.max(0, inv.subtotalMinor) - inv.creditsMinor + inv.taxMinor &&
            inv.totalMinor >= 0
          );
        },
      ),
    );
  });

  it('property: two half-period segments on the same plan bill the same as one full period (± rounding)', () => {
    fc.assert(
      fc.property(fc.nat(1_000_000), fc.nat(1_000_000), (a, b) => {
        const mid = d('2026-04-16T00:00:00Z');
        const half = new Dec('0.5');
        const split = computeInvoice({
          ...base,
          segments: [
            { ...fullPeriod(pro, { api_calls: String(a) }), end: mid, fraction: half },
            { ...fullPeriod(pro, { api_calls: String(b) }), start: mid, fraction: half },
          ],
        });
        const whole = computeInvoice({ ...base, segments: [fullPeriod(pro, { api_calls: String(a + b) })] });
        // Allowances are prorated per segment, so splitting can only cost the same or more,
        // and is identical when usage is spread evenly.
        if (a === b) expect(Math.abs(split.ratedMinor - whole.ratedMinor)).toBeLessThanOrEqual(2);
        return split.ratedMinor + 2 >= whole.ratedMinor;
      }),
    );
  });
});
