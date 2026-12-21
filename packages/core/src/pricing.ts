import { z } from 'zod';
import { Dec, dec, type Numeric } from './money.js';

const decimalString = z
  .string()
  .regex(/^\d+(\.\d+)?$/, 'must be a non-negative decimal string like "12.50"')
  .refine((s) => s.length <= 40, 'too many digits');

const positiveDecimalString = decimalString.refine((s) => new Dec(s).gt(0), 'must be greater than zero');

export const TierSchema = z.object({
  /** Inclusive upper bound of the tier, or null for the final unbounded tier. */
  upTo: positiveDecimalString.nullable(),
  unitPrice: decimalString,
  flatFee: decimalString.optional(),
});
export type Tier = z.infer<typeof TierSchema>;

const tiersSchema = z
  .array(TierSchema)
  .min(1)
  .max(25)
  .superRefine((tiers, ctx) => {
    tiers.forEach((tier, i) => {
      const isLast = i === tiers.length - 1;
      if (isLast && tier.upTo !== null) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'upTo'],
          message: 'last tier must be unbounded (upTo: null)',
        });
      }
      if (!isLast && tier.upTo === null) {
        ctx.addIssue({ code: 'custom', path: [i, 'upTo'], message: 'only the last tier may be unbounded' });
      }
      const prev = tiers[i - 1];
      if (prev?.upTo != null && tier.upTo != null && new Dec(tier.upTo).lte(prev.upTo)) {
        ctx.addIssue({
          code: 'custom',
          path: [i, 'upTo'],
          message: 'tier bounds must be strictly increasing',
        });
      }
    });
  });

export const PriceModelSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('flat'), amount: decimalString }),
  z.object({
    type: z.literal('per_unit'),
    unitPrice: decimalString,
    includedUnits: decimalString.optional(),
  }),
  z.object({ type: z.literal('graduated'), tiers: tiersSchema }),
  z.object({ type: z.literal('volume'), tiers: tiersSchema }),
  z.object({
    type: z.literal('package'),
    packageSize: positiveDecimalString,
    packagePrice: decimalString,
    includedUnits: decimalString.optional(),
  }),
]);
export type PriceModel = z.infer<typeof PriceModelSchema>;

export const PriceSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, 'lower_snake_case key'),
    displayName: z.string().min(1).max(120),
    meterKey: z.string().min(1).max(63).optional(),
    model: PriceModelSchema,
  })
  .superRefine((price, ctx) => {
    if (price.model.type === 'flat' && price.meterKey) {
      ctx.addIssue({ code: 'custom', path: ['meterKey'], message: 'flat prices are not metered' });
    }
    if (price.model.type !== 'flat' && !price.meterKey) {
      ctx.addIssue({ code: 'custom', path: ['meterKey'], message: 'usage prices need a meterKey' });
    }
  });
export type Price = z.infer<typeof PriceSchema>;

export const PriceListSchema = z
  .array(PriceSchema)
  .min(1)
  .max(50)
  .superRefine((prices, ctx) => {
    const seen = new Set<string>();
    prices.forEach((p, i) => {
      if (seen.has(p.key))
        ctx.addIssue({ code: 'custom', path: [i, 'key'], message: `duplicate price key ${p.key}` });
      seen.add(p.key);
    });
  });

/** One priced component of a charge, in major currency units (not yet rounded). */
export interface Charge {
  description: string;
  quantity: Dec;
  unitPrice: Dec | null;
  amount: Dec;
  tier?: number;
}

/**
 * Rate a quantity against a usage price model.
 *
 * `fraction` (0 < f <= 1) is the share of the billing period the price was in effect for. When a
 * subscription changes plan mid-period, allowances scale with it: included units, tier bounds and
 * tier flat fees are multiplied by the fraction, so a customer cannot reset their free tier by
 * switching plans, and two half-period segments price the same as one full period with half usage.
 */
export function rateUsage(
  model: Exclude<PriceModel, { type: 'flat' }>,
  quantityIn: Numeric,
  fractionIn: Numeric = 1,
): Charge[] {
  const quantity = dec(quantityIn);
  const fraction = dec(fractionIn);
  if (quantity.isNegative()) throw new RangeError('usage quantity cannot be negative');
  if (fraction.lte(0) || fraction.gt(1)) throw new RangeError('fraction must be in (0, 1]');

  switch (model.type) {
    case 'per_unit': {
      const included = dec(model.includedUnits ?? 0).times(fraction);
      const billable = Dec.max(0, quantity.minus(included));
      const unitPrice = dec(model.unitPrice);
      return [{ description: 'usage', quantity: billable, unitPrice, amount: billable.times(unitPrice) }];
    }
    case 'package': {
      const included = dec(model.includedUnits ?? 0).times(fraction);
      const billable = Dec.max(0, quantity.minus(included));
      const packages = billable.div(model.packageSize).ceil();
      const price = dec(model.packagePrice);
      return [
        {
          description: `${packages.toString()} × package of ${model.packageSize}`,
          quantity: packages,
          unitPrice: price,
          amount: packages.times(price),
        },
      ];
    }
    case 'graduated':
      return rateGraduated(model.tiers, quantity, fraction);
    case 'volume':
      return rateVolume(model.tiers, quantity, fraction);
  }
}

function scaledBound(tier: Tier, fraction: Dec): Dec | null {
  return tier.upTo === null ? null : dec(tier.upTo).times(fraction);
}

function rateGraduated(tiers: Tier[], quantity: Dec, fraction: Dec): Charge[] {
  if (quantity.isZero()) return [{ description: 'usage', quantity, unitPrice: null, amount: new Dec(0) }];
  const charges: Charge[] = [];
  let lower = new Dec(0);
  for (const [i, tier] of tiers.entries()) {
    if (quantity.lte(lower)) break;
    const upper = scaledBound(tier, fraction);
    const inTier = (upper === null ? quantity : Dec.min(quantity, upper)).minus(lower);
    const unitPrice = dec(tier.unitPrice);
    const flatFee = dec(tier.flatFee ?? 0).times(fraction);
    charges.push({
      description: `tier ${i + 1} (${fmt(lower)}–${upper === null ? '∞' : fmt(upper)})`,
      quantity: inTier,
      unitPrice,
      amount: inTier.times(unitPrice).plus(flatFee),
      tier: i + 1,
    });
    if (upper === null) break;
    lower = upper;
  }
  return charges;
}

function rateVolume(tiers: Tier[], quantity: Dec, fraction: Dec): Charge[] {
  if (quantity.isZero()) return [{ description: 'usage', quantity, unitPrice: null, amount: new Dec(0) }];
  const index = tiers.findIndex((t) => {
    const upper = scaledBound(t, fraction);
    return upper === null || quantity.lte(upper);
  });
  const tier = tiers[index];
  /* c8 ignore next */
  if (!tier) throw new Error('unreachable: schema guarantees an unbounded last tier');
  const unitPrice = dec(tier.unitPrice);
  return [
    {
      description: `all units at tier ${index + 1}`,
      quantity,
      unitPrice,
      amount: quantity.times(unitPrice).plus(dec(tier.flatFee ?? 0).times(fraction)),
      tier: index + 1,
    },
  ];
}

function fmt(d: Dec): string {
  return d.toDecimalPlaces(4).toString();
}
