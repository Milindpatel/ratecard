import {
  computeInvoice,
  coverage,
  metersNeeded,
  periodAt,
  rateSegments,
  segmentsForPeriod,
  type AdjustmentInput,
  type ComputedInvoice,
  type CreditGrantInput,
  type Currency,
  type RatingSegment,
} from '@ratecard/core';
import type { Clock } from '../clock.js';
import { withTx, type Db, type Queryable, type Tx } from '../db.js';
import { notFound } from '../errors.js';
import {
  getCustomer,
  metersByKey,
  toPlanVersion,
  type Customer,
  type PlanVersion,
  type PlanVersionRow,
} from './catalog.js';
import { loadPhases, loadSubscriptionRow, type SubscriptionRow } from './subscriptions.js';
import { aggregateUsage } from './usage.js';

export interface BillingContext {
  clock: Clock;
  lateWindowDays: number;
}

const INTERVAL_MAX_MS = { month: 31 * 86_400_000, year: 366 * 86_400_000 } as const;

async function buildSegments(
  db: Queryable,
  customerId: string,
  parts: { plan: PlanVersion; start: Date; end: Date; periodStart: Date; periodEnd: Date }[],
): Promise<RatingSegment[]> {
  const meters = await metersByKey(db, metersNeeded(parts.map((p) => ({ prices: p.plan.prices }))));
  const segments: RatingSegment[] = [];
  for (const part of parts) {
    const usage: Record<string, string> = {};
    for (const key of metersNeeded([{ prices: part.plan.prices }])) {
      const meter = meters.get(key);
      if (!meter) throw new Error(`plan ${part.plan.planKey} references missing meter ${key}`);
      usage[key] = await aggregateUsage(db, customerId, meter, part.start, part.end);
    }
    segments.push({
      planVersionId: part.plan.id,
      planLabel: `${part.plan.planKey} v${part.plan.version}`,
      prices: part.plan.prices,
      start: part.start,
      end: part.end,
      fraction: coverage(part, { start: part.periodStart, end: part.periodEnd }),
      usage,
    });
  }
  return segments;
}

interface InvoiceRow {
  id: string;
  number: string;
  period_start: Date;
  period_end: Date;
  rated_minor: number;
  rated: { planVersionId: string; start: string; end: string }[];
  adjusted_minor: number;
}

export interface Correction extends AdjustmentInput {
  newRatedMinor: number;
}

/**
 * Finalized invoices are immutable. When usage arrives late for a period that was already billed,
 * we re-rate that period with exactly the plan versions it was billed under and carry the
 * difference onto the next invoice as an adjustment line. Recomputing (rather than tracking "new"
 * events) makes this idempotent and immune to ingest/finalize races.
 */
export async function pendingCorrections(
  db: Queryable,
  sub: SubscriptionRow,
  beforePeriodStart: Date,
  now: Date,
  lateWindowDays: number,
): Promise<Correction[]> {
  const horizon = new Date(
    now.getTime() - lateWindowDays * 86_400_000 - INTERVAL_MAX_MS[sub.billing_interval],
  );
  const { rows } = await db.query<InvoiceRow>(
    `select i.id, i.number, i.period_start, i.period_end, i.rated_minor, i.rated,
            coalesce((select sum(delta_minor) from invoice_adjustments a where a.source_invoice_id = i.id), 0)::bigint as adjusted_minor
       from invoices i
      where i.subscription_id = $1 and i.period_start < $2 and i.period_end > $3
      order by i.period_start`,
    [sub.id, beforePeriodStart, horizon],
  );
  if (rows.length === 0) return [];
  const versionIds = [...new Set(rows.flatMap((r) => r.rated.map((s) => s.planVersionId)))];
  const versions = await db.query<PlanVersionRow>('select * from plan_versions where id = any($1::uuid[])', [
    versionIds,
  ]);
  const planById = new Map(versions.rows.map((v) => [v.id, toPlanVersion(v)]));
  const customer = await getCustomer(db, sub.customer_id);

  const corrections: Correction[] = [];
  for (const inv of rows) {
    const segments = await buildSegments(
      db,
      sub.customer_id,
      inv.rated.map((s) => ({
        plan: planById.get(s.planVersionId)!,
        start: new Date(s.start),
        end: new Date(s.end),
        periodStart: inv.period_start,
        periodEnd: inv.period_end,
      })),
    );
    const newRatedMinor = rateSegments(customer.currency, segments).reduce((s, l) => s + l.amountMinor, 0);
    const delta = newRatedMinor - (inv.rated_minor + inv.adjusted_minor);
    if (delta !== 0) {
      corrections.push({
        sourceInvoiceId: inv.id,
        description: `Late usage correction for ${inv.number} (${inv.period_start.toISOString().slice(0, 10)} – ${inv.period_end
          .toISOString()
          .slice(0, 10)})`,
        amountMinor: delta,
        newRatedMinor,
      });
    }
  }
  return corrections;
}

async function creditGrants(
  db: Queryable,
  customerId: string,
  currency: Currency,
  lock: boolean,
): Promise<CreditGrantInput[]> {
  const { rows } = await db.query<{
    id: string;
    remaining_minor: number;
    effective_at: Date;
    expires_at: Date | null;
  }>(
    `select id, remaining_minor, effective_at, expires_at from credit_grants
      where customer_id = $1 and currency = $2 and remaining_minor > 0
      order by id${lock ? ' for update' : ''}`,
    [customerId, currency],
  );
  return rows.map((r) => ({
    id: r.id,
    remainingMinor: r.remaining_minor,
    effectiveAt: r.effective_at,
    expiresAt: r.expires_at,
  }));
}

export interface InvoiceComputation {
  customer: Customer;
  computed: ComputedInvoice;
  corrections: Correction[];
}

async function computeCurrentPeriod(
  db: Queryable,
  sub: SubscriptionRow,
  ctx: BillingContext,
  lock: boolean,
): Promise<InvoiceComputation> {
  const now = ctx.clock.now();
  const customer = await getCustomer(db, sub.customer_id);
  const phases = await loadPhases(db, sub.id);
  const period = { start: sub.current_period_start, end: sub.current_period_end };
  const parts = segmentsForPeriod(
    phases.map((p) => ({ startsAt: p.starts_at, endsAt: p.ends_at, value: p.plan })),
    period,
  ).map((s) => ({
    plan: s.value,
    start: s.start,
    end: s.end,
    periodStart: period.start,
    periodEnd: period.end,
  }));
  const segments = await buildSegments(db, sub.customer_id, parts);
  const corrections = await pendingCorrections(db, sub, period.start, now, ctx.lateWindowDays);
  const computed = computeInvoice({
    currency: customer.currency,
    periodStart: period.start,
    periodEnd: period.end,
    segments,
    credits: await creditGrants(db, customer.id, customer.currency, lock),
    adjustments: corrections,
    taxRateBps: customer.taxRateBps,
  });
  return { customer, computed, corrections };
}

/** Live draft of the current period's invoice: usage to date, pending corrections and credits. Writes nothing. */
export async function previewInvoice(db: Queryable, subscriptionId: string, ctx: BillingContext) {
  const sub = await loadSubscriptionRow(db, subscriptionId);
  const { computed, customer } = await computeCurrentPeriod(db, sub, ctx, false);
  return {
    status: 'draft' as const,
    subscriptionId,
    customerId: customer.id,
    asOf: ctx.clock.now().toISOString(),
    ...computed,
  };
}

async function nextInvoiceNumber(tx: Tx, year: number): Promise<string> {
  const { rows } = await tx.query<{ value: number }>(
    `insert into invoice_counters (year, next_value) values ($1, 2)
     on conflict (year) do update set next_value = invoice_counters.next_value + 1
     returning next_value - 1 as value`,
    [year],
  );
  return `INV-${year}-${String(rows[0]!.value).padStart(6, '0')}`;
}

export type FinalizeOutcome =
  | { status: 'finalized'; invoiceId: string; number: string; nextPeriodDue: boolean }
  | { status: 'skipped'; reason: string };

export class NotDueError extends Error {
  constructor(readonly dueAt: Date) {
    super(`period not due until ${dueAt.toISOString()}`);
  }
}

/**
 * Close a subscription's billing period: rate it, apply corrections and credits, number the
 * invoice and advance (or end) the subscription — all in one transaction holding the
 * subscription's row lock. Idempotent: a retried or duplicated job finds the period already
 * advanced and becomes a no-op.
 */
export async function finalizePeriod(
  db: Db,
  subscriptionId: string,
  periodStartIso: string,
  ctx: BillingContext,
): Promise<FinalizeOutcome> {
  return withTx(db, async (tx) => {
    const now = ctx.clock.now();
    let sub: SubscriptionRow;
    try {
      sub = await loadSubscriptionRow(tx, subscriptionId, true);
    } catch {
      return { status: 'skipped', reason: 'subscription not found' };
    }
    if (sub.status !== 'active') return { status: 'skipped', reason: 'subscription is canceled' };
    if (sub.current_period_start.toISOString() !== periodStartIso) {
      return { status: 'skipped', reason: 'period already finalized' };
    }
    if (sub.current_period_end > now) throw new NotDueError(sub.current_period_end);

    const { computed, customer, corrections } = await computeCurrentPeriod(tx, sub, ctx, true);
    const number = await nextInvoiceNumber(tx, now.getUTCFullYear());
    const { rows } = await tx.query<{ id: string }>(
      `insert into invoices (number, subscription_id, customer_id, period_start, period_end, currency, rated_minor,
                             adjustments_minor, subtotal_minor, credits_minor, tax_minor, total_minor, tax_rate_bps,
                             lines, rated, finalized_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) returning id`,
      [
        number,
        sub.id,
        customer.id,
        sub.current_period_start,
        sub.current_period_end,
        customer.currency,
        computed.ratedMinor,
        computed.adjustmentsMinor,
        computed.subtotalMinor,
        computed.creditsMinor,
        computed.taxMinor,
        computed.totalMinor,
        customer.taxRateBps,
        JSON.stringify(computed.lines),
        JSON.stringify(computed.rated),
        now,
      ],
    );
    const invoiceId = rows[0]!.id;

    for (const app of computed.creditApplications) {
      const res = await tx.query(
        'update credit_grants set remaining_minor = remaining_minor - $2 where id = $1 and remaining_minor >= $2',
        [app.grantId, app.amountMinor],
      );
      if (res.rowCount !== 1) throw new Error(`credit grant ${app.grantId} changed concurrently`);
      await tx.query(
        'insert into credit_applications (invoice_id, grant_id, amount_minor) values ($1, $2, $3)',
        [invoiceId, app.grantId, app.amountMinor],
      );
    }
    if (computed.carryForwardCreditMinor > 0) {
      await tx.query(
        `insert into credit_grants (customer_id, currency, amount_minor, remaining_minor, effective_at, reason, source_invoice_id)
         values ($1, $2, $3, $3, $4, $5, $6)`,
        [
          customer.id,
          customer.currency,
          computed.carryForwardCreditMinor,
          now,
          `Credit balance carried forward from ${number}`,
          invoiceId,
        ],
      );
    }
    for (const c of corrections) {
      await tx.query(
        'insert into invoice_adjustments (source_invoice_id, target_invoice_id, delta_minor, created_at) values ($1, $2, $3, $4)',
        [c.sourceInvoiceId, invoiceId, c.amountMinor, now],
      );
    }

    let nextPeriodDue = false;
    if (sub.cancel_at_period_end) {
      await tx.query(`update subscriptions set status = 'canceled', canceled_at = $2 where id = $1`, [
        sub.id,
        sub.current_period_end,
      ]);
      await tx.query(
        'update subscription_phases set ends_at = $2 where subscription_id = $1 and (ends_at is null or ends_at > $2)',
        [sub.id, sub.current_period_end],
      );
    } else {
      const next = periodAt(sub.anchor_at, sub.billing_interval, sub.period_index + 1);
      await tx.query(
        `update subscriptions set period_index = $2, current_period_start = $3, current_period_end = $4 where id = $1`,
        [sub.id, next.index, next.start, next.end],
      );
      nextPeriodDue = next.end <= now;
    }
    return { status: 'finalized', invoiceId, number, nextPeriodDue };
  });
}

export interface InvoiceSummary {
  id: string;
  number: string;
  subscriptionId: string;
  customerId: string;
  periodStart: string;
  periodEnd: string;
  currency: Currency;
  subtotalMinor: number;
  creditsMinor: number;
  taxMinor: number;
  totalMinor: number;
  finalizedAt: string;
}

interface FullInvoiceRow {
  id: string;
  number: string;
  subscription_id: string;
  customer_id: string;
  period_start: Date;
  period_end: Date;
  currency: Currency;
  rated_minor: number;
  adjustments_minor: number;
  subtotal_minor: number;
  credits_minor: number;
  tax_minor: number;
  total_minor: number;
  tax_rate_bps: number;
  lines: unknown[];
  rated: unknown[];
  finalized_at: Date;
}

const toSummary = (r: FullInvoiceRow): InvoiceSummary => ({
  id: r.id,
  number: r.number,
  subscriptionId: r.subscription_id,
  customerId: r.customer_id,
  periodStart: r.period_start.toISOString(),
  periodEnd: r.period_end.toISOString(),
  currency: r.currency,
  subtotalMinor: r.subtotal_minor,
  creditsMinor: r.credits_minor,
  taxMinor: r.tax_minor,
  totalMinor: r.total_minor,
  finalizedAt: r.finalized_at.toISOString(),
});

export async function listInvoices(db: Queryable, filter: { customerId?: string; subscriptionId?: string }) {
  const { rows } = await db.query<FullInvoiceRow>(
    `select * from invoices where ($1::uuid is null or customer_id = $1) and ($2::uuid is null or subscription_id = $2)
      order by period_start desc, number desc limit 200`,
    [filter.customerId ?? null, filter.subscriptionId ?? null],
  );
  return rows.map(toSummary);
}

export async function getInvoice(db: Queryable, idOrNumber: string) {
  const isUuid = /^[0-9a-f-]{36}$/i.test(idOrNumber);
  const { rows } = await db.query<FullInvoiceRow>(
    `select * from invoices where ${isUuid ? 'id = $1::uuid' : 'number = $1'}`,
    [idOrNumber],
  );
  const r = rows[0];
  if (!r) throw notFound('invoice');
  const credits = await db.query<{ grant_id: string; amount_minor: number }>(
    'select grant_id, amount_minor from credit_applications where invoice_id = $1 order by grant_id',
    [r.id],
  );
  const corrections = await db.query<{ target_invoice_id: string; delta_minor: number; number: string }>(
    `select a.target_invoice_id, a.delta_minor, i.number from invoice_adjustments a
       join invoices i on i.id = a.target_invoice_id where a.source_invoice_id = $1 order by a.created_at`,
    [r.id],
  );
  return {
    ...toSummary(r),
    status: 'finalized' as const,
    ratedMinor: r.rated_minor,
    adjustmentsMinor: r.adjustments_minor,
    taxRateBps: r.tax_rate_bps,
    lines: r.lines,
    rated: r.rated,
    creditApplications: credits.rows.map((c) => ({ grantId: c.grant_id, amountMinor: c.amount_minor })),
    correctedBy: corrections.rows.map((c) => ({
      invoiceId: c.target_invoice_id,
      number: c.number,
      deltaMinor: c.delta_minor,
    })),
  };
}

// ---------- credits ----------

export async function grantCredit(
  db: Queryable,
  clock: Clock,
  input: {
    customerId: string;
    amountMinor: number;
    expiresAt?: string;
    effectiveAt?: string;
    reason: string;
  },
) {
  const customer = await getCustomer(db, input.customerId);
  const effectiveAt = input.effectiveAt ? new Date(input.effectiveAt) : clock.now();
  const { rows } = await db.query<{ id: string }>(
    `insert into credit_grants (customer_id, currency, amount_minor, remaining_minor, effective_at, expires_at, reason)
     values ($1, $2, $3, $3, $4, $5, $6) returning id`,
    [
      customer.id,
      customer.currency,
      input.amountMinor,
      effectiveAt,
      input.expiresAt ? new Date(input.expiresAt) : null,
      input.reason,
    ],
  );
  return listCredits(db, customer.id).then((all) => all.find((g) => g.id === rows[0]!.id)!);
}

export async function listCredits(db: Queryable, customerIdOrExternal: string) {
  const customer = await getCustomer(db, customerIdOrExternal);
  const { rows } = await db.query<{
    id: string;
    currency: Currency;
    amount_minor: number;
    remaining_minor: number;
    effective_at: Date;
    expires_at: Date | null;
    reason: string;
  }>('select * from credit_grants where customer_id = $1 order by effective_at, id', [customer.id]);
  return rows.map((r) => ({
    id: r.id,
    currency: r.currency,
    amountMinor: r.amount_minor,
    remainingMinor: r.remaining_minor,
    effectiveAt: r.effective_at.toISOString(),
    expiresAt: r.expires_at?.toISOString() ?? null,
    reason: r.reason,
  }));
}
