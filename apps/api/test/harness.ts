import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { ManualClock } from '../src/clock.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { Worker } from '../src/jobs/worker.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/ratecard_test';
export const API_KEY = 'test_key_123456';
export const LATE_WINDOW_DAYS = 35;

export interface Harness {
  db: Db;
  clock: ManualClock;
  app: FastifyInstance;
  worker: (id?: string) => Worker;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  call: <T = any>(
    method: 'GET' | 'POST',
    url: string,
    body?: unknown,
  ) => Promise<{ status: number; body: T }>;
  close: () => Promise<void>;
}

export async function setupHarness(start = '2026-04-01T00:00:00Z'): Promise<Harness> {
  const db = createPool(TEST_DATABASE_URL, 12);
  await db.query('drop schema if exists public cascade; create schema public;');
  await migrate(db);
  const clock = new ManualClock(new Date(start));
  const app = await buildApp({ db, clock, apiKey: API_KEY, lateWindowDays: LATE_WINDOW_DAYS });
  return {
    db,
    clock,
    app,
    worker: (id = 'test-worker') => new Worker(db, { clock, lateWindowDays: LATE_WINDOW_DAYS, workerId: id }),
    async call(method, url, body) {
      const res = await app.inject({
        method,
        url,
        headers: { 'x-api-key': API_KEY },
        ...(body === undefined ? {} : { payload: body as object }),
      });
      return { status: res.statusCode, body: (res.body ? res.json() : undefined) as never };
    },
    async close() {
      await app.close();
      await db.end();
    },
  };
}

/** A small catalog used across tests: one sum meter, one count meter, two USD plans. */
export async function seedCatalog(h: Harness) {
  const ok = (r: { status: number; body: unknown }) => {
    if (r.status >= 300) throw new Error(`setup call failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  ok(
    await h.call('POST', '/v1/meters', {
      key: 'tokens',
      displayName: 'Tokens',
      eventName: 'llm.request',
      aggregation: 'sum',
      valueProperty: 'tokens',
    }),
  );
  ok(
    await h.call('POST', '/v1/meters', {
      key: 'requests',
      displayName: 'Requests',
      eventName: 'api.request',
      aggregation: 'count',
    }),
  );
  ok(await h.call('POST', '/v1/plans', { key: 'starter', displayName: 'Starter' }));
  ok(
    await h.call('POST', '/v1/plans/starter/versions', {
      currency: 'USD',
      prices: [
        { key: 'platform', displayName: 'Platform', model: { type: 'flat', amount: '30' } },
        {
          key: 'tokens',
          displayName: 'Tokens',
          meterKey: 'tokens',
          model: { type: 'per_unit', unitPrice: '0.001', includedUnits: '1000' },
        },
      ],
    }),
  );
  ok(await h.call('POST', '/v1/plans', { key: 'pro', displayName: 'Pro' }));
  ok(
    await h.call('POST', '/v1/plans/pro/versions', {
      currency: 'USD',
      prices: [
        { key: 'platform', displayName: 'Platform', model: { type: 'flat', amount: '90' } },
        {
          key: 'tokens',
          displayName: 'Tokens',
          meterKey: 'tokens',
          model: {
            type: 'graduated',
            tiers: [
              { upTo: '10000', unitPrice: '0' },
              { upTo: null, unitPrice: '0.0005' },
            ],
          },
        },
        {
          key: 'requests',
          displayName: 'Requests',
          meterKey: 'requests',
          model: { type: 'package', packageSize: '100', packagePrice: '1' },
        },
      ],
    }),
  );
}

export async function customerWithSubscription(
  h: Harness,
  externalId: string,
  plan = 'starter',
  extra: Record<string, unknown> = {},
) {
  const c = await h.call('POST', '/v1/customers', {
    externalId,
    name: externalId,
    currency: 'USD',
    ...extra,
  });
  if (c.status !== 201) throw new Error(JSON.stringify(c.body));
  const s = await h.call('POST', '/v1/subscriptions', { customerId: externalId, planKey: plan });
  if (s.status !== 201) throw new Error(JSON.stringify(s.body));
  return { customer: c.body, subscription: s.body };
}

let seq = 0;
export function tokenEvent(customerId: string, timestamp: string, tokens: number, eventId = `evt-${++seq}`) {
  return { eventId, customerId, eventName: 'llm.request', timestamp, properties: { tokens } };
}
