import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { aggregate, AGGREGATIONS, MeterSchema, type UsageEvent } from '@ratecard/core';
import { createCustomer } from '../src/services/catalog.js';
import { ingestEvents } from '../src/services/ingest.js';
import { aggregateUsage } from '../src/services/usage.js';
import { setupHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await setupHarness('2026-04-02T00:00:00Z');
});
afterAll(() => h.close());

const DAY_START = Date.parse('2026-04-01T00:00:00Z');

const eventArb = fc.record({
  eventName: fc.constantFrom('a.x', 'b.y'),
  offsetMin: fc.integer({ min: 0, max: 24 * 60 - 1 }),
  v: fc.option(
    fc.oneof(
      fc.nat(10_000),
      fc.tuple(fc.nat(999), fc.nat(99)).map(([a, b]) => `${a}.${b}`),
    ),
    { nil: undefined },
  ),
  k: fc.constantFrom('p', 'q'),
  u: fc.option(fc.constantFrom('u1', 'u2', 'u3', 'u4'), { nil: undefined }),
});

const meterArb = fc.record({
  aggregation: fc.constantFrom(...AGGREGATIONS),
  filtered: fc.boolean(),
  windowStartMin: fc.integer({ min: 0, max: 12 * 60 }),
  windowLenMin: fc.integer({ min: 1, max: 24 * 60 }),
});

describe('SQL aggregation matches the reference implementation', () => {
  it('property: aggregateUsage(SQL) == aggregate(in-memory) for random events, meters and windows', async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(eventArb, { maxLength: 40 }), meterArb, async (raw, m) => {
        run += 1;
        const externalId = `prop-${run}`;
        const customer = await createCustomer(h.db, {
          externalId,
          name: externalId,
          currency: 'USD',
          taxRateBps: 0,
        });
        const events: UsageEvent[] = raw.map((e, i) => ({
          eventId: `e${String(i).padStart(3, '0')}`,
          eventName: e.eventName,
          timestamp: new Date(DAY_START + e.offsetMin * 60_000),
          properties: {
            k: e.k,
            ...(e.v === undefined ? {} : { v: e.v }),
            ...(e.u === undefined ? {} : { u: e.u }),
          },
        }));
        const res = await ingestEvents(
          h.db,
          events.map((e) => ({ ...e, customerId: externalId, timestamp: e.timestamp.toISOString() })),
          { clock: h.clock, lateWindowDays: 35 },
        );
        expect(res.rejected).toEqual([]);
        const meter = MeterSchema.parse({
          key: 'm',
          displayName: 'm',
          eventName: 'a.x',
          aggregation: m.aggregation,
          ...(m.aggregation === 'count'
            ? {}
            : { valueProperty: m.aggregation === 'unique_count' ? 'u' : 'v' }),
          filters: m.filtered ? { k: 'p' } : {},
        });
        const window = {
          start: new Date(DAY_START + m.windowStartMin * 60_000),
          end: new Date(DAY_START + (m.windowStartMin + m.windowLenMin) * 60_000),
        };
        const sql = await aggregateUsage(h.db, customer.id, meter, window.start, window.end);
        expect(sql).toBe(aggregate(meter, events, window).toString());
      }),
      { numRuns: 60 },
    );
  });
});
