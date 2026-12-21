import { Dec, type Meter } from '@ratecard/core';
import type { Queryable } from '../db.js';

/** Tiny positional-parameter builder so optional clauses never leave unused `$n` placeholders. */
class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

function filterSql(meter: Meter, p: Params): string {
  return Object.entries(meter.filters)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => ` and properties ->> ${p.add(key)} = ${p.add(value)}`)
    .join('');
}

/** SQL expression aggregating a meter over the rows in scope. */
function aggregateExpr(meter: Meter, p: Params): string {
  if (meter.aggregation === 'count') return 'count(*)::numeric';
  const value = `(properties ->> ${p.add(meter.valueProperty)}::text)`;
  switch (meter.aggregation) {
    case 'sum':
      return `coalesce(sum(${value}::numeric), 0)`;
    case 'max':
      return `coalesce(max(${value}::numeric), 0)`;
    case 'unique_count':
      return `count(distinct ${value})::numeric`;
    case 'latest':
      // Ties on timestamp are broken by event id in byte order, matching the reference implementation.
      return `coalesce((array_agg(${value}::numeric order by ts desc, event_id collate "C" desc)
                filter (where ${value} is not null))[1], 0)`;
  }
}

function scope(meter: Meter, customerId: string, start: Date, end: Date, p: Params): string {
  return `customer_id = ${p.add(customerId)} and event_name = ${p.add(meter.eventName)}
          and ts >= ${p.add(start)} and ts < ${p.add(end)}${filterSql(meter, p)}`;
}

const normalise = (v: string | null) => new Dec(v ?? 0).toString();

/** Aggregate one meter for one customer over [start, end). */
export async function aggregateUsage(
  db: Queryable,
  customerId: string,
  meter: Meter,
  start: Date,
  end: Date,
): Promise<string> {
  const p = new Params();
  const expr = aggregateExpr(meter, p);
  const { rows } = await db.query<{ value: string | null }>(
    `select ${expr} as value from usage_events where ${scope(meter, customerId, start, end, p)}`,
    p.values,
  );
  return normalise(rows[0]?.value ?? null);
}

export interface UsagePoint {
  bucket: string;
  value: string;
}

/** Per-day (or per-hour) usage series for dashboards. Non-additive meters are aggregated per bucket. */
export async function usageSeries(
  db: Queryable,
  customerId: string,
  meter: Meter,
  start: Date,
  end: Date,
  granularity: 'hour' | 'day',
): Promise<UsagePoint[]> {
  const p = new Params();
  const bucket = `date_trunc(${p.add(granularity)}::text, ts, 'UTC')`;
  const expr = aggregateExpr(meter, p);
  const { rows } = await db.query<{ bucket: Date; value: string }>(
    `select ${bucket} as bucket, ${expr} as value from usage_events
      where ${scope(meter, customerId, start, end, p)} group by 1 order by 1`,
    p.values,
  );
  return rows.map((r) => ({ bucket: r.bucket.toISOString(), value: normalise(r.value) }));
}
