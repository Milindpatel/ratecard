/**
 * Demo data: three customers on different plans, ~a month of synthetic usage, one closed billing
 * period (invoiced by the real worker code), a late event that will show up as a correction, a
 * prepaid credit and a mid-period upgrade. Re-running is a no-op once the catalog exists.
 */
import { systemClock } from './clock.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { Worker } from './jobs/worker.js';
import { grantCredit } from './services/billing.js';
import {
  createCustomer,
  createMeter,
  createPlan,
  publishPlanVersion,
  MeterSchema,
} from './services/catalog.js';
import { ingestEvents } from './services/ingest.js';
import { changePlan, createSubscription } from './services/subscriptions.js';

const config = loadConfig();
const db = createPool(config.DATABASE_URL, 4);
const DAY = 86_400_000;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function main() {
  await migrate(db);
  const existing = await db.query('select 1 from meters limit 1');
  if (existing.rowCount) {
    console.info('catalog already present; skipping seed');
    return;
  }
  const clock = systemClock;
  const now = clock.now();
  const window = config.LATE_EVENT_WINDOW_DAYS;
  const startAt = new Date(now.getTime() - Math.min(33, window - 1) * DAY);

  for (const m of [
    {
      key: 'llm_tokens',
      displayName: 'LLM tokens',
      eventName: 'llm.request',
      aggregation: 'sum',
      valueProperty: 'tokens',
    },
    {
      key: 'llm_tokens_large',
      displayName: 'Large-model tokens',
      eventName: 'llm.request',
      aggregation: 'sum',
      valueProperty: 'tokens',
      filters: { model: 'large' },
    },
    { key: 'api_requests', displayName: 'API requests', eventName: 'api.request', aggregation: 'count' },
    {
      key: 'active_users',
      displayName: 'Monthly active users',
      eventName: 'api.request',
      aggregation: 'unique_count',
      valueProperty: 'user',
    },
    {
      key: 'storage_gb',
      displayName: 'Peak storage (GB)',
      eventName: 'storage.snapshot',
      aggregation: 'max',
      valueProperty: 'gb',
    },
  ]) {
    await createMeter(db, MeterSchema.parse(m));
  }

  await createPlan(db, { key: 'starter', displayName: 'Starter' });
  await publishPlanVersion(db, 'starter', {
    currency: 'USD',
    billingInterval: 'month',
    prices: [
      { key: 'platform', displayName: 'Starter platform fee', model: { type: 'flat', amount: '49' } },
      {
        key: 'tokens',
        displayName: 'LLM tokens',
        meterKey: 'llm_tokens',
        model: { type: 'per_unit', unitPrice: '0.000004', includedUnits: '2000000' },
      },
      {
        key: 'requests',
        displayName: 'API requests',
        meterKey: 'api_requests',
        model: { type: 'package', packageSize: '1000', packagePrice: '0.50', includedUnits: '5000' },
      },
    ],
  });

  await createPlan(db, { key: 'growth', displayName: 'Growth' });
  const growthPrices = (currency: 'USD' | 'CAD') => ({
    currency,
    billingInterval: 'month' as const,
    prices: [
      {
        key: 'platform',
        displayName: 'Growth platform fee',
        model: { type: 'flat' as const, amount: currency === 'USD' ? '299' : '399' },
      },
      {
        key: 'tokens',
        displayName: 'LLM tokens',
        meterKey: 'llm_tokens',
        model: {
          type: 'graduated' as const,
          tiers: [
            { upTo: '10000000', unitPrice: '0' },
            { upTo: '100000000', unitPrice: '0.0000025' },
            { upTo: null, unitPrice: '0.0000015' },
          ],
        },
      },
      {
        key: 'large_model',
        displayName: 'Large-model surcharge',
        meterKey: 'llm_tokens_large',
        model: { type: 'per_unit' as const, unitPrice: '0.000003' },
      },
      {
        key: 'seats',
        displayName: 'Active users',
        meterKey: 'active_users',
        model: {
          type: 'volume' as const,
          tiers: [
            { upTo: '25', unitPrice: '8' },
            { upTo: '100', unitPrice: '6' },
            { upTo: null, unitPrice: '4' },
          ],
        },
      },
      {
        key: 'storage',
        displayName: 'Peak storage',
        meterKey: 'storage_gb',
        model: { type: 'per_unit' as const, unitPrice: '0.10', includedUnits: '100' },
      },
    ],
  });
  await publishPlanVersion(db, 'growth', growthPrices('USD'));
  await createPlan(db, { key: 'growth-cad', displayName: 'Growth (CAD)' });
  await publishPlanVersion(db, 'growth-cad', growthPrices('CAD'));

  const customers = [
    {
      externalId: 'acme',
      name: 'Acme Robotics',
      currency: 'USD' as const,
      taxRateBps: 0,
      plan: 'starter',
      scale: 0.6,
    },
    {
      externalId: 'globex',
      name: 'Globex Corporation',
      currency: 'USD' as const,
      taxRateBps: 825,
      plan: 'growth',
      scale: 4,
    },
    {
      externalId: 'initech',
      name: 'Initech Canada',
      currency: 'CAD' as const,
      taxRateBps: 1300,
      plan: 'growth-cad',
      scale: 2,
    },
  ];
  const subs: Record<string, string> = {};
  for (const c of customers) {
    await createCustomer(db, {
      externalId: c.externalId,
      name: c.name,
      currency: c.currency,
      taxRateBps: c.taxRateBps,
    });
    subs[c.externalId] = (
      await createSubscription(db, clock, window, {
        customerId: c.externalId,
        planKey: c.plan,
        startAt: startAt.toISOString(),
      })
    ).id;
  }
  await grantCredit(db, clock, {
    customerId: 'globex',
    amountMinor: 15_000,
    effectiveAt: startAt.toISOString(),
    expiresAt: new Date(now.getTime() + 60 * DAY).toISOString(),
    reason: 'Onboarding credit',
  });

  // ~a month of usage, hour by hour.
  const random = rng(42);
  let total = 0;
  for (const c of customers) {
    const batch: unknown[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const r = await ingestEvents(db, batch.splice(0), { clock, lateWindowDays: window });
      total += r.accepted;
      if (r.rejected.length) console.warn(`${r.rejected.length} rejected`, r.rejected.slice(0, 3));
    };
    for (let t = startAt.getTime() + 60_000; t < now.getTime() - 60_000; t += 3_600_000) {
      const hour = new Date(t).getUTCHours();
      const load = (hour >= 13 && hour <= 23 ? 1 : 0.35) * c.scale;
      const requests = Math.round(load * (2 + random() * 6));
      for (let i = 0; i < requests; i++) {
        const ts = new Date(t + Math.floor(random() * 3_500_000)).toISOString();
        const user = `u${Math.floor(random() * 30 * c.scale)}`;
        batch.push({
          eventId: `${c.externalId}-req-${t}-${i}`,
          customerId: c.externalId,
          eventName: 'api.request',
          timestamp: ts,
          properties: { user, route: '/v1/chat' },
        });
        batch.push({
          eventId: `${c.externalId}-llm-${t}-${i}`,
          customerId: c.externalId,
          eventName: 'llm.request',
          timestamp: ts,
          properties: {
            tokens: Math.round(800 + random() * 6000 * c.scale),
            model: random() < 0.2 ? 'large' : 'small',
            user,
          },
        });
      }
      if (hour === 0) {
        batch.push({
          eventId: `${c.externalId}-storage-${t}`,
          customerId: c.externalId,
          eventName: 'storage.snapshot',
          timestamp: new Date(t).toISOString(),
          properties: { gb: Math.round(60 * c.scale + random() * 40) },
        });
      }
      if (batch.length > 800) await flush();
    }
    await flush();
  }
  console.info(`ingested ${total} usage events`);

  const worker = new Worker(db, { clock, lateWindowDays: window, workerId: 'seed' });
  console.info(`finalized ${await worker.drain()} billing period(s)`);

  // A late-arriving event for the already-invoiced period -> correction on the next invoice.
  await ingestEvents(
    db,
    [
      {
        eventId: 'globex-late-batch-1',
        customerId: 'globex',
        eventName: 'llm.request',
        timestamp: new Date(startAt.getTime() + 5 * DAY).toISOString(),
        properties: { tokens: 40_000_000, model: 'small', user: 'u1' },
      },
    ],
    { clock, lateWindowDays: window },
  );
  // Acme outgrows Starter and upgrades mid-period.
  await changePlan(db, clock, subs.acme!, { planKey: 'growth' });
  console.info('seed complete: open the dashboard and pick a customer');
}

try {
  await main();
} finally {
  await db.end();
}
