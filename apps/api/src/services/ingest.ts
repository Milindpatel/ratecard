import { createHash } from 'node:crypto';
import { z } from 'zod';
import { validateEventForMeter, type PropertyValue } from '@ratecard/core';
import type { Clock } from '../clock.js';
import type { Queryable } from '../db.js';
import { metersByEventName } from './catalog.js';

const propertyValue = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]);

export const UsageEventSchema = z.object({
  /** Client-generated idempotency key, unique per customer. */
  eventId: z.string().min(1).max(200),
  customerId: z.string().min(1).max(200),
  eventName: z.string().regex(/^[a-z][a-z0-9_.-]{0,62}$/),
  timestamp: z.iso.datetime({ offset: true }),
  properties: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/), propertyValue)
    .default({})
    .refine((p) => Object.keys(p).length <= 50, 'at most 50 properties'),
});
export type UsageEventInput = z.infer<typeof UsageEventSchema>;

export const IngestBatchSchema = z.object({ events: z.array(z.unknown()).min(1).max(1000) });

export interface IngestResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; eventId?: string; reason: string }[];
}

export interface IngestOptions {
  clock: Clock;
  lateWindowDays: number;
  maxFutureSkewMs?: number;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

export function payloadHash(e: Pick<UsageEventInput, 'eventName' | 'timestamp' | 'properties'>): string {
  return createHash('sha256')
    .update(
      canonical({
        eventName: e.eventName,
        timestamp: new Date(e.timestamp).toISOString(),
        properties: e.properties,
      }),
    )
    .digest('hex');
}

/**
 * Ingest a batch of usage events.
 *
 * - Idempotent: re-sending an event with the same (customer, eventId) and identical payload is a
 *   no-op reported as a duplicate; the same id with a *different* payload is rejected, because
 *   silently keeping either version would make billing depend on delivery order.
 * - Each event is validated individually; one bad event does not fail the batch.
 * - Events older than the late window are rejected (their period may be beyond correction);
 *   events from the future beyond a small clock-skew allowance are rejected too.
 */
export async function ingestEvents(
  db: Queryable,
  rawEvents: unknown[],
  opts: IngestOptions,
): Promise<IngestResult> {
  const now = opts.clock.now();
  const oldest = now.getTime() - opts.lateWindowDays * 86_400_000;
  const newest = now.getTime() + (opts.maxFutureSkewMs ?? 5 * 60_000);
  const result: IngestResult = { accepted: 0, duplicates: 0, rejected: [] };

  const valid: { index: number; event: UsageEventInput; hash: string }[] = [];
  const seenInBatch = new Map<string, string>();
  rawEvents.forEach((raw, index) => {
    const parsed = UsageEventSchema.safeParse(raw);
    if (!parsed.success) {
      const eventId = (raw as { eventId?: unknown })?.eventId;
      result.rejected.push({
        index,
        ...(typeof eventId === 'string' ? { eventId } : {}),
        reason: parsed.error.issues.map((i) => `${i.path.join('.') || 'event'}: ${i.message}`).join('; '),
      });
      return;
    }
    const event = parsed.data;
    const ts = new Date(event.timestamp).getTime();
    if (ts < oldest) {
      result.rejected.push({
        index,
        eventId: event.eventId,
        reason: `timestamp is older than the ${opts.lateWindowDays}-day late window`,
      });
      return;
    }
    if (ts > newest) {
      result.rejected.push({ index, eventId: event.eventId, reason: 'timestamp is in the future' });
      return;
    }
    const hash = payloadHash(event);
    const batchKey = `${event.customerId}\u0000${event.eventId}`;
    const prior = seenInBatch.get(batchKey);
    if (prior !== undefined) {
      if (prior === hash) result.duplicates += 1;
      else
        result.rejected.push({
          index,
          eventId: event.eventId,
          reason: 'idempotency conflict: eventId reused with a different payload',
        });
      return;
    }
    seenInBatch.set(batchKey, hash);
    valid.push({ index, event, hash });
  });

  if (valid.length === 0) return result;

  // Resolve customers (by external id) and validate values against the meters each event feeds.
  const customerIds = [...new Set(valid.map((v) => v.event.customerId))];
  const customers = await db.query<{ id: string; external_id: string }>(
    'select id, external_id from customers where external_id = any($1::text[])',
    [customerIds],
  );
  const customerMap = new Map(customers.rows.map((c) => [c.external_id, c.id]));
  const meters = await metersByEventName(db, [...new Set(valid.map((v) => v.event.eventName))]);

  const toInsert: { index: number; customer: string; event: UsageEventInput; hash: string }[] = [];
  for (const v of valid) {
    const customer = customerMap.get(v.event.customerId);
    if (!customer) {
      result.rejected.push({
        index: v.index,
        eventId: v.event.eventId,
        reason: `unknown customer ${v.event.customerId}`,
      });
      continue;
    }
    const problem = (meters.get(v.event.eventName) ?? [])
      .map((m) =>
        validateEventForMeter(m, { properties: v.event.properties as Record<string, PropertyValue> }),
      )
      .find((p) => p !== null);
    if (problem) {
      result.rejected.push({ index: v.index, eventId: v.event.eventId, reason: problem });
      continue;
    }
    toInsert.push({ index: v.index, customer, event: v.event, hash: v.hash });
  }
  if (toInsert.length === 0) return result;

  const inserted = await db.query<{ customer_id: string; event_id: string }>(
    `insert into usage_events (customer_id, event_id, event_name, ts, properties, payload_hash, received_at)
     select * from unnest($1::uuid[], $2::text[], $3::text[], $4::timestamptz[], $5::jsonb[], $6::text[],
                          array_fill($7::timestamptz, array[$8::int]))
     on conflict (customer_id, event_id) do nothing
     returning customer_id, event_id`,
    [
      toInsert.map((e) => e.customer),
      toInsert.map((e) => e.event.eventId),
      toInsert.map((e) => e.event.eventName),
      toInsert.map((e) => e.event.timestamp),
      toInsert.map((e) => JSON.stringify(e.event.properties)),
      toInsert.map((e) => e.hash),
      now,
      toInsert.length,
    ],
  );
  const insertedKeys = new Set(inserted.rows.map((r) => `${r.customer_id}\u0000${r.event_id}`));
  result.accepted = inserted.rows.length;

  const notInserted = toInsert.filter((e) => !insertedKeys.has(`${e.customer}\u0000${e.event.eventId}`));
  if (notInserted.length) {
    const existing = await db.query<{ customer_id: string; event_id: string; payload_hash: string }>(
      `select customer_id, event_id, payload_hash from usage_events
        where (customer_id, event_id) in (select * from unnest($1::uuid[], $2::text[]))`,
      [notInserted.map((e) => e.customer), notInserted.map((e) => e.event.eventId)],
    );
    const hashes = new Map(existing.rows.map((r) => [`${r.customer_id}\u0000${r.event_id}`, r.payload_hash]));
    for (const e of notInserted) {
      if (hashes.get(`${e.customer}\u0000${e.event.eventId}`) === e.hash) result.duplicates += 1;
      else
        result.rejected.push({
          index: e.index,
          eventId: e.event.eventId,
          reason: 'idempotency conflict: eventId reused with a different payload',
        });
    }
  }
  result.rejected.sort((a, b) => a.index - b.index);
  return result;
}
