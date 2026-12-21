import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enqueue, jobStats } from '../src/jobs/queue.js';
import { customerWithSubscription, seedCatalog, setupHarness, tokenEvent, type Harness } from './harness.js';

let h: Harness;
beforeEach(async () => {
  h = await setupHarness('2026-04-01T00:00:00Z');
  await seedCatalog(h);
});
afterEach(() => h.close());

const invoicesFor = async (customerId: string) =>
  (await h.call('GET', `/v1/invoices?customerId=${customerId}`)).body.data as {
    id: string;
    number: string;
    totalMinor: number;
    periodStart: string;
  }[];

describe('billing lifecycle', () => {
  it('finalizes a period exactly as previewed, numbers it, and advances the subscription', async () => {
    const { customer, subscription } = await customerWithSubscription(h, 'acme', 'starter', {
      taxRateBps: 1000,
    });
    h.clock.set('2026-04-20T00:00:00Z');
    await h.call('POST', '/v1/events', {
      events: [
        tokenEvent('acme', '2026-04-05T00:00:00Z', 2000),
        tokenEvent('acme', '2026-04-19T00:00:00Z', 1500),
      ],
    });
    const preview = await h.call('GET', `/v1/subscriptions/${subscription.id}/preview`);
    expect(preview.body).toMatchObject({
      status: 'draft',
      subtotalMinor: 3250,
      taxMinor: 325,
      totalMinor: 3575,
    });

    h.clock.set('2026-05-01T00:00:01Z');
    expect(await h.worker().drain()).toBe(1);
    const [inv] = await invoicesFor(customer.id);
    expect(inv).toMatchObject({
      number: 'INV-2026-000001',
      totalMinor: 3575,
      periodStart: '2026-04-01T00:00:00.000Z',
    });
    const full = (await h.call('GET', `/v1/invoices/${inv!.number}`)).body;
    expect(full.lines.map((l: { kind: string; amountMinor: number }) => [l.kind, l.amountMinor])).toEqual([
      ['recurring', 3000],
      ['usage', 250],
    ]);
    expect(full.lines).toEqual(preview.body.lines);

    const sub = (await h.call('GET', `/v1/subscriptions/${subscription.id}`)).body;
    expect(sub.currentPeriod).toEqual({
      index: 1,
      start: '2026-05-01T00:00:00.000Z',
      end: '2026-06-01T00:00:00.000Z',
    });
    expect(await h.worker().drain()).toBe(0);
    expect(await invoicesFor(customer.id)).toHaveLength(1);
  });

  it('prorates a mid-period upgrade: flat fees, allowances and tier bounds split per segment', async () => {
    const { customer, subscription } = await customerWithSubscription(h, 'beta', 'starter');
    h.clock.set('2026-04-16T00:00:00Z');
    await h.call('POST', '/v1/events', { events: [tokenEvent('beta', '2026-04-10T00:00:00Z', 1500)] });
    const changed = await h.call('POST', `/v1/subscriptions/${subscription.id}/change-plan`, {
      planKey: 'pro',
    });
    expect(changed.status).toBe(200);
    expect(changed.body.phases.map((p: { plan: { planKey: string } }) => p.plan.planKey)).toEqual([
      'starter',
      'pro',
    ]);
    expect(
      (await h.call('POST', `/v1/subscriptions/${subscription.id}/change-plan`, { planKey: 'pro' })).status,
    ).toBe(409);

    h.clock.set('2026-04-25T00:00:00Z');
    const requests = Array.from({ length: 150 }, (_, i) => ({
      eventId: `req-${i}`,
      customerId: 'beta',
      eventName: 'api.request',
      timestamp: '2026-04-20T00:00:00Z',
      properties: {},
    }));
    await h.call('POST', '/v1/events', {
      events: [tokenEvent('beta', '2026-04-20T00:00:00Z', 20_000), ...requests],
    });

    h.clock.set('2026-05-01T00:00:01Z');
    await h.worker().drain();
    const inv = (await h.call('GET', `/v1/invoices/${(await invoicesFor(customer.id))[0]!.id}`)).body;
    expect(inv.lines.map((l: { amountMinor: number }) => l.amountMinor)).toEqual([
      1500, 100, 4500, 0, 750, 200,
    ]);
    expect(inv.totalMinor).toBe(7050);
    expect(inv.lines[0].description).toMatch(/prorated 50%/);
    expect(inv.rated).toHaveLength(2);
  });

  it('consumes prepaid credits soonest-expiring first, across periods, exactly once', async () => {
    const { customer } = await customerWithSubscription(h, 'gamma', 'starter');
    await h.call('POST', '/v1/credit-grants', {
      customerId: 'gamma',
      amountMinor: 1000,
      expiresAt: '2026-04-15T00:00:00Z',
    });
    await h.call('POST', '/v1/credit-grants', { customerId: 'gamma', amountMinor: 5000 });
    expect((await h.call('POST', '/v1/credit-grants', { customerId: 'gamma', amountMinor: 0 })).status).toBe(
      400,
    );

    h.clock.set('2026-05-01T00:00:01Z');
    await h.worker().drain();
    const first = (await h.call('GET', `/v1/invoices/INV-2026-000001`)).body;
    expect(first).toMatchObject({ subtotalMinor: 3000, creditsMinor: 3000, totalMinor: 0 });
    expect(first.creditApplications.map((c: { amountMinor: number }) => c.amountMinor).sort()).toEqual([
      1000, 2000,
    ]);

    h.clock.set('2026-06-01T00:00:01Z');
    await h.worker().drain();
    const second = (await h.call('GET', `/v1/invoices/INV-2026-000002`)).body;
    expect(second).toMatchObject({ creditsMinor: 3000, totalMinor: 0 });
    const grants = (await h.call('GET', `/v1/customers/${customer.id}/credit-grants`)).body.data;
    expect(grants.map((g: { remainingMinor: number }) => g.remainingMinor)).toEqual([0, 0]);

    h.clock.set('2026-07-01T00:00:01Z');
    await h.worker().drain();
    expect((await h.call('GET', `/v1/invoices/INV-2026-000003`)).body).toMatchObject({
      creditsMinor: 0,
      totalMinor: 3000,
    });
  });

  it('bills late-arriving usage as a correction on the next invoice, never by mutating the old one', async () => {
    const { customer, subscription } = await customerWithSubscription(h, 'delta', 'starter');
    h.clock.set('2026-04-12T00:00:00Z');
    await h.call('POST', '/v1/events', { events: [tokenEvent('delta', '2026-04-10T00:00:00Z', 2000)] });
    h.clock.set('2026-05-01T00:00:01Z');
    await h.worker().drain();
    expect((await invoicesFor(customer.id))[0]!.totalMinor).toBe(3100);

    h.clock.set('2026-05-10T00:00:00Z');
    const late = tokenEvent('delta', '2026-04-20T00:00:00Z', 4000, 'late-1');
    await h.call('POST', '/v1/events', { events: [late] });
    await h.call('POST', '/v1/events', { events: [late] }); // retried delivery: no double counting
    const preview = (await h.call('GET', `/v1/subscriptions/${subscription.id}/preview`)).body;
    const adjustment = preview.lines.find((l: { kind: string }) => l.kind === 'adjustment');
    expect(adjustment).toMatchObject({
      amountMinor: 400,
      description: expect.stringMatching(/INV-2026-000001/),
    });

    h.clock.set('2026-06-01T00:00:01Z');
    await h.worker().drain();
    const original = (await h.call('GET', '/v1/invoices/INV-2026-000001')).body;
    expect(original.totalMinor).toBe(3100); // immutable
    expect(original.correctedBy).toEqual([
      { invoiceId: expect.any(String), number: 'INV-2026-000002', deltaMinor: 400 },
    ]);
    expect((await h.call('GET', '/v1/invoices/INV-2026-000002')).body).toMatchObject({
      adjustmentsMinor: 400,
      subtotalMinor: 3400,
    });

    h.clock.set('2026-07-01T00:00:01Z');
    await h.worker().drain();
    expect((await h.call('GET', '/v1/invoices/INV-2026-000003')).body).toMatchObject({
      adjustmentsMinor: 0,
      subtotalMinor: 3000,
    });
  });

  it('cancels at period end after billing the final period', async () => {
    const { customer, subscription } = await customerWithSubscription(h, 'eps', 'starter');
    const res = await h.call('POST', `/v1/subscriptions/${subscription.id}/cancel`);
    expect(res.body.cancelAtPeriodEnd).toBe(true);
    h.clock.set('2026-06-15T00:00:00Z');
    await h.worker().drain();
    const sub = (await h.call('GET', `/v1/subscriptions/${subscription.id}`)).body;
    expect(sub).toMatchObject({ status: 'canceled', canceledAt: '2026-05-01T00:00:00.000Z' });
    expect(sub.phases[0].endsAt).toBe('2026-05-01T00:00:00.000Z');
    expect(await invoicesFor(customer.id)).toHaveLength(1);
    expect((await h.call('POST', `/v1/subscriptions/${subscription.id}/cancel`)).status).toBe(409);
    expect((await h.call('POST', '/v1/subscriptions', { customerId: 'eps', planKey: 'pro' })).status).toBe(
      201,
    );
  });

  it('catches up on several missed periods in order with gap-free numbers', async () => {
    const { customer, subscription } = await customerWithSubscription(h, 'zeta', 'starter');
    h.clock.set('2026-07-01T00:00:01Z');
    expect(await h.worker().drain()).toBe(3);
    const invoices = (await invoicesFor(customer.id)).reverse();
    expect(invoices.map((i) => [i.number, i.periodStart.slice(0, 10)])).toEqual([
      ['INV-2026-000001', '2026-04-01'],
      ['INV-2026-000002', '2026-05-01'],
      ['INV-2026-000003', '2026-06-01'],
    ]);
    expect((await h.call('GET', `/v1/subscriptions/${subscription.id}`)).body.currentPeriod.start).toBe(
      '2026-07-01T00:00:00.000Z',
    );
  });
});

describe('job queue', () => {
  it('defers a finalize job that is not yet due without burning an attempt', async () => {
    const { subscription } = await customerWithSubscription(h, 'early', 'starter');
    await enqueue(h.db, {
      kind: 'finalize_invoice',
      payload: { subscriptionId: subscription.id, periodStart: subscription.currentPeriod.start },
      runAt: h.clock.now(),
    });
    expect(await h.worker().runOnce()).toBe(true);
    const { rows } = await h.db.query('select status, attempts, run_at from jobs');
    expect(rows[0]).toMatchObject({
      status: 'queued',
      attempts: 0,
      run_at: new Date('2026-05-01T00:00:00Z'),
    });
  });

  it('retries failing jobs with backoff and dead-letters them after max attempts', async () => {
    await enqueue(h.db, { kind: 'bogus', payload: {}, runAt: h.clock.now(), maxAttempts: 2 });
    const w = h.worker();
    expect(await w.runOnce()).toBe(true);
    expect(await w.runOnce()).toBe(false); // backing off
    h.clock.advance(10_000);
    expect(await w.runOnce()).toBe(true);
    expect(await jobStats(h.db)).toEqual({ dead: 1 });
    const { rows } = await h.db.query('select last_error from jobs');
    expect(rows[0].last_error).toMatch(/unknown job kind bogus/);
  });

  it('reclaims a job whose worker lease expired', async () => {
    await enqueue(h.db, { kind: 'bogus', payload: {}, runAt: h.clock.now(), maxAttempts: 5 });
    await h.db.query(`update jobs set status = 'running', locked_by = 'crashed', locked_until = $1`, [
      new Date('2026-03-31T23:59:00Z'),
    ]);
    expect(await h.worker('rescuer').runOnce()).toBe(true);
    const { rows } = await h.db.query('select attempts, status from jobs');
    expect(rows[0]).toMatchObject({ attempts: 1, status: 'queued' });
  });
});
