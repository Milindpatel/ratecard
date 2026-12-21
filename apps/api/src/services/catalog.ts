import { z } from 'zod';
import {
  CURRENCIES,
  MeterSchema,
  PriceListSchema,
  type Currency,
  type Meter,
  type Price,
} from '@ratecard/core';
import type { Db, Queryable } from '../db.js';
import { withTx } from '../db.js';
import { conflict, notFound, unprocessable } from '../errors.js';

// ---------- customers ----------

export const CreateCustomerSchema = z.object({
  externalId: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  currency: z.enum(CURRENCIES as [Currency, ...Currency[]]),
  taxRateBps: z.number().int().min(0).max(10_000).default(0),
});

export interface Customer {
  id: string;
  externalId: string;
  name: string;
  currency: Currency;
  taxRateBps: number;
  createdAt: string;
}

interface CustomerRow {
  id: string;
  external_id: string;
  name: string;
  currency: Currency;
  tax_rate_bps: number;
  created_at: Date;
}

const toCustomer = (r: CustomerRow): Customer => ({
  id: r.id,
  externalId: r.external_id,
  name: r.name,
  currency: r.currency,
  taxRateBps: r.tax_rate_bps,
  createdAt: r.created_at.toISOString(),
});

export async function createCustomer(
  db: Queryable,
  input: z.infer<typeof CreateCustomerSchema>,
): Promise<Customer> {
  const { rows } = await db.query<CustomerRow>(
    `insert into customers (external_id, name, currency, tax_rate_bps) values ($1, $2, $3, $4)
     on conflict (external_id) do nothing returning *`,
    [input.externalId, input.name, input.currency, input.taxRateBps],
  );
  if (!rows[0]) throw conflict(`customer with externalId ${input.externalId} already exists`);
  return toCustomer(rows[0]);
}

export async function getCustomer(db: Queryable, idOrExternal: string): Promise<Customer> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrExternal);
  const { rows } = await db.query<CustomerRow>(
    `select * from customers where ${isUuid ? 'id = $1::text::uuid or ' : ''}external_id = $1::text`,
    [idOrExternal],
  );
  if (!rows[0]) throw notFound('customer');
  return toCustomer(rows[0]);
}

export interface CustomerSummary extends Customer {
  subscriptionId: string | null;
  planKey: string | null;
  planVersion: number | null;
  currentPeriodEnd: string | null;
}

export async function listCustomers(db: Queryable): Promise<CustomerSummary[]> {
  const { rows } = await db.query<
    CustomerRow & {
      subscription_id: string | null;
      plan_key: string | null;
      version: number | null;
      current_period_end: Date | null;
    }
  >(
    `select c.*, s.id as subscription_id, s.current_period_end, pv.plan_key, pv.version
       from customers c
       left join subscriptions s on s.customer_id = c.id and s.status = 'active'
       left join lateral (
         select pv.plan_key, pv.version from subscription_phases p
           join plan_versions pv on pv.id = p.plan_version_id
          where p.subscription_id = s.id
          order by p.starts_at desc limit 1
       ) pv on true
      order by c.created_at, c.id`,
  );
  return rows.map((r) => ({
    ...toCustomer(r),
    subscriptionId: r.subscription_id,
    planKey: r.plan_key,
    planVersion: r.version,
    currentPeriodEnd: r.current_period_end?.toISOString() ?? null,
  }));
}

// ---------- meters ----------

interface MeterRow {
  key: string;
  display_name: string;
  event_name: string;
  aggregation: Meter['aggregation'];
  value_property: string | null;
  filters: Record<string, string>;
}

const toMeter = (r: MeterRow): Meter => ({
  key: r.key,
  displayName: r.display_name,
  eventName: r.event_name,
  aggregation: r.aggregation,
  ...(r.value_property ? { valueProperty: r.value_property } : {}),
  filters: r.filters,
});

export async function createMeter(db: Queryable, meter: Meter): Promise<Meter> {
  const { rows } = await db.query<MeterRow>(
    `insert into meters (key, display_name, event_name, aggregation, value_property, filters)
     values ($1, $2, $3, $4, $5, $6) on conflict (key) do nothing returning *`,
    [
      meter.key,
      meter.displayName,
      meter.eventName,
      meter.aggregation,
      meter.valueProperty ?? null,
      meter.filters,
    ],
  );
  if (!rows[0]) throw conflict(`meter ${meter.key} already exists`);
  return toMeter(rows[0]);
}

export async function listMeters(db: Queryable): Promise<Meter[]> {
  const { rows } = await db.query<MeterRow>('select * from meters order by key');
  return rows.map(toMeter);
}

export async function metersByKey(db: Queryable, keys: string[]): Promise<Map<string, Meter>> {
  if (keys.length === 0) return new Map();
  const { rows } = await db.query<MeterRow>('select * from meters where key = any($1::text[])', [keys]);
  return new Map(rows.map((r) => [r.key, toMeter(r)]));
}

export async function metersByEventName(db: Queryable, eventNames: string[]): Promise<Map<string, Meter[]>> {
  const { rows } = await db.query<MeterRow>('select * from meters where event_name = any($1::text[])', [
    eventNames,
  ]);
  const map = new Map<string, Meter[]>();
  for (const r of rows) map.set(r.event_name, [...(map.get(r.event_name) ?? []), toMeter(r)]);
  return map;
}

export { MeterSchema };

// ---------- plans ----------

export const CreatePlanSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/),
  displayName: z.string().min(1).max(120),
});

export const PublishVersionSchema = z.object({
  currency: z.enum(CURRENCIES as [Currency, ...Currency[]]),
  billingInterval: z.enum(['month', 'year']).default('month'),
  prices: PriceListSchema,
});

export interface PlanVersion {
  id: string;
  planKey: string;
  version: number;
  currency: Currency;
  billingInterval: 'month' | 'year';
  prices: Price[];
  createdAt: string;
}

export interface PlanVersionRow {
  id: string;
  plan_key: string;
  version: number;
  currency: Currency;
  billing_interval: 'month' | 'year';
  prices: Price[];
  created_at: Date;
}

export const toPlanVersion = (r: PlanVersionRow): PlanVersion => ({
  id: r.id,
  planKey: r.plan_key,
  version: r.version,
  currency: r.currency,
  billingInterval: r.billing_interval,
  prices: r.prices,
  createdAt: r.created_at.toISOString(),
});

export async function createPlan(db: Queryable, input: z.infer<typeof CreatePlanSchema>) {
  const { rows } = await db.query<{ key: string; display_name: string }>(
    'insert into plans (key, display_name) values ($1, $2) on conflict (key) do nothing returning key, display_name',
    [input.key, input.displayName],
  );
  if (!rows[0]) throw conflict(`plan ${input.key} already exists`);
  return { key: rows[0].key, displayName: rows[0].display_name, versions: [] as PlanVersion[] };
}

/** Publish an immutable new version of a plan. Every metered price must reference an existing meter. */
export async function publishPlanVersion(
  db: Db,
  planKey: string,
  input: z.infer<typeof PublishVersionSchema>,
): Promise<PlanVersion> {
  return withTx(db, async (tx) => {
    const plan = await tx.query('select key from plans where key = $1 for update', [planKey]);
    if (!plan.rows[0]) throw notFound(`plan ${planKey}`);
    const meterKeys = [...new Set(input.prices.flatMap((p) => (p.meterKey ? [p.meterKey] : [])))];
    const meters = await metersByKey(tx, meterKeys);
    const missing = meterKeys.filter((k) => !meters.has(k));
    if (missing.length) throw unprocessable(`unknown meter(s): ${missing.join(', ')}`);
    const { rows } = await tx.query<PlanVersionRow>(
      `insert into plan_versions (plan_key, version, currency, billing_interval, prices)
       select $1, coalesce(max(version), 0) + 1, $2, $3, $4 from plan_versions where plan_key = $1
       returning *`,
      [planKey, input.currency, input.billingInterval, JSON.stringify(input.prices)],
    );
    return toPlanVersion(rows[0]!);
  });
}

export async function listPlans(db: Queryable) {
  const plans = await db.query<{ key: string; display_name: string }>(
    'select key, display_name from plans order by key',
  );
  const versions = await db.query<PlanVersionRow>('select * from plan_versions order by plan_key, version');
  return plans.rows.map((p) => ({
    key: p.key,
    displayName: p.display_name,
    versions: versions.rows.filter((v) => v.plan_key === p.key).map(toPlanVersion),
  }));
}

export async function resolvePlanVersion(
  db: Queryable,
  planKey: string,
  version?: number,
): Promise<PlanVersion> {
  const { rows } = await db.query<PlanVersionRow>(
    `select * from plan_versions where plan_key = $1 and ($2::int is null or version = $2)
     order by version desc limit 1`,
    [planKey, version ?? null],
  );
  if (!rows[0]) throw notFound(`plan ${planKey}${version ? ` v${version}` : ''}`);
  return toPlanVersion(rows[0]);
}
