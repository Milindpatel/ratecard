import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { Dec, PriceListSchema, PriceSchema, rateUsage, toMinor, type PriceModel } from '../src/index.js';

const total = (charges: { amount: InstanceType<typeof Dec> }[]) =>
  charges.reduce((s, c) => s.plus(c.amount), new Dec(0)).toString();

const graduated: Extract<PriceModel, { type: 'graduated' }> = {
  type: 'graduated',
  tiers: [
    { upTo: '1000', unitPrice: '0' },
    { upTo: '10000', unitPrice: '0.002' },
    { upTo: null, unitPrice: '0.001', flatFee: '5' },
  ],
};

describe('rateUsage', () => {
  it('per_unit subtracts included units', () => {
    expect(total(rateUsage({ type: 'per_unit', unitPrice: '0.25', includedUnits: '100' }, 140))).toBe('10');
    expect(total(rateUsage({ type: 'per_unit', unitPrice: '0.25', includedUnits: '100' }, 40))).toBe('0');
  });

  it('per_unit handles sub-cent unit prices exactly', () => {
    const charges = rateUsage({ type: 'per_unit', unitPrice: '0.0000025' }, 1_234_567);
    expect(total(charges)).toBe('3.0864175');
    expect(toMinor(charges[0]!.amount, 'USD')).toBe(309);
  });

  it('graduated charges each tier at its own price and adds tier flat fees once touched', () => {
    const charges = rateUsage(graduated, 12_000);
    expect(charges.map((c) => c.quantity.toString())).toEqual(['1000', '9000', '2000']);
    // 0 + 9000*0.002 + (2000*0.001 + 5)
    expect(total(charges)).toBe('25');
  });

  it('graduated stops at the tier the quantity lands in', () => {
    const charges = rateUsage(graduated, 1000);
    expect(charges).toHaveLength(1);
    expect(total(charges)).toBe('0');
  });

  it('volume prices all units at the tier the total lands in', () => {
    const model: PriceModel = { type: 'volume', tiers: graduated.tiers };
    expect(total(rateUsage(model, 10_000))).toBe('20');
    expect(total(rateUsage(model, 10_001))).toBe('15.001'); // volume discount cliff
    expect(total(rateUsage(model, 0))).toBe('0');
  });

  it('package rounds up to whole packages after the allowance', () => {
    const model: PriceModel = {
      type: 'package',
      packageSize: '1000',
      packagePrice: '3',
      includedUnits: '500',
    };
    expect(total(rateUsage(model, 500))).toBe('0');
    expect(total(rateUsage(model, 501))).toBe('3');
    expect(total(rateUsage(model, 2500))).toBe('6');
  });

  it('scales allowances and tier bounds by the active fraction of the period', () => {
    const half = rateUsage(graduated, 6000, '0.5');
    // tiers become 0-500 free, 500-5000 @0.002, >5000 @0.001 + 2.5 flat
    expect(total(half)).toBe('12.5');
    expect(total(rateUsage({ type: 'per_unit', unitPrice: '1', includedUnits: '10' }, 10, '0.5'))).toBe('5');
  });

  it('rejects negative quantities and out-of-range fractions', () => {
    expect(() => rateUsage(graduated, -1)).toThrow(RangeError);
    expect(() => rateUsage(graduated, 1, 0)).toThrow(RangeError);
    expect(() => rateUsage(graduated, 1, '1.01')).toThrow(RangeError);
  });

  it('property: graduated cost is monotonic non-decreasing in quantity', () => {
    fc.assert(
      fc.property(fc.nat(50_000), fc.nat(50_000), (a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        return new Dec(total(rateUsage(graduated, lo))).lte(total(rateUsage(graduated, hi)));
      }),
    );
  });

  it('property: graduated is never more expensive than pricing everything at the top tier price', () => {
    const flatTop: PriceModel = { type: 'per_unit', unitPrice: '0.002' };
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), (q) => {
        // the graduated model's dearest unit price is 0.002 and its only flat fee is 5
        return new Dec(total(rateUsage(graduated, q))).lte(new Dec(total(rateUsage(flatTop, q))).plus(5));
      }),
    );
  });

  it('property: graduated tier quantities sum to the billed quantity', () => {
    fc.assert(
      fc.property(fc.nat(100_000), fc.double({ min: 0.01, max: 1, noNaN: true }), (q, f) => {
        const charges = rateUsage(graduated, q, f.toFixed(6));
        return charges.reduce((s, c) => s.plus(c.quantity), new Dec(0)).eq(q);
      }),
    );
  });
});

describe('price schemas', () => {
  it('accepts a well-formed tiered price', () => {
    expect(
      PriceSchema.safeParse({ key: 'api_calls', displayName: 'API calls', meterKey: 'api', model: graduated })
        .success,
    ).toBe(true);
  });

  it('rejects unsorted or unbounded-in-the-middle tiers', () => {
    const bad = PriceSchema.safeParse({
      key: 'x',
      displayName: 'x',
      meterKey: 'm',
      model: {
        type: 'graduated',
        tiers: [
          { upTo: '100', unitPrice: '1' },
          { upTo: '50', unitPrice: '1' },
          { upTo: '10', unitPrice: '1' },
        ],
      },
    });
    expect(bad.success).toBe(false);
    const messages = bad.error!.issues.map((i) => i.message);
    expect(messages).toContain('tier bounds must be strictly increasing');
    expect(messages).toContain('last tier must be unbounded (upTo: null)');
  });

  it('requires meters on usage prices and forbids them on flat prices', () => {
    expect(
      PriceSchema.safeParse({ key: 'a', displayName: 'a', model: { type: 'per_unit', unitPrice: '1' } })
        .success,
    ).toBe(false);
    expect(
      PriceSchema.safeParse({
        key: 'a',
        displayName: 'a',
        meterKey: 'm',
        model: { type: 'flat', amount: '1' },
      }).success,
    ).toBe(false);
  });

  it('rejects duplicate price keys and malformed decimals', () => {
    const p = { key: 'a', displayName: 'a', model: { type: 'flat', amount: '1' } };
    expect(PriceListSchema.safeParse([p, p]).success).toBe(false);
    expect(PriceSchema.safeParse({ ...p, model: { type: 'flat', amount: '-1' } }).success).toBe(false);
    expect(PriceSchema.safeParse({ ...p, model: { type: 'flat', amount: '1e3' } }).success).toBe(false);
  });
});
