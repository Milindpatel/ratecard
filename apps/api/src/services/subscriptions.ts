import { z } from 'zod';
import { periodAt, periodContaining, type BillingInterval, type Currency } from '@ratecard/core';
import type { Clock } from '../clock.js';
import { withTx, type Db, type Queryable } from '../db.js';
import { AppError, conflict, notFound, unprocessable } from '../errors.js';
import {
  getCustomer,
  resolvePlanVersion,
  toPlanVersion,
  type PlanVersion,
  type PlanVersionRow,
} from './catalog.js';

export const CreateSubscriptionSchema = z.object({
  customerId: z.string().min(1),
  planKey: z.string().min(1),
  version: z.number().int().positive().optional(),
  startAt: z.iso.datetime({ offset: true }).optional(),
});

export const ChangePlanSchema = z.object({
  planKey: z.string().min(1),
  version: z.number().int().positive().optional(),
  effectiveAt: z.iso.datetime({ offset: true }).optional(),
});

export interface SubscriptionRow {
  id: string;
  customer_id: string;
  anchor_at: Date;
  billing_interval: BillingInterval;
  period_index: number;
  current_period_start: Date;
  current_period_end: Date;
  status: 'active' | 'canceled';
  cancel_at_period_end: boolean;
  canceled_at: Date | null;
  created_at: Date;
}

export interface PhaseRow {
  id: string;
  plan_version_id: string;
  starts_at: Date;
  ends_at: Date | null;
}

export interface Subscription {
  id: string;
  customerId: string;
  status: 'active' | 'canceled';
  billingInterval: BillingInterval;
  anchorAt: string;
  currentPeriod: { index: number; start: string; end: string };
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  phases: {
    id: string;
    startsAt: string;
    endsAt: string | null;
    plan: Pick<PlanVersion, 'id' | 'planKey' | 'version' | 'currency'>;
  }[];
}

const SKEW_MS = 60_000;

export async function loadSubscriptionRow(
  db: Queryable,
  id: string,
  forUpdate = false,
): Promise<SubscriptionRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('subscription');
  const { rows } = await db.query<SubscriptionRow>(
    `select * from subscriptions where id = $1${forUpdate ? ' for update' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('subscription');
  return rows[0];
}

export async function loadPhases(
  db: Queryable,
  subscriptionId: string,
): Promise<(PhaseRow & { plan: PlanVersion })[]> {
  const { rows } = await db.query<PhaseRow & { pv: PlanVersionRow }>(
    `select p.id, p.plan_version_id, p.starts_at, p.ends_at, to_jsonb(pv) as pv
       from subscription_phases p join plan_versions pv on pv.id = p.plan_version_id
      where p.subscription_id = $1 order by p.starts_at`,
    [subscriptionId],
  );
  return rows.map((r) => ({
    id: r.id,
    plan_version_id: r.plan_version_id,
    starts_at: r.starts_at,
    ends_at: r.ends_at,
    plan: toPlanVersion({ ...r.pv, created_at: new Date(r.pv.created_at) }),
  }));
}

export async function getSubscription(db: Queryable, id: string): Promise<Subscription> {
  const sub = await loadSubscriptionRow(db, id);
  const phases = await loadPhases(db, id);
  return {
    id: sub.id,
    customerId: sub.customer_id,
    status: sub.status,
    billingInterval: sub.billing_interval,
    anchorAt: sub.anchor_at.toISOString(),
    currentPeriod: {
      index: sub.period_index,
      start: sub.current_period_start.toISOString(),
      end: sub.current_period_end.toISOString(),
    },
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    canceledAt: sub.canceled_at?.toISOString() ?? null,
    phases: phases.map((p) => ({
      id: p.id,
      startsAt: p.starts_at.toISOString(),
      endsAt: p.ends_at?.toISOString() ?? null,
      plan: { id: p.plan.id, planKey: p.plan.planKey, version: p.plan.version, currency: p.plan.currency },
    })),
  };
}

function assertCurrency(plan: PlanVersion, currency: Currency) {
  if (plan.currency !== currency) {
    throw unprocessable(
      `plan ${plan.planKey} v${plan.version} is priced in ${plan.currency}, customer pays in ${currency}`,
    );
  }
}

export async function createSubscription(
  db: Db,
  clock: Clock,
  lateWindowDays: number,
  input: z.infer<typeof CreateSubscriptionSchema>,
): Promise<Subscription> {
  const now = clock.now();
  const startAt = input.startAt ? new Date(input.startAt) : now;
  if (startAt.getTime() < now.getTime() - lateWindowDays * 86_400_000) {
    throw unprocessable(`startAt cannot be more than ${lateWindowDays} days in the past`);
  }
  const id = await withTx(db, async (tx) => {
    const customer = await getCustomer(tx, input.customerId);
    const plan = await resolvePlanVersion(tx, input.planKey, input.version);
    assertCurrency(plan, customer.currency);
    const period = periodAt(startAt, plan.billingInterval, 0);
    const { rows } = await tx.query<{ id: string }>(
      `insert into subscriptions (customer_id, anchor_at, billing_interval, current_period_start, current_period_end)
       values ($1, $2, $3, $4, $5)
       on conflict (customer_id) where status = 'active' do nothing returning id`,
      [customer.id, startAt, plan.billingInterval, period.start, period.end],
    );
    if (!rows[0]) throw conflict('customer already has an active subscription');
    await tx.query(
      'insert into subscription_phases (subscription_id, plan_version_id, starts_at) values ($1, $2, $3)',
      [rows[0].id, plan.id, startAt],
    );
    return rows[0].id;
  });
  return getSubscription(db, id);
}

/**
 * Move a subscription to another plan version at `effectiveAt` (default: now). The current billing
 * period is split at that instant; flat fees and usage allowances are prorated per segment when the
 * period is invoiced. Changes cannot be backdated, and any previously scheduled change is replaced.
 */
export async function changePlan(
  db: Db,
  clock: Clock,
  subscriptionId: string,
  input: z.infer<typeof ChangePlanSchema>,
): Promise<Subscription> {
  const now = clock.now();
  const effectiveAt = input.effectiveAt ? new Date(input.effectiveAt) : now;
  if (effectiveAt.getTime() < now.getTime() - SKEW_MS)
    throw unprocessable('plan changes cannot be backdated');

  await withTx(db, async (tx) => {
    const sub = await loadSubscriptionRow(tx, subscriptionId, true);
    if (sub.status !== 'active') throw conflict('subscription is canceled');
    if (sub.cancel_at_period_end && effectiveAt >= sub.current_period_end) {
      throw conflict('subscription ends at the current period end');
    }
    const customer = await getCustomer(tx, sub.customer_id);
    const plan = await resolvePlanVersion(tx, input.planKey, input.version);
    assertCurrency(plan, customer.currency);
    if (plan.billingInterval !== sub.billing_interval) {
      throw unprocessable('changing billing interval is not supported; cancel and resubscribe');
    }
    const phases = await loadPhases(tx, subscriptionId);
    const active = phases.find(
      (p) => p.starts_at <= effectiveAt && (p.ends_at === null || p.ends_at > effectiveAt),
    );
    if (!active) throw unprocessable('effectiveAt is outside the subscription lifetime');
    if (active.plan_version_id === plan.id) throw conflict(`already on ${plan.planKey} v${plan.version}`);
    await tx.query('delete from subscription_phases where subscription_id = $1 and starts_at > $2', [
      subscriptionId,
      effectiveAt,
    ]);
    if (active.starts_at.getTime() === effectiveAt.getTime()) {
      await tx.query('update subscription_phases set plan_version_id = $2 where id = $1', [
        active.id,
        plan.id,
      ]);
    } else {
      await tx.query('update subscription_phases set ends_at = $2 where id = $1', [active.id, effectiveAt]);
      await tx.query(
        'insert into subscription_phases (subscription_id, plan_version_id, starts_at) values ($1, $2, $3)',
        [subscriptionId, plan.id, effectiveAt],
      );
    }
  });
  return getSubscription(db, subscriptionId);
}

export async function cancelAtPeriodEnd(db: Db, subscriptionId: string): Promise<Subscription> {
  await withTx(db, async (tx) => {
    const sub = await loadSubscriptionRow(tx, subscriptionId, true);
    if (sub.status !== 'active') throw conflict('subscription is already canceled');
    await tx.query('update subscriptions set cancel_at_period_end = true where id = $1', [subscriptionId]);
    // A plan change scheduled for after the end no longer applies.
    await tx.query('delete from subscription_phases where subscription_id = $1 and starts_at >= $2', [
      subscriptionId,
      sub.current_period_end,
    ]);
  });
  return getSubscription(db, subscriptionId);
}

/** Which period of a subscription contains `at` (used by the usage endpoints). */
export function periodFor(sub: SubscriptionRow, at: Date) {
  if (at < sub.anchor_at) throw new AppError(422, 'unprocessable', 'instant precedes the subscription');
  return periodContaining(sub.anchor_at, sub.billing_interval, at);
}
