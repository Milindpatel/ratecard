import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enqueue } from '../src/jobs/queue.js';
import { scheduleDuePeriods } from '../src/jobs/worker.js';
import { customerWithSubscription, seedCatalog, setupHarness, tokenEvent, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await setupHarness('2026-04-01T00:00:00Z');
  await seedCatalog(h);
});
afterAll(() => h.close());

describe('concurrency', () => {
  it('many workers racing over duplicated jobs produce exactly one invoice per period, numbered without gaps', async () => {
    const subs: { id: string; currentPeriod: { start: string } }[] = [];
    for (let i = 0; i < 20; i++)
      subs.push((await customerWithSubscription(h, `c${i}`, i % 2 ? 'pro' : 'starter')).subscription);
    h.clock.set('2026-05-01T00:00:01Z');
    expect(await scheduleDuePeriods(h.db, h.clock.now())).toBe(20);
    expect(await scheduleDuePeriods(h.db, h.clock.now())).toBe(0); // deduped
    // Simulate a misbehaving scheduler that enqueued each period twice under different keys.
    for (const s of subs) {
      await enqueue(h.db, {
        kind: 'finalize_invoice',
        payload: { subscriptionId: s.id, periodStart: s.currentPeriod.start },
        runAt: h.clock.now(),
      });
    }

    const processed = await Promise.all(Array.from({ length: 6 }, (_, i) => h.worker(`w${i}`).drain()));
    expect(processed.reduce((a, b) => a + b, 0)).toBe(40);

    const { rows } = await h.db.query<{ number: string; subscription_id: string }>(
      'select number, subscription_id from invoices order by number',
    );
    expect(rows).toHaveLength(20);
    expect(new Set(rows.map((r) => r.subscription_id)).size).toBe(20);
    expect(rows.map((r) => r.number)).toEqual(
      Array.from({ length: 20 }, (_, i) => `INV-2026-${String(i + 1).padStart(6, '0')}`),
    );
    const stats = await h.db.query(`select status, count(*)::int as n from jobs group by status`);
    expect(stats.rows).toEqual([{ status: 'succeeded', n: 40 }]);
  });

  it('parallel deliveries of the same events are counted once', async () => {
    h.clock.set('2026-05-02T00:00:00Z');
    const events = Array.from({ length: 50 }, (_, i) =>
      tokenEvent('c0', '2026-05-01T12:00:00Z', 10, `par-${i}`),
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () => h.call('POST', '/v1/events', { events })),
    );
    const accepted = results.reduce((s, r) => s + r.body.accepted, 0);
    const duplicates = results.reduce((s, r) => s + r.body.duplicates, 0);
    expect(accepted).toBe(50);
    expect(duplicates).toBe(200);
    const usage = await h.call(
      'GET',
      '/v1/customers/c0/usage?meter=tokens&from=2026-05-01T00:00:00Z&to=2026-05-02T00:00:00Z',
    );
    expect(usage.body.data[0].value).toBe('500');
  });

  it('serialises concurrent plan changes on the same subscription', async () => {
    const sub = (await h.call('GET', '/v1/customers')).body.data.find(
      (c: { externalId: string }) => c.externalId === 'c0',
    );
    const results = await Promise.all(
      ['pro', 'starter', 'pro', 'starter'].map((planKey) =>
        h.call('POST', `/v1/subscriptions/${sub.subscriptionId}/change-plan`, { planKey }),
      ),
    );
    expect(results.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    const phases = (await h.call('GET', `/v1/subscriptions/${sub.subscriptionId}`)).body.phases as {
      startsAt: string;
      endsAt: string | null;
    }[];
    // Phases must still tile time without overlap.
    for (let i = 1; i < phases.length; i++) expect(phases[i - 1]!.endsAt).toBe(phases[i]!.startsAt);
    expect(phases.at(-1)!.endsAt).toBeNull();
  });
});
