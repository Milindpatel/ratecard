import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { customerWithSubscription, seedCatalog, setupHarness, type Harness } from './harness.js';

let h: Harness;
beforeAll(async () => {
  h = await setupHarness();
  await seedCatalog(h);
});
afterAll(() => h.close());

describe('API surface', () => {
  it('requires an API key on /v1 but not on health checks', async () => {
    expect((await h.app.inject({ method: 'GET', url: '/v1/customers' })).statusCode).toBe(401);
    expect(
      (await h.app.inject({ method: 'GET', url: '/v1/customers', headers: { 'x-api-key': 'wrong_key_123' } }))
        .statusCode,
    ).toBe(401);
    expect((await h.app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
  });

  it('returns structured validation errors', async () => {
    const res = await h.call('POST', '/v1/customers', { externalId: '', currency: 'XYZ' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(res.body.error.details.map((d: { path: string }) => d.path)).toEqual(
      expect.arrayContaining(['externalId', 'name', 'currency']),
    );
  });

  it('rejects duplicate customers and meters with 409', async () => {
    await h.call('POST', '/v1/customers', { externalId: 'dup', name: 'Dup', currency: 'USD' });
    expect(
      (await h.call('POST', '/v1/customers', { externalId: 'dup', name: 'Dup', currency: 'USD' })).status,
    ).toBe(409);
    expect(
      (
        await h.call('POST', '/v1/meters', {
          key: 'tokens',
          displayName: 'x',
          eventName: 'x',
          aggregation: 'count',
        })
      ).status,
    ).toBe(409);
  });

  it('versions plans immutably and refuses prices on unknown meters', async () => {
    const v2 = await h.call('POST', '/v1/plans/starter/versions', {
      currency: 'USD',
      prices: [{ key: 'platform', displayName: 'Platform', model: { type: 'flat', amount: '35' } }],
    });
    expect(v2.status).toBe(201);
    expect(v2.body.version).toBe(2);
    const bad = await h.call('POST', '/v1/plans/starter/versions', {
      currency: 'USD',
      prices: [{ key: 'x', displayName: 'X', meterKey: 'nope', model: { type: 'per_unit', unitPrice: '1' } }],
    });
    expect(bad.status).toBe(422);
    expect((await h.call('POST', '/v1/plans/missing/versions', v2.body)).status).toBe(404);
    const plans = await h.call('GET', '/v1/plans');
    expect(plans.body.data.find((p: { key: string }) => p.key === 'starter').versions).toHaveLength(2);
  });

  it('enforces one active subscription per customer and matching currencies', async () => {
    const { subscription } = await customerWithSubscription(h, 'solo', 'starter');
    expect(subscription.phases[0].plan.version).toBe(2); // latest version by default
    expect((await h.call('POST', '/v1/subscriptions', { customerId: 'solo', planKey: 'pro' })).status).toBe(
      409,
    );

    await h.call('POST', '/v1/customers', { externalId: 'loonie', name: 'Loonie', currency: 'CAD' });
    const mismatch = await h.call('POST', '/v1/subscriptions', { customerId: 'loonie', planKey: 'pro' });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.message).toMatch(/USD/);
  });

  it('refuses to backdate subscriptions beyond the late window or plan changes at all', async () => {
    await h.call('POST', '/v1/customers', { externalId: 'old', name: 'Old', currency: 'USD' });
    expect(
      (
        await h.call('POST', '/v1/subscriptions', {
          customerId: 'old',
          planKey: 'pro',
          startAt: '2025-01-01T00:00:00Z',
        })
      ).status,
    ).toBe(422);
    const { subscription } = await customerWithSubscription(h, 'changer', 'starter');
    const res = await h.call('POST', `/v1/subscriptions/${subscription.id}/change-plan`, {
      planKey: 'pro',
      effectiveAt: '2026-03-01T00:00:00Z',
    });
    expect(res.status).toBe(422);
  });

  it('404s unknown resources', async () => {
    expect((await h.call('GET', '/v1/customers/nobody')).status).toBe(404);
    expect((await h.call('GET', '/v1/subscriptions/00000000-0000-0000-0000-000000000000')).status).toBe(404);
    expect((await h.call('GET', '/v1/invoices/INV-1999-000001')).status).toBe(404);
    expect((await h.call('GET', '/v1/invoices?customerId=not-a-uuid')).status).toBe(400);
  });

  it('lists customers with their current plan', async () => {
    const res = await h.call('GET', '/v1/customers');
    const solo = res.body.data.find((c: { externalId: string }) => c.externalId === 'solo');
    expect(solo).toMatchObject({ planKey: 'starter', planVersion: 2 });
  });
});
