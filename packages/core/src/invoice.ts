import { applyBps, Dec, toMinor, type Currency } from './money.js';
import { rateUsage, type Price } from './pricing.js';

export type LineKind = 'recurring' | 'usage' | 'adjustment';

export interface InvoiceLine {
  kind: LineKind;
  priceKey: string | null;
  meterKey: string | null;
  description: string;
  /** Decimal string; for usage lines this is the billable quantity after allowances. */
  quantity: string;
  unitPrice: string | null;
  amountMinor: number;
  periodStart: string;
  periodEnd: string;
  tier?: number;
  sourceInvoiceId?: string;
}

export interface RatingSegment {
  planVersionId: string;
  planLabel: string;
  prices: Price[];
  start: Date;
  end: Date;
  /** Share of the billing period covered by this segment, in (0, 1]. */
  fraction: Dec;
  /** Aggregated usage per meter key within [start, end). */
  usage: Record<string, string>;
}

export interface CreditGrantInput {
  id: string;
  remainingMinor: number;
  effectiveAt: Date;
  expiresAt: Date | null;
}

export interface AdjustmentInput {
  sourceInvoiceId: string;
  description: string;
  amountMinor: number;
}

export interface InvoiceInput {
  currency: Currency;
  periodStart: Date;
  periodEnd: Date;
  segments: RatingSegment[];
  credits: CreditGrantInput[];
  adjustments: AdjustmentInput[];
  taxRateBps: number;
}

export interface CreditApplication {
  grantId: string;
  amountMinor: number;
}

export interface ComputedInvoice {
  currency: Currency;
  periodStart: string;
  periodEnd: string;
  lines: InvoiceLine[];
  /** Recurring + usage charges only: what "this period" costs, used later to compute corrections. */
  ratedMinor: number;
  adjustmentsMinor: number;
  subtotalMinor: number;
  creditApplications: CreditApplication[];
  creditsMinor: number;
  taxMinor: number;
  totalMinor: number;
  /** When corrections push the subtotal below zero, the excess becomes a new prepaid credit. */
  carryForwardCreditMinor: number;
  rated: { planVersionId: string; start: string; end: string; usage: Record<string, string> }[];
}

/** Rate all segments of a period into invoice lines. Pure and deterministic. */
export function rateSegments(currency: Currency, segments: RatingSegment[]): InvoiceLine[] {
  const lines: InvoiceLine[] = [];
  for (const seg of segments) {
    const periodStart = seg.start.toISOString();
    const periodEnd = seg.end.toISOString();
    const prorated = !seg.fraction.eq(1);
    const suffix = prorated
      ? ` · ${seg.planLabel}, prorated ${seg.fraction.times(100).toDecimalPlaces(2).toString()}%`
      : '';
    for (const price of seg.prices) {
      if (price.model.type === 'flat') {
        lines.push({
          kind: 'recurring',
          priceKey: price.key,
          meterKey: null,
          description: `${price.displayName}${suffix}`,
          quantity: seg.fraction.toDecimalPlaces(6).toString(),
          unitPrice: price.model.amount,
          amountMinor: toMinor(new Dec(price.model.amount).times(seg.fraction), currency),
          periodStart,
          periodEnd,
        });
        continue;
      }
      const meterKey = price.meterKey!;
      const quantity = seg.usage[meterKey] ?? '0';
      for (const charge of rateUsage(price.model, quantity, seg.fraction)) {
        lines.push({
          kind: 'usage',
          priceKey: price.key,
          meterKey,
          description: `${price.displayName} — ${charge.description}${suffix}`,
          quantity: charge.quantity.toString(),
          unitPrice: charge.unitPrice?.toString() ?? null,
          amountMinor: toMinor(charge.amount, currency),
          periodStart,
          periodEnd,
          ...(charge.tier ? { tier: charge.tier } : {}),
        });
      }
    }
  }
  return lines;
}

/**
 * Order in which prepaid credits are consumed: soonest-expiring first (so customers never lose
 * credit they could have used), then oldest grant, then id for determinism.
 */
export function creditOrder(a: CreditGrantInput, b: CreditGrantInput): number {
  const ea = a.expiresAt?.getTime() ?? Infinity;
  const eb = b.expiresAt?.getTime() ?? Infinity;
  if (ea !== eb) return ea < eb ? -1 : 1;
  const fa = a.effectiveAt.getTime();
  const fb = b.effectiveAt.getTime();
  if (fa !== fb) return fa - fb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** A grant can pay for a period if it was effective before the period ended and had not expired before it began. */
export function isGrantUsable(grant: CreditGrantInput, periodStart: Date, periodEnd: Date): boolean {
  return (
    grant.remainingMinor > 0 &&
    grant.effectiveAt < periodEnd &&
    (grant.expiresAt === null || grant.expiresAt > periodStart)
  );
}

export function computeInvoice(input: InvoiceInput): ComputedInvoice {
  if (input.periodEnd <= input.periodStart) throw new RangeError('period end must be after start');
  if (!Number.isInteger(input.taxRateBps) || input.taxRateBps < 0 || input.taxRateBps > 10_000) {
    throw new RangeError('taxRateBps must be an integer in [0, 10000]');
  }
  const lines = rateSegments(input.currency, input.segments);
  const ratedMinor = lines.reduce((s, l) => s + l.amountMinor, 0);

  for (const adj of input.adjustments) {
    if (adj.amountMinor === 0) continue;
    lines.push({
      kind: 'adjustment',
      priceKey: null,
      meterKey: null,
      description: adj.description,
      quantity: '1',
      unitPrice: null,
      amountMinor: adj.amountMinor,
      periodStart: input.periodStart.toISOString(),
      periodEnd: input.periodEnd.toISOString(),
      sourceInvoiceId: adj.sourceInvoiceId,
    });
  }
  const adjustmentsMinor = input.adjustments.reduce((s, a) => s + a.amountMinor, 0);
  const subtotalMinor = ratedMinor + adjustmentsMinor;

  let payable = Math.max(0, subtotalMinor);
  const creditApplications: CreditApplication[] = [];
  const usable = input.credits
    .filter((g) => isGrantUsable(g, input.periodStart, input.periodEnd))
    .sort(creditOrder);
  for (const grant of usable) {
    if (payable === 0) break;
    const amount = Math.min(payable, grant.remainingMinor);
    creditApplications.push({ grantId: grant.id, amountMinor: amount });
    payable -= amount;
  }
  const creditsMinor = creditApplications.reduce((s, c) => s + c.amountMinor, 0);
  const taxMinor = applyBps(payable, input.taxRateBps);

  return {
    currency: input.currency,
    periodStart: input.periodStart.toISOString(),
    periodEnd: input.periodEnd.toISOString(),
    lines,
    ratedMinor,
    adjustmentsMinor,
    subtotalMinor,
    creditApplications,
    creditsMinor,
    taxMinor,
    totalMinor: payable + taxMinor,
    carryForwardCreditMinor: subtotalMinor < 0 ? -subtotalMinor : 0,
    rated: input.segments.map((s) => ({
      planVersionId: s.planVersionId,
      start: s.start.toISOString(),
      end: s.end.toISOString(),
      usage: s.usage,
    })),
  };
}

/** Meter keys a set of segments needs usage for. */
export function metersNeeded(segments: Pick<RatingSegment, 'prices'>[]): string[] {
  const keys = new Set<string>();
  for (const s of segments) for (const p of s.prices) if (p.meterKey) keys.add(p.meterKey);
  return [...keys].sort();
}
